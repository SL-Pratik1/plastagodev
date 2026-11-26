import {
  INVOICE_KIND_LABELS,
  XERO_INVOICE_STATUS_LABELS,
  XERO_SYNC_LABELS,
} from '@plastago/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Dialog,
  ErrorState,
  Field,
  Input,
  Skeleton,
  Spinner,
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
import { describeError } from '@/lib/error-message';
import {
  formatDate,
  formatDateTime,
  formatInvoiceNumber,
  formatMoney,
  formatRelative,
} from '@/lib/format';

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

  const send = async () => {
    try {
      await sendInvoices.mutateAsync([invoice.id]);
      toast.success(
        `Invoice ${formatInvoiceNumber(invoice.invoiceNumber, prefix)} sent`,
        'Pushed to Xero and emailed.',
      );
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  /*
   * 21 Oct — invoices go out on their own when the job is completed, so this is
   * how the office answers "we never got it". A partial resend is reported as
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

      // Xero answering "no" is a completed request, not a thrown error, so the
      // success branch has to be able to report a failure.
      if (result.pushed) {
        toast.success('Sent to Xero');
      } else {
        toast.error('Xero would not accept this invoice', result.message ?? undefined);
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
              <Button onClick={() => void send()} disabled={sendInvoices.isPending}>
                {sendInvoices.isPending && <Spinner className="text-current" />}
                <SendIcon aria-hidden />
                Send invoice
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

      {/* 21 Oct — nobody presses Send any more, so a miss has to be visible here. */}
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
            {latestEmail.outcome === 'skipped'
              ? 'Add an accounts contact with an email address on the customer, then resend.'
              : (latestEmail.detail ?? 'The email could not be sent.')}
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
        <Alert variant="destructive" title="Xero rejected this invoice">
          <p>{invoice.xeroMessage}</p>
          <Button
            variant="outline"
            size="sm"
            className="mt-2"
            onClick={() => void retry()}
            disabled={retryXero.isPending}
          >
            <RefreshCwIcon aria-hidden />
            Retry Xero push
          </Button>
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
                {/* Matt, 16 Nov: "manually edit invoice pricing or add charges". */}
                <span className="block text-xs text-muted-foreground">
                  {invoice.editable
                    ? 'Not sent yet — prices can be changed and charges added. Each change needs a reason.'
                    : 'Sent — with the customer and in Xero, so its lines are fixed.'}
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
                    value: <InvoiceStatusBadge status={invoice.status} />,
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
                        {XERO_SYNC_LABELS[invoice.xeroState]}
                      </Badge>
                    ),
                  },
                  {
                    // Draft or Approved, as it went last time (25 Nov).
                    label: 'Sent to Xero as',
                    value:
                      invoice.xeroSentAs === null ? (
                        'Not yet'
                      ) : (
                        <Badge
                          variant={invoice.xeroSentAs === 'AUTHORISED' ? 'success' : 'outline'}
                        >
                          {XERO_INVOICE_STATUS_LABELS[invoice.xeroSentAs]}
                        </Badge>
                      ),
                  },
                  { label: 'Last sync', value: formatRelative(invoice.xeroLastSyncAt) },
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

      {downloads.dialog}
    </div>
  );
}
