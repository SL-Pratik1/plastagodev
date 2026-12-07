import type { PortalJob } from '@plastago/shared';
import {
  Alert,
  Badge,
  Button,
  buttonVariants,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  DatePicker,
  Dialog,
  EmptyState,
  ErrorState,
  Field,
  Select,
  Skeleton,
  Spinner,
  Textarea,
  useToast,
} from '@plastago/ui';
import {
  AwardIcon,
  CalendarIcon,
  CheckCircle2Icon,
  ImageIcon,
  MessageSquareIcon,
  PencilIcon,
  PhoneIcon,
  SendIcon,
  TruckIcon,
  ZapIcon,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import { DetailList } from '@/components/detail-list';
import { PickupStatusBadge, ReadinessBadge } from '@/components/portal/pickup-status';
import { EvidenceGrid } from '@/components/queues/evidence-grid';
import { feePhrase } from '@/features/booking-confirmations/fee-wording';
import { usePortalBookingConfirmations } from '@/features/booking-confirmations/queries';
import {
  usePortalCertifyReadiness,
  usePortalJob,
  usePortalPostMessage,
  usePortalRequestChange,
  usePortalScope,
  usePortalSetUrgency,
} from '@/features/portal/queries';
import { todayInSydney } from '@/lib/business-day';
import { describeError } from '@/lib/error-message';
import {
  formatArea,
  formatDate,
  formatDateTime,
  formatInvoiceNumber,
  formatItemCount,
  formatMoney,
  formatWeight,
} from '@/lib/format';
import { useNow } from '@/lib/use-now';

/**
 * One pickup, from the customer's side (M5.7, M5.9 · W99).
 *
 * ── M5.9's promise: this beats a `mydat.info` link on a PDF ────────────────
 * The full completion record — square metres, recovered weight, driver, times
 * and *all* the site photos — on the same screen as the live status. Today the
 * customer gets a URL printed on an invoice.
 *
 * ── M5.4's rule decides what the buttons are ──────────────────────────────
 * A pickup can be edited freely until it is on a run sheet; after that a change
 * is a *request* that routes to the office. That rule is taken verbatim from the
 * client's own site map, and it is computed server-side (`editable`) so the
 * portal and the console cannot disagree about whether a truck has been
 * committed. The UI reads the flag; it does not re-derive it.
 */
export function PortalJobDetailPage() {
  const { jobId } = useParams();
  const { data: job, error, isPending, refetch } = usePortalJob(jobId);

  if (error) {
    const described = describeError(error);
    return (
      <div className="space-y-5">
        <BackLink />
        <ErrorState
          title={described.title}
          description={described.detail}
          onRetry={described.retryable ? () => void refetch() : undefined}
        />
      </div>
    );
  }

  if (isPending || !job) {
    return (
      <div className="space-y-5">
        <BackLink />
        <Skeleton className="h-8 w-52" />
        <Card className="p-5">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="mt-4 h-40 w-full" />
        </Card>
      </div>
    );
  }

  return <PickupDetail job={job} onPhotosStale={() => void refetch()} />;
}

/**
 * How far a pickup that can no longer be edited has got, in words (30 Nov
 * live check). Both the banner and the change-request window said a driver —
 * "a truck" — was committed, including for a pickup just put on a run sheet
 * that had no driver or truck yet. That is `booked` with a run: the status
 * moves to `assigned` only once the run has a driver.
 */
function committedTo(status: PortalJob['status']): { title: string; sentence: string } {
  switch (status) {
    case 'booked':
      return {
        title: 'This pickup is on a run sheet',
        sentence: 'It is on a run sheet, but no driver or truck is assigned yet.',
      };
    case 'in-transit':
      return {
        title: 'The driver is on the way',
        sentence: 'The driver is already on the way to this pickup.',
      };
    case 'arrived':
      return { title: 'The driver is on site', sentence: 'The driver is on site now.' };
    default:
      return {
        title: 'This pickup is scheduled with a driver',
        sentence: 'A truck is already committed to this pickup.',
      };
  }
}

/** An invoice's state in the Invoices screen's own words. */
const INVOICE_STATUS_WORDS: Record<NonNullable<PortalJob['invoices']>[number]['status'], string> = {
  'awaiting-po': 'awaiting your PO',
  sent: 'outstanding',
  overdue: 'overdue',
  paid: 'paid',
};

function BackLink() {
  return (
    <Link
      to="/portal/jobs"
      className="focus-ring -my-3 inline-flex min-h-11 items-center rounded text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
    >
      ← All pickups
    </Link>
  );
}

function PickupDetail({
  job,
  onPhotosStale,
}: {
  job: PortalJob;
  /** Re-read the job so photo links arrive freshly signed. */
  onPhotosStale: () => void;
}) {
  const toast = useToast();
  const scope = usePortalScope();
  const now = useNow(300_000);

  const certify = usePortalCertifyReadiness();
  const setUrgency = usePortalSetUrgency();
  const requestChange = usePortalRequestChange();
  /*
   * Their own futile fee, from their rate card (7 Dec) — the copy used to say
   * "$120" to everyone. No amount to quote: "a futile fee applies".
   */
  const futileFee = usePortalBookingConfirmations().data?.futileFee ?? null;

  const [changeOpen, setChangeOpen] = useState(false);

  const canSeePricing = scope.data?.canSeePricing ?? false;
  const capturesWeight = scope.data?.capturesWeight ?? false;
  const isDone = job.status === 'completed' || job.status === 'admin-complete';
  const isClosed = isDone || job.status === 'cancelled' || job.status === 'futile';
  const atRisk = !isClosed && job.targetDate <= todayInSydney(now);

  const confirmReady = async () => {
    try {
      await certify.mutateAsync(job.id);
      toast.success(
        'Thanks — recorded',
        'Your confirmation is on the job with your name and the time.',
      );
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const toggleUrgency = async () => {
    const urgent = job.serviceLevel !== 'urgent';
    try {
      await setUrgency.mutateAsync({ id: job.id, urgent });
      toast.success(
        urgent ? 'Marked urgent' : 'Urgency removed',
        urgent
          ? 'The office has been alerted and will confirm what is possible.'
          : 'Back to a standard pickup.',
      );
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <div className="space-y-5">
      <BackLink />

      <header className="space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="font-display text-xl font-semibold tracking-tight">
              Pickup #{job.jobNumber}
            </h1>
            <p className="text-sm text-muted-foreground">
              {job.siteName}, {job.suburb}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {job.editable ? (
              <Link
                to={`/portal/jobs/${job.id}/edit`}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                <PencilIcon aria-hidden />
                Edit
              </Link>
            ) : !isClosed && job.openChangeRequestAt ? (
              // Said up front: the form used to open, take the whole request,
              // and only then answer "you already have one open".
              <span className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs text-muted-foreground">
                <CalendarIcon aria-hidden className="size-3.5" />
                Change requested {formatDate(job.openChangeRequestAt)} — the office is on it
              </span>
            ) : !isClosed ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setChangeOpen(true);
                }}
              >
                <CalendarIcon aria-hidden />
                Request a change
              </Button>
            ) : null}

            {!isClosed && (
              <Button
                variant={job.serviceLevel === 'urgent' ? 'ghost' : 'outline'}
                size="sm"
                disabled={setUrgency.isPending}
                onClick={() => void toggleUrgency()}
              >
                {setUrgency.isPending && <Spinner label="Saving" />}
                <ZapIcon aria-hidden />
                {job.serviceLevel === 'urgent' ? 'Not urgent after all' : 'Mark urgent'}
              </Button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <PickupStatusBadge status={job.status} />
          {job.serviceLevel === 'urgent' && (
            <Badge variant="warning">
              <ZapIcon aria-hidden className="size-3" />
              Urgent
            </Badge>
          )}
          {!isClosed && <ReadinessBadge job={job} />}
        </div>
      </header>

      {/* ── The one prompt worth interrupting for ───────────────────────── */}
      {/* Not once the driver is on the way: by then the question is moot. */}
      {!isClosed &&
        job.readinessCertifiedAt === null &&
        job.status !== 'in-transit' &&
        job.status !== 'arrived' && (
          <Alert variant="warning" title="Please confirm this pickup is ready">
            <p>
              We send a truck on the strength of this confirmation. If the driver arrives and the
              board is not stacked, not reachable, or mixed with other waste,{' '}
              {feePhrase('a', futileFee, 'futile fee')} applies.
            </p>
            <Button size="sm" disabled={certify.isPending} onClick={() => void confirmReady()}>
              {certify.isPending && <Spinner label="Saving" />}
              <CheckCircle2Icon aria-hidden />
              Yes — ready, accessible and clean
            </Button>
          </Alert>
        )}

      {job.status === 'futile' && (
        <Alert variant="destructive" title="We could not collect this pickup">
          {/*
            No amount here (7 Dec QA): the fee ALREADY ON this job is the one
            that applies, and it can differ from the customer's current price —
            quoting the current one read "$120" over a job charged $165. Anyone
            allowed to see prices reads the job's own cost on this page.
          */}
          Our driver attended and was unable to collect. The photos below were taken on site. A
          futile fee applies whether the pickup is rebooked or cancelled — call the office on{' '}
          <a href="tel:1300395438" className="font-medium underline underline-offset-4">
            1300 395 438
          </a>{' '}
          if you think something is wrong.
        </Alert>
      )}

      {atRisk && (
        <Alert variant="info" title="This is at five business days from your ready date">
          We aim to collect within five business days. If this has become urgent, mark it urgent
          above or call the office.
        </Alert>
      )}

      {!job.editable && !isClosed && (
        <Alert variant="info" title={committedTo(job.status).title}>
          It is on a run sheet now, so changes go through the office rather than being applied
          directly. Use <strong>Request a change</strong> and we will confirm.
        </Alert>
      )}

      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-3">
        <div className="space-y-5 lg:col-span-2">
          {/* ── Progress ─────────────────────────────────────────────── */}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Progress</CardTitle>
            </CardHeader>
            <CardContent>
              {job.steps.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  Booked. We will update this as the pickup moves.
                </p>
              ) : (
                <ol className="relative space-y-4 border-l border-border pl-5">
                  {job.steps.map((step) => (
                    <li key={step.id} className="relative">
                      <span
                        aria-hidden
                        className="absolute top-1.5 -left-[1.4rem] size-2 rounded-full bg-brand-500 ring-2 ring-card"
                      />
                      <p className="text-sm font-medium">{step.label}</p>
                      <p className="text-xs text-muted-foreground">
                        {formatDateTime(step.at)}
                        {step.by !== null && ` · ${step.by}`}
                      </p>
                    </li>
                  ))}
                </ol>
              )}
            </CardContent>
          </Card>

          {/* ── The thread with the office (M2.11) ───────────────────── */}
          <PickupMessages job={job} />

          {/* ── Photos (M5.9) ────────────────────────────────────────── */}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Site photos</CardTitle>
              <p className="text-xs text-muted-foreground">
                Taken by the driver on site, with the time and position recorded.
              </p>
            </CardHeader>
            <CardContent>
              {job.photos.length === 0 ? (
                <EmptyState
                  icon={ImageIcon}
                  title="No photos yet"
                  description="Photos are taken during the pickup and appear here once it is complete."
                />
              ) : (
                /*
                 * The office's grid, so a tile opens the full-size photo and
                 * an expired link re-signs itself on a refetch.
                 */
                <EvidenceGrid photos={job.photos} onStale={onPhotosStale} />
              )}
            </CardContent>
          </Card>
        </div>

        <div className="space-y-5">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Details</CardTitle>
            </CardHeader>
            <CardContent>
              <DetailList
                columns={1}
                items={[
                  { label: 'Ready date', value: formatDate(job.readyDate) },
                  /*
                   * Matt, 21 Oct: the customer sees the date their pickup is
                   * planned for — "doesn't necessarily mean it will happen".
                   */
                  ...(job.plannedDate !== null
                    ? [
                        {
                          label: 'Planned pickup',
                          value: (
                            <span>
                              {formatDate(job.plannedDate)}
                              <span className="block text-xs text-muted-foreground">
                                Our plan for now — it can still move.
                              </span>
                            </span>
                          ),
                        },
                      ]
                    : []),
                  {
                    label: 'Collect by',
                    value: (
                      <span className={atRisk ? 'font-medium text-destructive' : undefined}>
                        {formatDate(job.targetDate)}
                      </span>
                    ),
                  },
                  // A hook bin is counted, not measured (6 Nov).
                  job.setPriceItem
                    ? { label: 'What we collect', value: formatItemCount(job) }
                    : // Charged per kg (16 Nov): the kg it was booked at, not an m² it never had.
                      job.weightPriced
                      ? {
                          label: 'Expected weight',
                          value: formatWeight(job.expectedWeightKg, 'Not given'),
                        }
                      : { label: 'Expected plasterboard', value: formatArea(job.expectedAreaM2) },
                  // A per-kg job's kg is what it is billed on, so it is shown whatever the account shows (7 Dec).
                  ...(capturesWeight || job.weightPriced
                    ? [
                        {
                          label: 'Recovered weight',
                          value: formatWeight(job.recoveredWeightKg, 'Measured on collection'),
                        },
                      ]
                    : []),
                  { label: 'Recycling bags', value: job.bagCount },
                  { label: 'PO / job reference', value: job.poNumber ?? '—' },
                  {
                    label: 'Driver',
                    value:
                      job.driverName === null ? (
                        'Not yet assigned'
                      ) : (
                        <span className="flex items-center gap-1.5">
                          <TruckIcon aria-hidden className="size-3.5 text-muted-foreground" />
                          {job.driverName}
                        </span>
                      ),
                  },
                  ...(job.readinessCertifiedAt !== null
                    ? [
                        {
                          label: 'Confirmed ready by',
                          value: `${job.readinessCertifiedBy ?? '—'} · ${formatDateTime(job.readinessCertifiedAt)}`,
                          wide: true as const,
                        },
                      ]
                    : []),
                  ...(canSeePricing && job.totalIncGst !== null
                    ? [{ label: 'Cost inc GST', value: formatMoney(job.totalIncGst) }]
                    : []),
                  /*
                    The way to its invoice (1 Dec live QA: the pickup page had
                    none). Opens the Invoices screen on that number, where the
                    PDF is. Sent invoices only — the server leaves drafts out.
                  */
                  ...(canSeePricing && (job.invoices ?? []).length > 0
                    ? [
                        {
                          label: (job.invoices ?? []).length === 1 ? 'Invoice' : 'Invoices',
                          value: (
                            <span className="flex flex-col gap-1">
                              {(job.invoices ?? []).map((invoice) => {
                                const number = formatInvoiceNumber(
                                  invoice.invoiceNumber,
                                  invoice.invoiceNumberPrefix,
                                );
                                return (
                                  <span key={invoice.id}>
                                    <Link
                                      to={`/portal/invoices?q=${encodeURIComponent(number)}`}
                                      className="font-mono text-primary underline-offset-4 hover:underline"
                                    >
                                      {number}
                                    </Link>
                                    <span className="text-xs text-muted-foreground">
                                      {' '}
                                      · {INVOICE_STATUS_WORDS[invoice.status]}
                                      {invoice.kind === 'additional-charges'
                                        ? ' · additional charges'
                                        : ''}
                                    </span>
                                  </span>
                                );
                              })}
                            </span>
                          ),
                        },
                      ]
                    : []),
                  ...(job.notes
                    ? [{ label: 'Your notes', value: job.notes, wide: true as const }]
                    : []),
                ]}
              />
            </CardContent>
          </Card>

          {/* M5.12 · F52 — the certificate, where a completed job earns one. */}
          {job.certificateReference !== null && scope.data?.receivesCertificates === true && (
            <Card className="border-success/35">
              <CardContent className="space-y-2 py-5">
                <p className="flex items-center gap-2 text-sm font-medium">
                  <AwardIcon aria-hidden className="size-4 text-success" />
                  Certificate of Recycling
                </p>
                <p className="text-xs text-muted-foreground">
                  Reference <span className="font-mono">{job.certificateReference}</span> — download
                  it for Green Star or council reporting.
                </p>
                <Link
                  to="/portal/certificates"
                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                >
                  Go to certificates
                </Link>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardContent className="py-5">
              <p className="text-sm font-medium">Something not right?</p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                The office is open weekdays and can move a pickup at short notice.
              </p>
              <a
                href="tel:1300395438"
                className={`${buttonVariants({ variant: 'outline', size: 'sm' })} mt-3`}
              >
                <PhoneIcon aria-hidden />
                1300 395 438
              </a>
            </CardContent>
          </Card>
        </div>
      </div>

      <ChangeRequestDialog
        job={job}
        open={changeOpen}
        onClose={() => {
          setChangeOpen(false);
        }}
        onSent={() => {
          setChangeOpen(false);
          toast.success(
            'Request sent to the office',
            'We will confirm by phone or text. Nothing has changed on the pickup yet.',
          );
        }}
        mutation={requestChange}
      />
    </div>
  );
}

/* ── M2.11 — the pickup's thread with the office ──────────────────────────── */

/**
 * Messages between the customer and the office about this pickup.
 *
 * ── Why it is always on the page ──────────────────────────────────────────
 * It used to render only once the office had written something, and sat below
 * the photos. A customer looking for a message saw no Messages section at all,
 * and had no way to answer one when it did arrive. Now it is always here, high
 * on the page, with a reply box — and the office's messages and the replies are
 * one thread, the same one the console shows as its Customer thread.
 *
 * A notification links here as `#messages`, so the thread is brought into view
 * rather than leaving the customer to scroll for it.
 */
function PickupMessages({ job }: { job: PortalJob }) {
  const toast = useToast();
  const { hash } = useLocation();
  const postMessage = usePortalPostMessage();

  const [body, setBody] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);

  useEffect(() => {
    if (hash === '#messages') {
      document.getElementById('messages')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [hash]);

  const send = async () => {
    const trimmed = body.trim();
    if (!trimmed) {
      setFieldError('Write something before sending.');
      return;
    }
    if (trimmed.length > 2000) {
      setFieldError('That is over the 2,000 character limit. Shorten it and send again.');
      return;
    }

    setFieldError(null);
    try {
      await postMessage.mutateAsync({ id: job.id, body: trimmed });
      setBody('');
      toast.success('Message sent', 'The office has been notified and will reply here.');
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <Card id="messages" className="scroll-mt-24">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <MessageSquareIcon aria-hidden className="size-4 text-muted-foreground" />
          Messages
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          Your conversation with the PlastaGo office about this pickup.
        </p>
      </CardHeader>

      <CardContent className="space-y-4">
        {job.messages.length === 0 ? (
          <EmptyState
            icon={MessageSquareIcon}
            title="No messages yet"
            description="Anything the office sends about this pickup appears here. You can write to them below."
          />
        ) : (
          <ol className="space-y-3">
            {job.messages.map((message) => (
              <li
                key={message.id}
                className={
                  // Your side of the conversation is set in and tinted, so the
                  // thread reads as two voices rather than a log.
                  message.fromCustomer
                    ? 'ml-6 rounded-lg border border-brand-500/35 bg-brand-500/6 p-3'
                    : 'rounded-lg border border-border p-3'
                }
              >
                <p className="text-sm whitespace-pre-wrap">{message.body}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {message.mine
                    ? 'You'
                    : message.fromCustomer
                      ? message.author
                      : `${message.author} (PlastaGo)`}{' '}
                  · {formatDateTime(message.at)}
                </p>
              </li>
            ))}
          </ol>
        )}

        <div className="space-y-3 border-t border-border pt-4">
          <Field
            id="pickup-message"
            label="Write to the office"
            error={fieldError ?? undefined}
            hint="They are notified straight away and reply here."
          >
            {(control) => (
              <Textarea
                {...control}
                rows={3}
                maxLength={2000}
                value={body}
                placeholder="The gate code has changed to 2291 — the new one is on the fence."
                onChange={(event) => {
                  setBody(event.target.value);
                  setFieldError(null);
                }}
              />
            )}
          </Field>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground tabular-nums">
              {body.length} / 2,000
            </span>
            <Button
              size="sm"
              disabled={postMessage.isPending || body.trim().length === 0}
              onClick={() => void send()}
            >
              {postMessage.isPending && <Spinner label="Sending" />}
              <SendIcon aria-hidden />
              Send
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

/* ── M5.4 — a change request, once the pickup is committed ────────────────── */

function ChangeRequestDialog({
  job,
  open,
  onClose,
  onSent,
  mutation,
}: {
  job: PortalJob;
  open: boolean;
  onClose: () => void;
  onSent: () => void;
  mutation: ReturnType<typeof usePortalRequestChange>;
}) {
  const toast = useToast();
  const now = useNow(300_000);
  const [kind, setKind] = useState<'reschedule' | 'cancel' | 'other'>('reschedule');
  const [requestedDate, setRequestedDate] = useState('');
  const [note, setNote] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);

  const today = todayInSydney(now);

  const close = () => {
    setKind('reschedule');
    setRequestedDate('');
    setNote('');
    setFieldError(null);
    onClose();
  };

  const send = async () => {
    if (kind === 'reschedule' && !requestedDate) {
      setFieldError('Tell us the date you would prefer.');
      return;
    }
    if (note.trim().length === 0) {
      setFieldError('A short note helps the office sort this out in one call instead of two.');
      return;
    }

    setFieldError(null);
    try {
      await mutation.mutateAsync({
        id: job.id,
        input: {
          kind,
          requestedDate: kind === 'reschedule' ? requestedDate : null,
          note: note.trim(),
        },
      });
      setKind('reschedule');
      setRequestedDate('');
      setNote('');
      onSent();
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      title={`Request a change to pickup #${String(job.jobNumber)}`}
      description="This pickup is already scheduled with a driver, so the office needs to confirm any change."
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={mutation.isPending}>
            Cancel
          </Button>
          <Button onClick={() => void send()} disabled={mutation.isPending}>
            {mutation.isPending && <Spinner label="Sending" />}
            Send request
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field id="change-kind" label="What do you need?">
          {(control) => (
            <Select
              {...control}
              value={kind}
              onChange={(event) => {
                setKind(event.target.value as typeof kind);
                setFieldError(null);
              }}
            >
              <option value="reschedule">Move it to a different date</option>
              <option value="cancel">Cancel it</option>
              <option value="other">Something else</option>
            </Select>
          )}
        </Field>

        {kind === 'reschedule' && (
          <Field
            id="change-date"
            label="Preferred new date"
            required
            error={fieldError ?? undefined}
            hint="We will confirm what is possible on the day's run."
          >
            {(control) => (
              <DatePicker
                {...control}
                min={today}
                value={requestedDate}
                onChange={(event) => {
                  setRequestedDate(event.target.value);
                  setFieldError(null);
                }}
              />
            )}
          </Field>
        )}

        <Field
          id="change-note"
          label="Anything we should know"
          required
          error={kind === 'reschedule' ? undefined : (fieldError ?? undefined)}
          hint="The more specific, the fewer phone calls."
        >
          {(control) => (
            <Textarea
              {...control}
              rows={3}
              maxLength={500}
              value={note}
              placeholder="Concrete pour moved — the board will not be accessible until Thursday."
              onChange={(event) => {
                setNote(event.target.value);
                setFieldError(null);
              }}
            />
          )}
        </Field>

        <Alert variant="info" title="Nothing changes until we confirm">
          {committedTo(job.status).sentence} Sending this request tells the office; it does not
          move the job on its own.
        </Alert>
      </div>
    </Dialog>
  );
}
