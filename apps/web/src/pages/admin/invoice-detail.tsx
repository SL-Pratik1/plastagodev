import {
  INVOICE_KIND_LABELS,
  XERO_INVOICE_STATUS_LABELS,
  XERO_SYNC_LABELS,
  type XeroConnectionState,
  type XeroLinkState,
  type XeroSyncState,
} from '@plastago/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  ConfirmDialog,
  Dialog,
  ErrorState,
  Field,
  Input,
  Skeleton,
  Spinner,
  buttonVariants,
  useToast,
} from '@plastago/ui';
import type { InvoiceLine } from '@plastago/shared';
import {
  FileTextIcon,
  MailIcon,
  PenLineIcon,
  PlusIcon,
  RefreshCwIcon,
  SendIcon,
  Trash2Icon,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { DetailList } from '@/components/detail-list';
import { InvoiceStatusBadge } from '@/components/domain-badges';
import { PageHeader } from '@/components/page-header';
import {
  useInvoice,
  useRecordPo,
  useRequestInvoicePdf,
  useResendInvoice,
  useRetryXero,
  useSendInvoices,
} from '@/features/invoices/queries';
import { useInvoiceDownloads } from '@/features/invoices/use-invoice-downloads';
import {
  AddInvoiceChargeDialog,
  ChangeLineDialog,
  InvoiceChangesCard,
  RemoveLineDialog,
} from '@/features/invoices/components/invoice-line-dialogs';
import { useBrandLookup } from '@/features/brands/queries';
import { SetWeightDialog } from '@/features/jobs/components/set-weight-dialog';
import { sendWarning, weightBillingSentence } from '@/features/jobs/weight-billing';
import { useXeroContactLink } from '@/features/xero/queries';
import { useAuth } from '@/features/auth/auth-context';
import { describeError } from '@/lib/error-message';
import {
  formatDate,
  formatDateTime,
  formatInvoiceNumber,
  formatMoney,
  formatRelative,
} from '@/lib/format';

/**
 * Where an invoice stands with Xero, from its own push state and the
 * connection (30 Nov live check). The page said "with the customer and in
 * Xero" for every sent invoice — including ones whose push had failed, and
 * every invoice while Xero was not connected at all.
 *
 * A push that went through stays "in Xero" even if Xero is disconnected later:
 * the invoice is still there.
 */
type XeroStanding =
  | 'in-xero'
  | 'push-failed'
  | 'not-connected'
  | 'needs-reconnect'
  | 'not-yet'
  | 'unknown';

function xeroStanding(
  state: XeroSyncState,
  connection: XeroConnectionState | null,
): XeroStanding {
  if (state === 'synced') return 'in-xero';
  if (state === 'unknown') return 'unknown';
  if (connection === 'not-configured' || connection === 'not-connected') return 'not-connected';
  if (connection === 'needs-reconnect') return 'needs-reconnect';
  return state === 'failed' ? 'push-failed' : 'not-yet';
}

/** Under "Lines" once it has been sent. */
const SENT_CAPTIONS: Record<XeroStanding, string> = {
  'in-xero': 'Sent — with the customer and in Xero, so its lines are fixed.',
  'push-failed': 'Sent to the customer, so its lines are fixed. The Xero push failed — retry it above.',
  'not-connected': 'Sent to the customer, so its lines are fixed. Not in Xero — Xero isn’t connected.',
  'needs-reconnect':
    'Sent to the customer, so its lines are fixed. Not in Xero — Xero needs reconnecting.',
  'not-yet': 'Sent to the customer, so its lines are fixed. Not in Xero yet.',
  unknown: 'Sent to the customer, so its lines are fixed. Xero hasn’t reported its status.',
};

/** The second line of the "approved and sent" toast. */
const SENT_TOASTS: Record<XeroStanding, string> = {
  'in-xero': 'Emailed to the customer and sent to Xero.',
  'push-failed': 'Emailed to the customer. The Xero push failed — retry it on this page.',
  'not-connected': 'Emailed to the customer. Xero isn’t connected, so it isn’t in Xero.',
  'needs-reconnect': 'Emailed to the customer. Xero needs reconnecting, so it isn’t in Xero.',
  'not-yet': 'Emailed to the customer. It isn’t in Xero yet.',
  unknown: 'Emailed to the customer.',
};

/**
 * What "Approve & send" says it will do (30 Nov live check): from the Xero
 * connection and the customer's Xero link, like the rest of this page. It
 * promised "sent to Xero" while Xero was not connected at all.
 */
function sendConfirmation(
  accountName: string,
  connection: XeroConnectionState | null,
  link: XeroLinkState | null,
): string {
  const emailed = `It is emailed to ${accountName}’s billing contact`;
  if (connection === 'not-configured' || connection === 'not-connected') {
    return `${emailed}. Xero isn’t connected, so it won’t go to Xero.`;
  }
  if (connection === 'needs-reconnect') {
    return `${emailed}. Xero needs reconnecting, so it won’t go to Xero.`;
  }
  // Still loading, or a role that may not read it: promise nothing either way.
  if (connection === null) return `${emailed}, and sent to Xero if Xero is connected.`;
  if (link === 'not-linked') {
    return `${emailed}, and sent to Xero if a Xero contact has exactly this customer’s name — if not, it waits for you to link the customer.`;
  }
  if (link === 'needs-relink') {
    return `${emailed}. It won’t reach Xero until you relink the customer to its Xero contact.`;
  }
  return `${emailed} and sent to Xero.`;
}

/**
 * One invoice (M7).
 *
 * ── The line table is a functional gain, not parity ────────────────────────
 * It renders **quantity × rate = amount**, which TransVirtual cannot do. Matt:
 * *"in a perfect world I'd have 2 residential recycling bags at $30 each,
 * equalling $60, and then the weight charge at a rate of 16 cents per square
 * metre."* Worth demoing, so it is the most prominent thing on the page.
 *
 * ── Xero is shown honestly ─────────────────────────────────────────────────
 * Including when it has failed or reported nothing. Their current invoice list
 * shows payment status "Unknown" for several customers because the sync only
 * partly works — hiding that would hide the thing worth fixing.
 */
export function AdminInvoiceDetailPage() {
  const { invoiceId } = useParams();
  const toast = useToast();

  const { data: invoice, error, isPending, refetch } = useInvoice(invoiceId);
  // The invoice's own brand's prefix — each brand prints its own (2 Nov).
  const prefix = useBrandLookup().prefixOf(invoice?.brandId);
  const sendInvoices = useSendInvoices();
  const recordPo = useRecordPo();
  const retryXero = useRetryXero();
  // 27 Nov — whether this customer is linked to its Xero contact. Null where
  // Xero is not set up (nothing is pushed, so there is nothing to say) or unknown.
  const xeroLink = useXeroContactLink(invoice?.accountId);
  const customerLink =
    xeroLink.data && xeroLink.data.xero.state !== 'not-configured' ? xeroLink.data.state : null;
  // 30 Nov — Xero's own connection, from the same read. Null while unknown
  // (still loading, or a role that may not read it): then the push state alone.
  const xeroConnection = xeroLink.data?.xero.state ?? null;
  // Whether a push could work at all — Retry and "Last sync" mean nothing
  // while Xero itself is not connected (1 Dec live QA). Unknown counts as yes.
  const xeroUsable =
    xeroConnection !== 'not-configured' &&
    xeroConnection !== 'not-connected' &&
    xeroConnection !== 'needs-reconnect';
  const { can } = useAuth();
  const resendInvoice = useResendInvoice();
  const resending = useRef(false);
  const requestPdf = useRequestInvoicePdf();
  const downloads = useInvoiceDownloads();
  // Changing it before it is sent (Matt, 16 Nov).
  const [changing, setChanging] = useState<InvoiceLine | null>(null);
  const [removing, setRemoving] = useState<InvoiceLine | null>(null);
  const [addingCharge, setAddingCharge] = useState(false);
  const lineActions = (line: InvoiceLine) => (
    <>
      <Button
        variant="ghost"
        size="sm"
        aria-label={`Change ${line.description}`}
        onClick={() => {
          setChanging(line);
        }}
      >
        <PenLineIcon aria-hidden />
      </Button>
      {line.removable && (
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Take ${line.description} off`}
          onClick={() => {
            setRemoving(line);
          }}
        >
          <Trash2Icon aria-hidden />
        </Button>
      )}
    </>
  );

  const [confirmSend, setConfirmSend] = useState(false);
  // 27 Nov — Set kg on a per-kg job, from its invoice.
  const [settingKg, setSettingKg] = useState(false);
  const [poOpen, setPoOpen] = useState(false);
  const [poNumber, setPoNumber] = useState('');
  const [poError, setPoError] = useState<string | null>(null);

  const breadcrumbs = [{ label: 'Invoices', to: '/admin/invoices' }];

  if (error) {
    const described = describeError(error);
    return (
      <div className="space-y-6">
        <PageHeader title="Invoice" breadcrumbs={breadcrumbs} />
        <Card>
          <ErrorState
            title={described.title}
            description={described.detail}
            onRetry={() => void refetch()}
          />
        </Card>
      </div>
    );
  }

  if (isPending || !invoice) {
    return (
      <div className="space-y-6">
        <PageHeader title="Loading…" breadcrumbs={breadcrumbs} />
        <Card className="p-5">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="mt-4 h-48 w-full" />
        </Card>
      </div>
    );
  }

  // Newest first, from the send log — see `InvoiceEmailSchema`.
  const latestEmail = invoice.emails[0];

  // 27 Nov — the kg behind a per-kg invoice, and why Send should ask twice.
  const weightBilling = invoice.weightBilling ?? null;
  const kgWarning = invoice.editable ? sendWarning(weightBilling) : null;
  const standing = xeroStanding(invoice.xeroState, xeroConnection);

  const send = async () => {
    try {
      await sendInvoices.mutateAsync([invoice.id]);
      // The push to Xero finishes before the send answers, so the invoice read
      // now says how it went — rather than claiming it reached Xero (30 Nov).
      const sent = (await refetch()).data ?? invoice;
      toast.success(
        `Invoice ${formatInvoiceNumber(invoice.invoiceNumber, prefix)} approved and sent`,
        SENT_TOASTS[xeroStanding(sent.xeroState, xeroConnection)],
      );
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    } finally {
      setConfirmSend(false);
    }
  };

  /*
   * 21 Oct — this is how the office answers "we never got it", once an
   * invoice has gone out (automatically, or by Approve & send). A partial resend is reported as
   * an error naming who missed out, never as a clean success.
   */
  const resend = async () => {
    // A double click lands before the button re-renders disabled; the second
    // press is dropped here, and the server refuses it anyway.
    if (resending.current) return;
    resending.current = true;
    try {
      const result = await resendInvoice.mutateAsync(invoice.id);
      const number = formatInvoiceNumber(invoice.invoiceNumber, prefix);

      if (result.failed.length === 0) {
        toast.success(`Invoice ${number} emailed again`, `Sent to ${result.sentTo.join(', ')}.`);
      } else {
        toast.error(
          result.sentTo.length === 0
            ? `Invoice ${number} was not emailed`
            : `Invoice ${number} only partly emailed`,
          result.failed.map((failure) => `${failure.to}: ${failure.reason}`).join(' · '),
        );
      }
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    } finally {
      resending.current = false;
    }
  };

  const savePo = async () => {
    setPoError(null);
    try {
      await recordPo.mutateAsync({ id: invoice.id, poNumber });
      toast.success('Purchase order recorded', 'These charges can now be approved and sent.');
      setPoOpen(false);
      setPoNumber('');
    } catch (caught) {
      const described = describeError(caught);
      setPoError(described.detail ?? described.title);
    }
  };

  const retry = async () => {
    try {
      const result = await retryXero.mutateAsync(invoice.id);
      // A push can link the customer by exact name, or find its contact archived.
      void xeroLink.refetch();

      // Xero answering "no" is a completed request, not a thrown error, so the
      // success branch has to be able to report a failure. "Not sent" rather
      // than "rejected": since 27 Nov PlastaGo itself holds an invoice whose
      // customer is not linked to a Xero contact.
      if (result.pushed) {
        toast.success('Sent to Xero');
      } else {
        toast.error('Not sent to Xero', result.message ?? undefined);
      }
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const pdf = async () => {
    // Reserved before the await — see `useInvoiceDownloads`.
    const deliver = downloads.begin();

    try {
      const summary = deliver(await requestPdf.mutateAsync([invoice.id]));

      if (summary.delivered === 0) {
        toast.error(
          'That invoice could not be rendered',
          'Check that its brand has an invoice template in Settings.',
        );
      }
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={`Invoice ${formatInvoiceNumber(invoice.invoiceNumber, prefix)}`}
        breadcrumbs={breadcrumbs}
        description={`${invoice.accountName} · ${INVOICE_KIND_LABELS[invoice.kind]}`}
        badge={<InvoiceStatusBadge status={invoice.status} />}
        actions={
          <>
            <Button variant="outline" onClick={() => void pdf()} disabled={requestPdf.isPending}>
              <FileTextIcon aria-hidden />
              PDF
            </Button>
            {invoice.status === 'awaiting-po' ? (
              <Button
                onClick={() => {
                  setPoNumber(invoice.poNumber ?? '');
                  setPoOpen(true);
                }}
              >
                Record PO
              </Button>
            ) : invoice.status === 'draft' ? (
              <Button
                onClick={() => {
                  setConfirmSend(true);
                }}
                disabled={sendInvoices.isPending}
              >
                {sendInvoices.isPending && <Spinner className="text-current" />}
                <SendIcon aria-hidden />
                Approve &amp; send
              </Button>
            ) : (
              <Button
                variant="outline"
                onClick={() => void resend()}
                disabled={resendInvoice.isPending}
              >
                {resendInvoice.isPending && <Spinner className="text-current" />}
                <MailIcon aria-hidden />
                Resend invoice
              </Button>
            )}
          </>
        }
      />

      {invoice.status === 'awaiting-po' &&
        (invoice.kind === 'base' ? (
          <Alert variant="warning" title="Held until a purchase order arrives">
            This customer needs a purchase order before they are invoiced, and the job had none.
            Record the PO when it arrives, then send the invoice.
          </Alert>
        ) : (
          <Alert variant="warning" title="Held until a purchase order arrives">
            These charges were approved but this account requires a PO before invoicing. The base
            invoice for the job is not affected.
          </Alert>
        ))}

      {/*
        27 Nov — raised and held: with nobody yet, the customer or Xero. Every
        invoice waits here for the office (Matthew: "approve every invoice").
      */}
      {invoice.status === 'draft' && (
        <Alert variant="info" title="Waiting for your approval">
          This invoice has not been emailed to the customer or sent to Xero.{' '}
          {invoice.editable
            ? 'Check the lines — change a price or add a charge if needed — then press Approve & send.'
            : 'Check it, then press Approve & send.'}
        </Alert>
      )}

      {/*
        27 Nov — a per-kg job: always where the kg came from, in red when it is
        an estimate or far from the expected, so it is checked before Send.
      */}
      {weightBilling && (
        <Alert
          variant={
            weightBilling.estimated || weightBilling.bigDifference
              ? 'destructive'
              : weightBilling.waitingForWeighbridge
                ? 'warning'
                : 'info'
          }
          title={
            weightBilling.estimated || weightBilling.bigDifference
              ? 'Check the kg before you send'
              : weightBilling.waitingForWeighbridge
                ? 'Waiting for the weighbridge'
                : 'Charged per kg'
          }
        >
          {weightBilling.waitingForWeighbridge
            ? `${sendWarning(weightBilling) ?? ''} `
            : weightBillingSentence(weightBilling)}
          {weightBilling.editable && invoice.jobId && (
            <Button
              size="sm"
              variant="outline"
              className="ml-1"
              onClick={() => {
                setSettingKg(true);
              }}
            >
              Set kg
            </Button>
          )}
        </Alert>
      )}

      {/* 21 Oct — a sent invoice that did not arrive has to be visible here. */}
      {latestEmail !== undefined && latestEmail.outcome !== 'sent' && (
        <Alert
          variant="destructive"
          title={
            latestEmail.outcome === 'skipped'
              ? 'Not emailed — nobody to send it to'
              : 'Email failed'
          }
        >
          <p>
            {latestEmail.outcome !== 'skipped'
              ? (latestEmail.detail ?? 'The email could not be sent.')
              : latestEmail.detail === 'email notifications turned off'
                ? 'The customer switched email off for this contact in their portal. Tick Invoices on another contact on the customer’s Contacts tab, or ask them to switch it back on, then resend.'
                : 'Nobody is ticked for invoices. On the customer’s Contacts tab, tick Invoices on a contact with an email, then resend.'}
          </p>
          <Button
            variant="outline"
            size="sm"
            className="mt-2"
            onClick={() => void resend()}
            disabled={resendInvoice.isPending}
          >
            <MailIcon aria-hidden />
            Resend invoice
          </Button>
        </Alert>
      )}

      {invoice.xeroState === 'failed' && (
        <Alert
          variant="destructive"
          title={
            // The connection first (30 Nov): with Xero not connected, no
            // link would have got it there.
            standing === 'not-connected'
              ? 'Not sent to Xero — Xero isn’t connected'
              : standing === 'needs-reconnect'
                ? 'Not sent to Xero — Xero needs reconnecting'
                : customerLink === 'not-linked'
                  ? 'Not sent to Xero — link the customer'
                  : customerLink === 'needs-relink'
                    ? 'Not sent to Xero — relink the customer'
                    : 'Xero rejected this invoice'
          }
        >
          <p>{invoice.xeroMessage}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {customerLink !== null && customerLink !== 'linked' && (
              <Link
                to={`/admin/customers/${invoice.accountId}`}
                className={buttonVariants({ size: 'sm', variant: 'outline' })}
              >
                Open {invoice.accountName}
              </Link>
            )}
            {/*
              No retry while Xero itself is not connected (1 Dec live QA): it
              can only fail the same way. The way forward is connecting it,
              offered to whoever may.
            */}
            {xeroUsable ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void retry()}
                disabled={retryXero.isPending}
              >
                <RefreshCwIcon aria-hidden />
                Retry Xero push
              </Button>
            ) : (
              can('integrations:manage') && (
                <Link to="/admin/xero" className={buttonVariants({ size: 'sm', variant: 'outline' })}>
                  {standing === 'needs-reconnect' ? 'Reconnect Xero' : 'Connect Xero'}
                </Link>
              )
            )}
          </div>
        </Alert>
      )}

      {/*
        27 Nov — not in Xero yet, and the customer is not linked to its Xero
        contact (or its contact needs relinking). Said BEFORE it is sent, so the
        office can link it first rather than retry afterwards.
      */}
      {invoice.xeroState !== 'failed' &&
        invoice.xeroState !== 'synced' &&
        customerLink !== null &&
        customerLink !== 'linked' && (
          <Alert
            variant="warning"
            title={
              customerLink === 'needs-relink'
                ? `${invoice.accountName} needs relinking to its Xero contact`
                : `${invoice.accountName} isn’t linked to a Xero contact`
            }
          >
            <p>
              {customerLink === 'needs-relink'
                ? 'Its Xero contact can’t take invoices any more, so this invoice won’t go to Xero until the customer is relinked.'
                : `When it’s sent, it goes to a Xero contact named exactly “${invoice.accountName}” if there is one. If there isn’t, it won’t go to Xero until the customer is linked.`}
            </p>
            <Link
              to={`/admin/customers/${invoice.accountId}`}
              className={`${buttonVariants({ size: 'sm', variant: 'outline' })} mt-2`}
            >
              Open {invoice.accountName}
            </Link>
          </Alert>
        )}

      {/*
        The setting says Approved, but a line had no Xero account code, so it
        went as Draft (25 Nov). Once the codes are in, sending it again moves
        the same invoice in Xero to Approved — no duplicate.
      */}
      {invoice.xeroState !== 'failed' &&
        invoice.xeroSentAs === 'DRAFT' &&
        invoice.xeroSentAsReason !== null && (
          <Alert variant="warning" title="Sent to Xero as Draft, not Approved">
            <p>{invoice.xeroSentAsReason}</p>
            <Button
              variant="outline"
              size="sm"
              className="mt-2"
              onClick={() => void retry()}
              disabled={retryXero.isPending}
            >
              <RefreshCwIcon aria-hidden />
              Send to Xero again
            </Button>
          </Alert>
        )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* ── Lines ──────────────────────────────────────────────────────── */}
        <div className="space-y-4 lg:col-span-2">
          <Card>
            <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
              <span>
                <CardTitle>Lines</CardTitle>
                {/* Matt, 16 Nov: "manually edit invoice pricing or add charges"; 1 Dec: "…delete charges". */}
                <span className="block text-xs text-muted-foreground">
                  {invoice.editable
                    ? 'Not sent yet — prices can be changed, and charges added or taken off. Each change needs a reason.'
                    : SENT_CAPTIONS[standing]}
                </span>
              </span>
              {invoice.editable && invoice.jobId && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setAddingCharge(true);
                  }}
                >
                  <PlusIcon aria-hidden />
                  Add charge
                </Button>
              )}
            </CardHeader>
            <CardContent>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <caption className="sr-only">Lines on invoice {invoice.invoiceNumber}</caption>
                  <thead>
                    <tr className="border-b border-border">
                      <th
                        scope="col"
                        className="py-2 text-left text-xs font-semibold tracking-wide text-muted-foreground uppercase"
                      >
                        Description
                      </th>
                      <th
                        scope="col"
                        className="py-2 pl-3 text-right text-xs font-semibold tracking-wide whitespace-nowrap text-muted-foreground uppercase"
                      >
                        Qty
                      </th>
                      <th
                        scope="col"
                        className="py-2 pl-3 text-right text-xs font-semibold tracking-wide whitespace-nowrap text-muted-foreground uppercase"
                      >
                        Rate
                      </th>
                      <th
                        scope="col"
                        className="py-2 pl-3 text-right text-xs font-semibold tracking-wide whitespace-nowrap text-muted-foreground uppercase"
                      >
                        Amount
                      </th>
                      {invoice.editable && (
                        <th scope="col" className="hidden w-20 py-2 sm:table-cell">
                          <span className="sr-only">Change</span>
                        </th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {invoice.lines.map((line) => (
                      <tr key={line.id} className="border-b border-border">
                        <td className="py-2.5">
                          <span className="block">{line.description}</span>
                          {line.raisedBy && (
                            <span className="block text-xs text-muted-foreground">
                              Raised by {line.raisedBy}
                            </span>
                          )}
                          {invoice.editable && (
                            <span className="-ml-2 flex gap-1 sm:hidden">{lineActions(line)}</span>
                          )}
                        </td>
                        <td className="py-2.5 pl-3 text-right whitespace-nowrap tabular-nums">
                          {line.quantity.toLocaleString('en-AU')}
                        </td>
                        <td className="py-2.5 pl-3 text-right whitespace-nowrap tabular-nums">
                          {formatMoney(line.unitRate)}
                        </td>
                        <td className="py-2.5 pl-3 text-right font-medium whitespace-nowrap tabular-nums">
                          {formatMoney(line.amount)}
                        </td>
                        {invoice.editable && (
                          <td className="hidden py-2.5 pl-2 text-right whitespace-nowrap sm:table-cell">
                            {lineActions(line)}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={3} className="py-2 pl-3 text-right text-muted-foreground">
                        Subtotal ex GST
                      </td>
                      <td className="py-2 pl-3 text-right whitespace-nowrap tabular-nums">
                        {formatMoney(invoice.subtotalExGst)}
                      </td>
                      {invoice.editable && <td className="hidden sm:table-cell" />}
                    </tr>
                    <tr>
                      <td colSpan={3} className="py-2 pl-3 text-right text-muted-foreground">
                        GST
                      </td>
                      <td className="py-2 pl-3 text-right whitespace-nowrap tabular-nums">
                        {formatMoney(invoice.gst)}
                      </td>
                      {invoice.editable && <td className="hidden sm:table-cell" />}
                    </tr>
                    <tr className="border-t border-border">
                      <td colSpan={3} className="py-2.5 pl-3 text-right font-medium">
                        Total inc GST
                      </td>
                      <td className="py-2.5 pl-3 text-right font-display text-lg font-semibold whitespace-nowrap tabular-nums">
                        {formatMoney(invoice.totalIncGst)}
                      </td>
                      {invoice.editable && <td className="hidden sm:table-cell" />}
                    </tr>
                  </tfoot>
                </table>
              </div>
            </CardContent>
          </Card>

          {/* What was changed before it was sent, and why (Matt, 16 Nov). */}
          <InvoiceChangesCard changes={invoice.changes} />
        </div>

        {/* ── Meta ───────────────────────────────────────────────────────── */}
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Details</CardTitle>
            </CardHeader>
            <CardContent>
              <DetailList
                columns={1}
                items={[
                  {
                    label: 'Customer',
                    value: (
                      <Link
                        to={`/admin/customers/${invoice.accountId}`}
                        className="focus-ring rounded text-primary underline-offset-4 hover:underline"
                      >
                        {invoice.accountName}
                      </Link>
                    ),
                  },
                  {
                    label: 'Job',
                    value: invoice.jobId ? (
                      <Link
                        to={`/admin/jobs/${invoice.jobId}`}
                        className="focus-ring rounded font-mono text-primary underline-offset-4 hover:underline"
                      >
                        #{invoice.jobNumber}
                      </Link>
                    ) : (
                      '—'
                    ),
                  },
                  { label: 'Purchase order', value: invoice.poNumber ?? 'Not supplied' },
                  { label: 'Customer reference', value: invoice.poNumber ?? '—' },
                  { label: 'Issued', value: formatDate(invoice.issuedOn) },
                  {
                    label: 'Due',
                    value: `${formatDate(invoice.dueOn)} · ${String(invoice.paymentTermsDays)}-day terms`,
                  },
                  { label: 'Template', value: invoice.templateName },
                ]}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Email</CardTitle>
            </CardHeader>
            <CardContent>
              {invoice.emails.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {invoice.status === 'draft' || invoice.status === 'awaiting-po'
                    ? 'Not sent yet.'
                    : 'No email on record.'}
                </p>
              ) : (
                <ul className="space-y-2 text-sm">
                  {invoice.emails.map((email) => (
                    <li key={`${email.at}-${email.to}`}>
                      {email.outcome === 'sent' ? (
                        <span>
                          Emailed to <span className="font-medium">{email.to}</span> on{' '}
                          {formatDateTime(email.at)}
                        </span>
                      ) : email.outcome === 'skipped' ? (
                        <span className="text-destructive">
                          Not emailed on {formatDateTime(email.at)} —{' '}
                          {email.detail ?? 'no email address'}
                        </span>
                      ) : (
                        <span className="text-destructive">
                          Email to {email.to} failed on {formatDateTime(email.at)}
                          {email.detail ? ` — ${email.detail}` : ''}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Payment and Xero</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <DetailList
                columns={1}
                items={[
                  {
                    label: 'Payment status',
                    // Nothing is owed on an invoice nobody has been sent (27 Nov).
                    value:
                      invoice.status === 'draft' || invoice.status === 'awaiting-po' ? (
                        <span className="text-muted-foreground">Not sent yet</span>
                      ) : (
                        <InvoiceStatusBadge status={invoice.status} />
                      ),
                  },
                  {
                    label: 'Paid',
                    value: invoice.paidAt === null ? 'Not yet' : formatDateTime(invoice.paidAt),
                  },
                  {
                    label: 'Xero',
                    value: (
                      <Badge
                        variant={
                          invoice.xeroState === 'synced'
                            ? 'success'
                            : invoice.xeroState === 'failed'
                              ? 'destructive'
                              : 'outline'
                        }
                      >
                        {standing === 'not-connected'
                          ? 'Xero not connected'
                          : standing === 'needs-reconnect'
                            ? 'Xero needs reconnecting'
                            : XERO_SYNC_LABELS[invoice.xeroState]}
                      </Badge>
                    ),
                  },
                  /*
                    Only where Xero is connected, or this invoice did reach it
                    once (1 Dec live QA): with Xero not connected, "Last sync —"
                    and "Sent to Xero as Not yet" read as a sync that is due.
                  */
                  ...(xeroUsable || invoice.xeroLastSyncAt !== null
                    ? [
                        {
                          // Draft or Approved, as it went last time (25 Nov).
                          label: 'Sent to Xero as',
                          value:
                            invoice.xeroSentAs === null ? (
                              'Not yet'
                            ) : (
                              <Badge
                                variant={
                                  invoice.xeroSentAs === 'AUTHORISED' ? 'success' : 'outline'
                                }
                              >
                                {XERO_INVOICE_STATUS_LABELS[invoice.xeroSentAs]}
                              </Badge>
                            ),
                        },
                        { label: 'Last sync', value: formatRelative(invoice.xeroLastSyncAt) },
                      ]
                    : []),
                ]}
              />

              {invoice.xeroState === 'unknown' && (
                <Alert variant="warning" title="Xero has not reported a status">
                  This is the gap the 2-way sync closes. Credit notes, part-payments and bank
                  reconciliation are out of scope for v1.
                </Alert>
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      {/* ── Record PO ───────────────────────────────────────────────────── */}
      <Dialog
        open={poOpen}
        onClose={() => {
          setPoOpen(false);
        }}
        title="Record the purchase order"
        description="Once the PO is recorded these charges can be approved and sent. The job's base invoice is unaffected."
        footer={
          <>
            <Button
              variant="outline"
              onClick={() => {
                setPoOpen(false);
              }}
              className="w-full sm:w-auto"
            >
              Cancel
            </Button>
            <Button
              onClick={() => void savePo()}
              disabled={recordPo.isPending}
              className="w-full sm:w-auto"
            >
              {recordPo.isPending && <Spinner className="text-current" />}
              Save PO
            </Button>
          </>
        }
      >
        <div className="py-2">
          <Field
            id="invoice-po"
            label="Purchase order number"
            required
            error={poError ?? undefined}
            hint="As issued by the customer, e.g. 29916613/096."
          >
            {(aria) => (
              <Input
                {...aria}
                value={poNumber}
                onChange={(event) => {
                  setPoNumber(event.target.value);
                }}
                autoComplete="off"
              />
            )}
          </Field>
        </div>
      </Dialog>

      {/* 27 Nov — sending is the approval, and it cannot be undone, so it asks first. */}
      <ConfirmDialog
        open={confirmSend}
        onCancel={() => {
          setConfirmSend(false);
        }}
        onConfirm={() => void send()}
        title={`Approve and send invoice ${formatInvoiceNumber(invoice.invoiceNumber, prefix)}?`}
        description={`${kgWarning === null ? '' : `${kgWarning} `}${sendConfirmation(invoice.accountName, xeroConnection, customerLink)} This cannot be undone.`}
        confirmLabel="Approve & send"
        pending={sendInvoices.isPending}
      />

      {/* Changing it before it is sent (Matt, 16 Nov). Keyed, so each opens fresh. */}
      {changing && (
        <ChangeLineDialog
          key={changing.id}
          invoice={invoice}
          line={changing}
          open
          onClose={() => {
            setChanging(null);
          }}
        />
      )}
      {removing && (
        <RemoveLineDialog
          key={removing.id}
          invoice={invoice}
          line={removing}
          open
          onClose={() => {
            setRemoving(null);
          }}
        />
      )}
      {addingCharge && (
        <AddInvoiceChargeDialog
          invoice={invoice}
          open
          onClose={() => {
            setAddingCharge(false);
          }}
        />
      )}

      {/* 27 Nov — Set kg from the invoice: it changes the job, and this invoice with it. */}
      {settingKg && weightBilling && invoice.jobId && invoice.jobNumber !== null && (
        <SetWeightDialog
          job={{
            id: invoice.jobId,
            jobNumber: invoice.jobNumber,
            // An invoice is only raised for a finished job.
            status: 'completed',
            expectedWeightKg: weightBilling.expectedKg,
            weightBilling,
          }}
          invoicePrefix={prefix}
          open
          onClose={() => {
            setSettingKg(false);
          }}
        />
      )}

      {downloads.dialog}
    </div>
  );
}
