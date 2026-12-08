import {
  BILLED_WEIGHT_SOURCE_LABELS,
  chargeTypeName,
  EXCEPTION_REASON_LABELS,
  EXCEPTION_REASONS,
  FUTILE_DECIDED_EVENT_LABELS,
  JOB_DOCUMENT_KIND_LABELS,
  OPEN_JOB_STATUSES,
  WEIGHT_BASIS_HINTS,
  WEIGHT_BASIS_LABELS,
  type JobCharge,
  type OfficeCancelReason,
} from '@plastago/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ConfirmDialog,
  DatePicker,
  Dialog,
  EmptyState,
  ErrorState,
  Field,
  Select,
  Skeleton,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTrigger,
  Textarea,
  buttonVariants,
  useToast,
} from '@plastago/ui';
import {
  BanIcon,
  CalendarIcon,
  ExternalLinkIcon,
  FileIcon,
  RotateCcwIcon,
  ImageIcon,
  LockIcon,
  MapPinIcon,
  PlusIcon,
  ReceiptIcon,
  TruckIcon,
} from 'lucide-react';
import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { countComplianceGaps } from '@/components/jobs/compliance-gaps';
import { ComplianceTab } from '@/components/jobs/compliance-tab';
import { DetailList } from '@/components/detail-list';
import { AtRiskBadge, JobStatusBadge, UrgentBadge } from '@/components/domain-badges';
import { PageHeader } from '@/components/page-header';
import { EvidenceGrid } from '@/components/queues/evidence-grid';
import { useAuth } from '@/features/auth/auth-context';
import { feePhrase } from '@/features/booking-confirmations/fee-wording';
import { AddToRunDialog } from '@/features/dispatch/components/add-to-run-dialog';
import { AddChargeDialog } from '@/features/jobs/components/add-charge-dialog';
import {
  ChangeChargeDialog,
  ChargeRowActions,
  RemoveChargeDialog,
} from '@/features/jobs/components/change-charge-dialogs';
import { JobCommentThreads } from '@/features/jobs/components/comment-thread';
import { JobInvoiceList } from '@/features/jobs/components/job-invoice-list';
import { PublicJobLinkRow } from '@/features/jobs/components/public-job-link';
import { ResendChargeEmailButton } from '@/features/jobs/components/resend-charge-email';
import { EMAILED_CHARGES } from '@/features/jobs/emailed-charges';
import { SetAreaDialog } from '@/features/jobs/components/set-area-dialog';
import { SetWeightDialog } from '@/features/jobs/components/set-weight-dialog';
import { weightBillingSentence } from '@/features/jobs/weight-billing';
import { SetQuantityDialog } from '@/features/jobs/components/set-quantity-dialog';
import { SiteContactDialog } from '@/features/jobs/components/site-contact-dialog';
import { useRaiseInvoiceForJob } from '@/features/invoices/queries';
import { useCancelJob, useJob, useRescheduleJob, useUnarriveJob } from '@/features/jobs/queries';
import { reasonLabel } from '@/features/settings/driver-list-labels';
import { useBrandLookup } from '@/features/brands/queries';
import { useDriverLists, useSettings } from '@/features/settings/queries';
import { todayInSydney } from '@/lib/business-day';
import { describeError } from '@/lib/error-message';
import {
  formatArea,
  formatDate,
  formatDateTime,
  formatInvoiceNumber,
  formatMobile,
  formatMoney,
  formatWeight,
} from '@/lib/format';

const TABS = [
  'overview',
  'timeline',
  'charges',
  'photos',
  'documents',
  'comments',
  'compliance',
  'invoice',
] as const;
type TabKey = (typeof TABS)[number];

/**
 * Statuses with no Reschedule and no Cancel left in them.
 *
 * ⚠️ `futile` belongs here, and leaving it out is what put two dead buttons on
 * every futile job. The server refuses both — its own list of what may still be
 * cancelled or rescheduled is `booked · assigned · in-transit · arrived` — so
 * the header offered actions that could only ever answer "that job is finished,
 * so there is nothing left to reschedule".
 *
 * A futile pickup is not rescheduled in place either way: the $120 stays on it
 * and the Futile review books a NEW job. That decision lives on the review, and
 * the alert on this page links to it.
 */
const TERMINAL = ['completed', 'admin-complete', 'cancelled', 'futile'] as const;

/**
 * The timeline entries that put the "Out of area" bar on a job (7 Dec).
 *
 * "Out of area" is written when a booking outside every zone has its charge
 * worked out by road; "Suburb added automatically" when the job's suburb was
 * not on the list and was added as it was booked. Matched by label because the
 * timeline is where the API records both — there is no flag on the job.
 */
const OUT_OF_AREA_EVENT_LABELS: ReadonlySet<string> = new Set([
  'Out of area',
  'Suburb added automatically',
]);

/**
 * One job (M2.3).
 *
 * The full record: all parties, the site, the timeline of status changes with
 * timestamps and actors, m² and weight, itemised charges, photos, documents,
 * comments and the linked invoice.
 *
 * ── Two things the tabs are careful about ──────────────────────────────────
 *  • **m² and kg are shown as different quantities**, never as two units of one
 *    thing. m² is the board installed and what gets priced; kg is the waste
 *    actually recovered. The office always sees the weight a driver recorded
 *    (since 7 Dec every bagged job is weighed); a job with none shows no weight
 *    at all rather than a zero, because a zero reads as "we collected nothing".
 *    Whether the CUSTOMER sees it is decided on the server.
 *  • **Charges carry their provenance.** A driver-raised charge shows who raised
 *    it and how many photos back it, because that is what turns a disputed $90
 *    into a paid $90.
 */
export function AdminJobDetailPage() {
  const { jobId } = useParams();
  const [params, setParams] = useSearchParams();
  const toast = useToast();

  const { can, user } = useAuth();
  const { data: job, error, isPending, refetch } = useJob(jobId);
  const cancelJob = useCancelJob();
  const rescheduleJob = useRescheduleJob();
  const unarriveJob = useUnarriveJob();
  const [unarriveOpen, setUnarriveOpen] = useState(false);
  const raiseInvoice = useRaiseInvoiceForJob();

  /*
   * ── The Allocator sees the job, not the price (M1.5) ──────────────────────
   * Two whole tabs are commercial — Charges and Invoice — so they are removed
   * rather than emptied: a tab that opens onto "you cannot see this" is worse
   * than no tab, because it advertises exactly what it withholds.
   *
   * This is a UI courtesy rather than the boundary — the boundary is the server,
   * which now nulls `totalExGst`, `gst`, `totalIncGst` and drops `charges` for a
   * caller without `pricing:view` (see `redactPricing` in `job.service.ts`).
   * Until it did, the numbers arrived anyway and were one devtools panel away.
   */
  const seesPricing = can('pricing:view');
  // The job's own brand's prefix — every invoice on a job prints it (2 Nov).
  const invoicePrefix = useBrandLookup().prefixOf(job?.brandId);
  // A driver's reason is a key into the editable list (21 Oct); this is its wording.
  const driverLists = useDriverLists().data;
  // Charge TYPES are named by the office too (27 Nov) — the grey line under each charge.
  const chargeTypes = useSettings().data?.pricing.additionalServices;

  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState<OfficeCancelReason>('customer-request');
  const [cancelNote, setCancelNote] = useState('');
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const [newReadyDate, setNewReadyDate] = useState('');
  const [areaOpen, setAreaOpen] = useState(false);
  const [weightOpen, setWeightOpen] = useState(false);
  const [quantityOpen, setQuantityOpen] = useState(false);
  const [chargeOpen, setChargeOpen] = useState(false);
  // Change or remove one charge (Matt, 27 Nov). By id: the row is re-read after every save.
  const [chargeAction, setChargeAction] = useState<{
    mode: 'change' | 'remove';
    chargeId: string;
  } | null>(null);
  const [runOpen, setRunOpen] = useState(false);
  const [siteContactOpen, setSiteContactOpen] = useState(false);

  const visibleTabs: readonly TabKey[] = seesPricing
    ? TABS
    : TABS.filter((key) => key !== 'charges' && key !== 'invoice');

  // A typed or bookmarked `?tab=charges` falls back to the overview rather than
  // rendering a panel whose trigger is not on the page.
  const rawTab = params.get('tab');
  const tab: TabKey = (visibleTabs as readonly string[]).includes(rawTab ?? '')
    ? (rawTab as TabKey)
    : 'overview';

  const setTab = (next: string) => {
    setParams(
      (current) => {
        const nextParams = new URLSearchParams(current);
        if (next === 'overview') nextParams.delete('tab');
        else nextParams.set('tab', next);
        return nextParams;
      },
      { replace: true },
    );
  };

  const breadcrumbs = [{ label: 'Jobs', to: '/admin/jobs' }];

  if (error) {
    const described = describeError(error);
    return (
      <div className="space-y-6">
        <PageHeader title="Job" breadcrumbs={breadcrumbs} />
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

  if (isPending || !job) {
    return (
      <div className="space-y-6">
        <PageHeader title="Loading…" breadcrumbs={breadcrumbs} />
        <Card className="p-5">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="mt-4 h-40 w-full" />
        </Card>
      </div>
    );
  }

  // Only things someone has to ACT on. See the note on the tab trigger.
  const complianceGaps = countComplianceGaps(job);

  /*
   * "Set m²" (23 Oct): a job with no m² — its purchase order had none — can
   * have it set until it reaches an invoice. Priced per m², it cannot be
   * invoiced without it, so the page says so up front.
   */
  const hasArea = job.expectedAreaM2 !== null && job.expectedAreaM2 > 0;
  const openForPricing = job.invoiceStatus === 'not-invoiced' && job.status !== 'cancelled';
  // A set-price item is counted, not measured (6 Nov) — it never asks for m².
  const canSetArea = seesPricing && !hasArea && !job.setPriceItem && openForPricing;
  const waitingForArea = canSetArea && job.areaPriced && job.status !== 'futile';
  /*
   * Charged per kg (Matt, 16 Nov) — the kg is set, or corrected, until the job
   * reaches an invoice; without it the invoice waits.
   */
  const hasKg = job.expectedWeightKg !== null && job.expectedWeightKg > 0;
  /*
   * 27 Nov — what it is billed on once finished (the crane scale, the
   * weighbridge, or the office), and Set kg while the invoice billing it is
   * still unsent — the server says which.
   */
  const weightBilling = job.weightBilling;
  const billedKg = weightBilling?.kg ?? null;
  const finishedJob = job.status === 'completed' || job.status === 'admin-complete';
  const canSetKg =
    seesPricing && job.weightPriced && (weightBilling ? weightBilling.editable : openForPricing);
  const waitingForKg =
    canSetKg && !(weightBilling ? billedKg !== null : hasKg) && job.status !== 'futile';
  // Rule 2 and rule 5: an estimate, or far from the expected — checked before Send.
  const checkKg =
    seesPricing &&
    finishedJob &&
    weightBilling !== null &&
    (weightBilling.estimated || weightBilling.bigDifference);
  /*
   * "Change quantity" (6 Nov): two hook bins where one was booked. Until the
   * job reaches an invoice, like the m² — and only for a set-price item.
   */
  const canSetQuantity = seesPricing && job.setPriceItem && openForPricing;
  const itemLine = job.setPriceItem
    ? `${job.itemQuantity.toLocaleString('en-AU')} × ${job.freightItemName}`
    : job.freightItemName;

  const isTerminal = (TERMINAL as readonly string[]).includes(job.status);
  /*
   * "Edit site contact" (Matt, 7 Dec: editable recipients) — the office roles,
   * allocators included, as on the server. Not on a cancelled job: nobody is
   * emailed about one.
   */
  const canEditSiteContact =
    job.status !== 'cancelled' &&
    (user?.roles.some(
      (role) =>
        role === 'super-admin' ||
        role === 'operations' ||
        role === 'office-staff' ||
        role === 'allocator',
    ) ??
      false);
  const siteContactLine = [
    job.siteContactName,
    job.siteContactMobile ? formatMobile(job.siteContactMobile) : null,
    job.siteContactEmail,
  ]
    .filter(Boolean)
    .join(' · ');
  // Matt, 16 Nov — an open job not yet on a run, for whoever runs Dispatch.
  const canPlaceOnRun =
    can('dispatch:manage') &&
    job.runId === null &&
    (OPEN_JOB_STATUSES as readonly string[]).includes(job.status);
  // The review wrote its decision on this job's timeline — see the futile alert.
  const futileDecided = job.events.some((event) =>
    (Object.values(FUTILE_DECIDED_EVENT_LABELS) as readonly string[]).includes(event.label),
  );
  /*
   * The futile alert quotes THIS job's fee (7 Dec) — its own `futile-pickup`
   * charge, which its customer's card priced — not a "$120" typed into the
   * copy. No such charge (or a seat not shown money): no amount.
   */
  const futileCharge = job.charges.find(
    (charge) => charge.code === 'futile-pickup' && charge.approvalState !== 'rejected',
  );
  const futileFee = seesPricing ? (futileCharge?.amount ?? null) : null;
  /*
   * The out-of-area bar (7 Dec): the booking was outside every zone, so an
   * out-of-area charge was worked out by road — or its suburb was not on the
   * list and was added on the spot. Either is worth a look before the job is
   * invoiced. Read off the timeline, newest first, two lines at most.
   */
  const outOfAreaNotes = job.events
    .filter((event) => OUT_OF_AREA_EVENT_LABELS.has(event.label))
    // `filter` made a copy, so sorting it leaves `job.events` alone.
    .sort((a, b) => b.at.localeCompare(a.at))
    .map((event) => ({ id: event.id, detail: event.detail?.trim() ?? '' }))
    .filter((note) => note.detail !== '')
    .slice(0, 2);
  const outOfArea = job.events.some((event) => OUT_OF_AREA_EVENT_LABELS.has(event.label));
  // Km were charged — or only the suburb was added (inside a zone: no charge).
  const chargedOutOfArea = job.events.some((event) => event.label === 'Out of area');

  /*
   * Finished work that has not been billed yet, in front of somebody allowed to
   * see money. The server checks all of it again — this only decides whether
   * offering the button makes sense.
   *
   * ⚠️ "Not billed" includes a charge approved AFTER the job was invoiced. The
   * button used to vanish the moment a job had any invoice, so such a charge sat
   * approved, on no invoice, with no way to bill it. A futile job is billed its
   * fee and nothing else, so only the fee counts there.
   */
  const jobFinished =
    job.status === 'completed' || job.status === 'admin-complete' || job.status === 'futile';
  const unbilledCharges = job.charges.filter(
    (charge) =>
      (charge.approvalState === 'approved' || charge.approvalState === 'not-required') &&
      !charge.invoiced &&
      (job.status !== 'futile' || charge.code === 'futile-pickup'),
  );
  /*
   * What the job comes to (24 Nov): its charges, added up — not the booked
   * price. `job.totalExGst` stays the rate engine's quote, because percentage
   * charges and re-pricing are measured against it; but shown as the total it
   * read $236 under lines that came to $301 once a fuel levy and bags were
   * added. Counted the way the invoice counts them: approved or not needing
   * approval; one awaiting approval is shown apart, and a rejected one never
   * counts. A futile job bills its fee alone. No charge lines at all (a job
   * from before itemised charges) falls back to the booked price.
   */
  const counted = (charge: JobCharge) => job.status !== 'futile' || charge.code === 'futile-pickup';
  const centsOf = (state: (charge: JobCharge) => boolean): number =>
    job.charges
      .filter((charge) => counted(charge) && state(charge))
      .reduce((sum, charge) => sum + Math.round(Number(charge.amount) * 100), 0);
  const billableCents = centsOf(
    (charge) => charge.approvalState === 'approved' || charge.approvalState === 'not-required',
  );
  const awaitingCents = centsOf((charge) => charge.approvalState === 'pending');
  const asMoney = (cents: number) => (cents / 100).toFixed(2);
  const fromCharges = job.charges.length > 0;
  const valueExGst = fromCharges ? asMoney(billableCents) : job.totalExGst;
  const valueGst = fromCharges ? asMoney(Math.round(billableCents / 10)) : job.gst;
  const valueIncGst = fromCharges
    ? asMoney(billableCents + Math.round(billableCents / 10))
    : job.totalIncGst;

  const canRaiseInvoice =
    seesPricing &&
    jobFinished &&
    (job.invoiceStatus === 'not-invoiced' || unbilledCharges.length > 0);
  const atRisk = !isTerminal && job.status !== 'futile' && job.targetDate <= todayInSydney();
  const capturesWeight = job.recoveredWeightKg !== null;

  const doCancel = async () => {
    try {
      await cancelJob.mutateAsync({ id: job.id, reason: cancelReason, note: cancelNote });
      toast.success(
        `Job #${String(job.jobNumber)} cancelled`,
        EXCEPTION_REASON_LABELS[cancelReason],
      );
      setCancelOpen(false);
      setCancelNote('');
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const doUnarrive = async () => {
    try {
      await unarriveJob.mutateAsync(job.id);
      toast.success(
        'Arrival cleared',
        `No charge. Job #${String(job.jobNumber)} is back with the jobs to place, and the allocator has been alerted.`,
      );
      setUnarriveOpen(false);
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const doReschedule = async () => {
    try {
      await rescheduleJob.mutateAsync({ id: job.id, readyDate: newReadyDate });
      toast.success(
        'Ready date updated',
        `Target date recalculated from ${formatDate(newReadyDate)}. If it was on a run, it has come off it and the allocator has been alerted.`,
      );
      setRescheduleOpen(false);
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const doRaiseInvoice = async () => {
    try {
      const raised = await raiseInvoice.mutateAsync(job.id);

      /*
       * Named, because a split account gets TWO — the job as sold, and a second
       * for the driver's extras that needs its own purchase order before it can
       * go anywhere. "Invoice raised" would hide the one still blocked.
       */
      const blocked = raised.filter((invoice) => invoice.status === 'awaiting-po');
      // "Updated" where a late charge joined an invoice that already existed —
      // "raised" would send the office looking for a second document.
      const allUpdated = raised.every((invoice) => invoice.change === 'updated');
      // Numbered as the invoices screen numbers them — "PGA-104104", not "#104104".
      const numbered = (invoice: { invoiceNumber: number }) =>
        formatInvoiceNumber(invoice.invoiceNumber, invoicePrefix);
      const [only] = raised;
      toast.success(
        raised.length === 1 && only
          ? `Invoice ${numbered(only)} ${allUpdated ? 'updated' : 'raised'}`
          : `${String(raised.length)} invoices ${allUpdated ? 'updated' : 'raised'}`,
        blocked.length > 0
          ? `${blocked.map(numbered).join(' and ')} needs a purchase order before it can be sent.`
          : 'Ready to send from the invoices screen.',
      );
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={`Job #${String(job.jobNumber)}`}
        breadcrumbs={breadcrumbs}
        description={`${job.accountName} · ${job.siteName}, ${job.suburb}`}
        badge={
          <span className="flex flex-wrap items-center gap-1.5">
            <JobStatusBadge status={job.status} />
            {job.serviceLevel === 'urgent' && <UrgentBadge />}
            {atRisk && <AtRiskBadge />}
          </span>
        }
        actions={
          <>
            {/*
              "Unarrive" (Matt, 21 Oct) — the driver marked arrived and then
              could not do the job. Only an arrived job has an arrival to undo.
            */}
            {/*
              "Add to run" (Matt, 16 Nov) — for whoever runs Dispatch, on an
              open job that is not on a run yet. The board's own rules apply.
            */}
            {canPlaceOnRun && (
              <Button
                variant="outline"
                onClick={() => {
                  setRunOpen(true);
                }}
              >
                <TruckIcon aria-hidden />
                Add to run
              </Button>
            )}
            {job.status === 'arrived' && (
              <Button
                variant="outline"
                onClick={() => {
                  setUnarriveOpen(true);
                }}
              >
                <RotateCcwIcon aria-hidden />
                Unarrive
              </Button>
            )}
            {!isTerminal && (
              <>
                <Button
                  variant="outline"
                  onClick={() => {
                    setNewReadyDate(job.readyDate);
                    setRescheduleOpen(true);
                  }}
                >
                  <CalendarIcon aria-hidden />
                  Reschedule
                </Button>
                <Button
                  variant="outline"
                  onClick={() => {
                    setCancelOpen(true);
                  }}
                >
                  <BanIcon aria-hidden />
                  Cancel job
                </Button>
              </>
            )}
            {/*
              M7.1 — the step that turns finished work into money.

              ⚠️ There was no way to do this anywhere in the product. The
              endpoint existed and was guarded, and nothing called it: no
              screen, no completion hook, no worker. Invoices were only ever
              present because the seed wrote them, so in real use a completed
              job's charges would have sat on the job for ever.

              Deliberately a human pressing a button rather than something that
              fires on completion: the driver's charges go to the approvals
              queue first, and invoicing the moment the truck leaves would bill
              a contamination fee nobody has agreed to yet.

              Sits ALONGSIDE reschedule and cancel rather than replacing them,
              because a futile job is both — still reschedulable, and already
              billable for the attendance fee.
            */}
            {canRaiseInvoice && (
              <Button
                onClick={() => {
                  void doRaiseInvoice();
                }}
                disabled={raiseInvoice.isPending}
              >
                <ReceiptIcon aria-hidden />
                {raiseInvoice.isPending
                  ? 'Billing…'
                  : job.invoiceStatus === 'not-invoiced'
                    ? 'Raise invoice'
                    : 'Bill new charges'}
              </Button>
            )}
          </>
        }
      />

      {/*
        7 Dec QA: a role that may not see money (the allocator) gets a plain
        line — the details name the amount and point at Settings, which they
        cannot open. A suburb added INSIDE a zone carries no charge, so its bar
        is titled for what happened, not "Out of area".
      */}
      {outOfArea && (
        <Alert
          variant="warning"
          title={chargedOutOfArea ? 'Out of area' : 'Suburb added automatically'}
        >
          {seesPricing ? (
            <>
              {outOfAreaNotes.map((note) => (
                <span key={note.id} className="block">
                  {note.detail}
                </span>
              ))}
              {chargedOutOfArea && (
                <span className="block">Check the out-of-area charge on this job.</span>
              )}
            </>
          ) : (
            <span className="block">
              {chargedOutOfArea
                ? 'This pickup is outside our usual area — the office checks its out-of-area charge.'
                : 'This suburb was added from a booking — the office checks its zone.'}
            </span>
          )}
        </Alert>
      )}

      {waitingForArea && (
        <Alert variant="warning" title="No m² on this job">
          {job.accountName} is charged per m², so this job can't be invoiced until its m² is set
          {job.status === 'completed' ? ' — its invoice is waiting for it' : ''}.{' '}
          <Button
            size="sm"
            variant="outline"
            className="ml-1"
            onClick={() => {
              setAreaOpen(true);
            }}
          >
            Set m²
          </Button>
        </Alert>
      )}

      {waitingForKg && (
        <Alert variant="warning" title="No kg on this job">
          It is charged per kg, so it can't be invoiced until its kg is set
          {job.status === 'completed' ? ' — its invoice is waiting for it' : ''}.{' '}
          <Button
            size="sm"
            variant="outline"
            className="ml-1"
            onClick={() => {
              setWeightOpen(true);
            }}
          >
            Set kg
          </Button>
        </Alert>
      )}

      {checkKg && weightBilling && (
        <Alert variant="destructive" title="Check the kg before the invoice is sent">
          {weightBillingSentence(weightBilling)}
          {canSetKg && (
            <Button
              size="sm"
              variant="outline"
              className="ml-1"
              onClick={() => {
                setWeightOpen(true);
              }}
            >
              Set kg
            </Button>
          )}
        </Alert>
      )}

      {job.status === 'futile' && (
        <Alert variant="destructive" title="Futile pickup">
          The driver attended and could not collect
          {job.exceptionReason ? ` — ${reasonLabel(driverLists, job.exceptionReason)}` : ''}.{' '}
          {feePhrase('A', futileFee, 'futile fee')} applies whether the job is rescheduled or
          cancelled, and the driver’s photos and the GPS on the timeline are what make that stand
          up.
          {/*
            Where the decision actually lives. This job is terminal — rebooking
            creates a NEW one, which only the review can do — so sending people
            there beats leaving them hunting for a button that cannot exist.

            ⚠️ Only while there is something to decide, and only as a link for
            somebody who can open the queue. The link was shown to every role
            (an allocator got the Forbidden page) and stayed after the review
            was decided. The job stays `futile` either way, so its timeline is
            what says it was decided — see `FUTILE_DECIDED_EVENT_LABELS`.
          */}{' '}
          {futileDecided ? (
            'The futile review has been decided — see the timeline.'
          ) : can('queues:action') ? (
            <>
              <Link to="/admin/queues/futile" className="font-medium underline underline-offset-4">
                Decide it in Futile review
              </Link>
              , which books the new pickup.
            </>
          ) : (
            'The office decides it in Futile review, which books the new pickup.'
          )}
        </Alert>
      )}

      {/*
        Why the job was cancelled. The structured reason lives only on the job —
        the "Job cancelled" timeline event carries the note but not the reason —
        so this banner is the one place the office sees it.
      */}
      {job.status === 'cancelled' && job.exceptionReason !== null && (
        <Alert
          variant="neutral"
          title={`Cancelled — ${reasonLabel(driverLists, job.exceptionReason)}`}
        >
          {job.exceptionNote ?? 'No note was left when this job was cancelled.'}
        </Alert>
      )}

      {job.invoiceStatus === 'awaiting-po' && (
        <Alert variant="warning" title="Approved charges are waiting on a PO">
          The base invoice is not held up by this. Additional charges are invoiced separately once
          the customer issues a purchase order for them.
        </Alert>
      )}

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList label="Job sections">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="timeline" badge={job.events.length}>
            Timeline
          </TabsTrigger>
          {seesPricing && (
            <TabsTrigger value="charges" badge={job.charges.length || undefined}>
              Charges
            </TabsTrigger>
          )}
          <TabsTrigger value="photos" badge={job.photos.length || undefined}>
            Photos
          </TabsTrigger>
          <TabsTrigger value="documents" badge={job.documents.length || undefined}>
            Documents
          </TabsTrigger>
          <TabsTrigger value="comments" badge={job.comments.length || undefined}>
            Comments
          </TabsTrigger>
          {/*
            M4.8 — the safety record.

            Ungated: every office role can read it, including the allocator who
            holds no pricing capability. A compliance obligation is not
            commercial information, and the person most likely to be asked "was
            that truck checked" is the one who manages the drivers.

            The badge fires only on a GAP — a required assessment that never
            happened, an unsafe site, a failed pre-start item. A tab that always
            carried a count would train everyone to ignore the one time it means
            something.
          */}
          <TabsTrigger value="compliance" badge={complianceGaps || undefined}>
            Compliance
          </TabsTrigger>
          {seesPricing && <TabsTrigger value="invoice">Invoice</TabsTrigger>}
        </TabsList>

        {/* ── Overview ─────────────────────────────────────────────────── */}
        <TabsPanel value="overview">
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <Card className="lg:col-span-2">
              <CardHeader>
                <CardTitle>Job</CardTitle>
              </CardHeader>
              <CardContent>
                <DetailList
                  columns={2}
                  items={[
                    {
                      label: 'Account',
                      value: (
                        <Link
                          to={`/admin/customers/${job.accountId}`}
                          className="focus-ring rounded text-primary underline-offset-4 hover:underline"
                        >
                          {job.accountName}
                        </Link>
                      ),
                    },
                    { label: 'Builder on site', value: job.builderName },
                    /*
                     * Who the pickup emails go to (Matt, 7 Dec). Booked once and
                     * never shown here before, so a changed supervisor could not
                     * even be checked, let alone corrected.
                     */
                    {
                      label: 'Site contact',
                      wide: true,
                      value: (
                        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                          <span>
                            {siteContactLine ||
                              'None — pickup emails go to the customer’s contacts ticked Pickup emails'}
                          </span>
                          {canEditSiteContact && (
                            <Button
                              variant="link"
                              size="sm"
                              className="h-auto px-0"
                              onClick={() => {
                                setSiteContactOpen(true);
                              }}
                            >
                              {siteContactLine ? 'Edit site contact' : 'Add site contact'}
                            </Button>
                          )}
                        </span>
                      ),
                    },
                    { label: 'Site', value: job.siteName },
                    /*
                     * The street address and the lot, which the office types at
                     * booking and could not read back anywhere.
                     *
                     * This row used to be `siteName, suburb` and nothing else.
                     * `addressLine` and `lotNumber` were stored, and rendered
                     * only in the DRIVER app — so the one person who could check
                     * the address was right was the one already standing at it.
                     * The office answering "which site is this?" on the phone
                     * had the site name and a suburb.
                     */
                    {
                      label: 'Address',
                      value: [
                        job.lotNumber ? `Lot ${job.lotNumber}` : null,
                        job.addressLine,
                        `${job.suburb} ${job.postcode}`,
                      ]
                        .filter(Boolean)
                        .join(', '),
                    },
                    { label: 'Zone', value: job.zoneLabel },
                    { label: 'Customer reference', value: job.poNumber ?? '—' },
                    { label: 'Purchase order', value: job.poNumber ?? 'Not supplied' },
                    { label: 'Ready date', value: formatDate(job.readyDate) },
                    {
                      label: 'Target date',
                      value: (
                        <span className={atRisk ? 'font-medium text-destructive' : undefined}>
                          {formatDate(job.targetDate)}
                        </span>
                      ),
                    },
                    { label: 'Freight item', value: itemLine },
                    { label: 'Driver', value: job.driverName ?? 'Unallocated' },
                    { label: 'Notes', value: job.notes || '—', wide: true },
                    // Matt, 16 Nov: "Show public job link in job card".
                    {
                      label: 'Public job link',
                      value: <PublicJobLinkRow jobId={job.id} />,
                      wide: true,
                    },
                  ]}
                />
              </CardContent>
            </Card>

            <div className="space-y-4">
              <Card>
                <CardHeader>
                  <CardTitle>Quantities</CardTitle>
                </CardHeader>
                <CardContent>
                  <DetailList
                    columns={1}
                    items={[
                      job.setPriceItem
                        ? {
                            label: 'Quantity',
                            value: (
                              <span className="flex flex-wrap items-center gap-2">
                                <span>{itemLine}</span>
                                {canSetQuantity && (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    onClick={() => {
                                      setQuantityOpen(true);
                                    }}
                                  >
                                    Change quantity
                                  </Button>
                                )}
                              </span>
                            ),
                          }
                        : {
                            label: 'Expected area',
                            value: canSetArea ? (
                              <span className="flex flex-wrap items-center gap-2">
                                <span className="text-muted-foreground">Not set</span>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => {
                                    setAreaOpen(true);
                                  }}
                                >
                                  Set m²
                                </Button>
                              </span>
                            ) : (
                              formatArea(job.expectedAreaM2)
                            ),
                          },
                      // Charged per kg (16 Nov): the kg it is invoiced on.
                      /*
                       * 27 Nov — once the job is finished, the kg it is BILLED
                       * on, where that came from, and the kg it was booked at.
                       */
                      ...(finishedJob && weightBilling
                        ? [
                            {
                              label: 'Billed kg',
                              value: (
                                <span className="flex flex-wrap items-center gap-2">
                                  {billedKg !== null ? (
                                    <span
                                      className={
                                        weightBilling.estimated || weightBilling.bigDifference
                                          ? 'font-semibold text-destructive'
                                          : undefined
                                      }
                                    >
                                      {billedKg.toLocaleString('en-AU')} kg
                                    </span>
                                  ) : (
                                    <span className="text-muted-foreground">Not set</span>
                                  )}
                                  <Badge
                                    variant={
                                      weightBilling.estimated || weightBilling.bigDifference
                                        ? 'destructive'
                                        : weightBilling.source === 'crane-scale' ||
                                            weightBilling.source === 'weighbridge'
                                          ? 'success'
                                          : 'secondary'
                                    }
                                  >
                                    {BILLED_WEIGHT_SOURCE_LABELS[weightBilling.source]}
                                    {weightBilling.estimated ? ' · estimated' : ''}
                                  </Badge>
                                  {weightBilling.expectedKg !== null &&
                                    weightBilling.source !== 'expected' && (
                                      <span className="text-xs text-muted-foreground">
                                        expected {weightBilling.expectedKg.toLocaleString('en-AU')}{' '}
                                        kg
                                      </span>
                                    )}
                                  {weightBilling.waitingForWeighbridge && (
                                    <span className="text-xs text-muted-foreground">
                                      Hand loaded — waiting for the weighbridge
                                    </span>
                                  )}
                                  {canSetKg && (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      onClick={() => {
                                        setWeightOpen(true);
                                      }}
                                    >
                                      {billedKg !== null ? 'Change kg' : 'Set kg'}
                                    </Button>
                                  )}
                                </span>
                              ),
                            },
                          ]
                        : []),
                      ...(!(finishedJob && weightBilling) && (job.weightPriced || hasKg)
                        ? [
                            {
                              label: 'Expected kg',
                              value: (
                                <span className="flex flex-wrap items-center gap-2">
                                  {hasKg ? (
                                    <span>
                                      {(job.expectedWeightKg ?? 0).toLocaleString('en-AU')} kg
                                    </span>
                                  ) : (
                                    <span className="text-muted-foreground">Not set</span>
                                  )}
                                  {canSetKg && (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      onClick={() => {
                                        setWeightOpen(true);
                                      }}
                                    >
                                      {hasKg ? 'Change kg' : 'Set kg'}
                                    </Button>
                                  )}
                                </span>
                              ),
                            },
                          ]
                        : []),
                      { label: 'Recycling bags', value: job.bagCount },
                      /*
                       * Matt, 07:37 — what came off site against what the order
                       * allowed for. Shown only once the driver has counted,
                       * and only when the two disagree: on the great majority
                       * of jobs they match, and a row repeating the figure above
                       * would just be noise on every screen.
                       */
                      ...(job.collectedBagCount !== null && job.collectedBagCount !== job.bagCount
                        ? [
                            {
                              label:
                                job.collectedBagCount > job.bagCount
                                  ? `Bags collected (${String(job.collectedBagCount - job.bagCount)} over the PO)`
                                  : 'Bags collected',
                              value: job.collectedBagCount,
                            },
                          ]
                        : []),
                      // Only shown where the account captures it — a zero would
                      // read as "we recovered nothing", which is not the same
                      // thing as "we do not measure it here".
                      ...(capturesWeight
                        ? [
                            {
                              label: 'Recovered weight',
                              /*
                               * The basis sits ON the number, not beside it.
                               *
                               * Matt, 56:11: a driver-weighed job records an
                               * "actual weight"; one derived from the weighbridge
                               * total records an "estimated weight". This figure
                               * ends up on a diversion certificate that goes into
                               * a Green Star submission, so anyone reading it has
                               * to be able to tell a measurement from a share-out
                               * without opening the tip-off record to find out.
                               */
                              value: (
                                <span className="flex flex-wrap items-center gap-1.5">
                                  <span>{formatWeight(job.recoveredWeightKg)}</span>
                                  {job.recoveredWeightBasis !== null && (
                                    <Badge
                                      variant={
                                        job.recoveredWeightBasis === 'actual'
                                          ? 'success'
                                          : 'secondary'
                                      }
                                      title={
                                        job.weighingMethod === 'weighbridge'
                                          ? 'Weighed at the weighbridge — the truck carried only this job'
                                          : WEIGHT_BASIS_HINTS[job.recoveredWeightBasis]
                                      }
                                    >
                                      {WEIGHT_BASIS_LABELS[job.recoveredWeightBasis]}
                                    </Badge>
                                  )}
                                  {/* Matt, 16 Nov — which scale. */}
                                  {job.weighingMethod !== null && (
                                    <span className="text-xs text-muted-foreground">
                                      {job.weighingMethod === 'weighbridge'
                                        ? 'Weighbridge'
                                        : 'Crane scale'}
                                    </span>
                                  )}
                                </span>
                              ),
                            },
                          ]
                        : []),
                      {
                        label: 'Time on site',
                        value:
                          job.onSiteMinutes === null
                            ? '—'
                            : `${String(job.onSiteMinutes)} min (Arrived → Complete)`,
                      },
                    ]}
                  />
                </CardContent>
              </Card>

              {seesPricing && (
                <Card>
                  <CardHeader>
                    <CardTitle>Value</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <dl className="space-y-1 text-sm">
                      <div className="flex justify-between">
                        <dt className="text-muted-foreground">Ex GST</dt>
                        <dd className="font-medium tabular-nums">{formatMoney(valueExGst)}</dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-muted-foreground">GST</dt>
                        <dd className="tabular-nums">{formatMoney(valueGst)}</dd>
                      </div>
                      <div className="flex justify-between border-t border-border pt-1.5">
                        <dt className="font-medium">Inc GST</dt>
                        <dd className="font-display text-lg font-semibold tabular-nums">
                          {formatMoney(valueIncGst)}
                        </dd>
                      </div>
                      {awaitingCents > 0 && (
                        <p className="pt-1 text-xs text-muted-foreground">
                          Plus {formatMoney(asMoney(awaitingCents))} ex GST awaiting approval.
                        </p>
                      )}
                    </dl>
                  </CardContent>
                </Card>
              )}
            </div>
          </div>
        </TabsPanel>

        {/* ── Timeline ─────────────────────────────────────────────────── */}
        <TabsPanel value="timeline">
          <Card>
            <CardHeader>
              <CardTitle>Status history</CardTitle>
            </CardHeader>
            <CardContent>
              <ol className="relative space-y-4 border-l border-border pl-5">
                {job.events.map((event) => (
                  <li key={event.id} className="relative">
                    <span
                      aria-hidden
                      className="absolute top-1.5 -left-[1.4rem] size-2 rounded-full bg-brand-500 ring-2 ring-card"
                    />
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <p className="text-sm font-medium">{event.label}</p>
                      {event.status && <JobStatusBadge status={event.status} />}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {formatDateTime(event.at)} · {event.actor}
                      {/* M4.2 — driver status changes carry a position. */}
                      {event.latitude !== null && event.longitude !== null && (
                        <span className="ml-1 inline-flex items-center gap-1">
                          <MapPinIcon aria-hidden className="size-3" />
                          {event.latitude.toFixed(4)}, {event.longitude.toFixed(4)}
                        </span>
                      )}
                    </p>
                    {event.detail && (
                      <p className="mt-0.5 text-sm text-muted-foreground">{event.detail}</p>
                    )}
                  </li>
                ))}
              </ol>
            </CardContent>
          </Card>
        </TabsPanel>

        {/* ── Charges ──────────────────────────────────────────────────── */}
        <TabsPanel value="charges">
          <Card>
            <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
              <span>
                <CardTitle>Itemised charges</CardTitle>
                <CardDescription>
                  The system prices the job itself. Drivers raise contamination and futile pickups
                  from their own screens; add anything else — a fuel levy, say — here.
                </CardDescription>
              </span>
              {/*
                Matt, 16 Nov. Hidden on a cancelled job rather than disabled:
                nothing can be billed against one, and the server refuses it.
              */}
              {job.status !== 'cancelled' && (
                <Button
                  size="sm"
                  onClick={() => {
                    setChargeOpen(true);
                  }}
                >
                  <PlusIcon aria-hidden />
                  Add charge
                </Button>
              )}
            </CardHeader>
            <CardContent>
              {/*
                Charges on a sent invoice can't change (Matt, 27 Nov) — said once,
                with what to do instead, naming each invoice.
              */}
              {(() => {
                const sent = [
                  ...new Set(
                    job.charges.flatMap((charge) =>
                      charge.onInvoice?.sent ? [charge.onInvoice.label] : [],
                    ),
                  ),
                ];
                if (sent.length === 0) return null;
                return (
                  <Alert
                    variant="neutral"
                    className="mb-4"
                    title={
                      sent.length === 1
                        ? `Invoice ${sent[0] ?? ''} has been sent, so its charges can’t change`
                        : `Invoices ${sent.join(' and ')} have been sent, so their charges can’t change`
                    }
                  >
                    Correct a charge in Xero with a credit note, or add a new charge for anything
                    still owed.
                  </Alert>
                );
              })()}
              {job.charges.length === 0 ? (
                <EmptyState
                  title="No charges yet"
                  description="The job is priced on completion, and drivers raise any extras from site."
                />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <caption className="sr-only">Charges for job {job.jobNumber}</caption>
                    <thead>
                      <tr className="border-b border-border">
                        <th
                          scope="col"
                          className="py-2 text-left text-xs font-semibold tracking-wide text-muted-foreground uppercase"
                        >
                          Charge
                        </th>
                        <th
                          scope="col"
                          className="py-2 text-right text-xs font-semibold tracking-wide text-muted-foreground uppercase"
                        >
                          Qty
                        </th>
                        <th
                          scope="col"
                          className="py-2 text-right text-xs font-semibold tracking-wide text-muted-foreground uppercase"
                        >
                          Rate
                        </th>
                        <th
                          scope="col"
                          className="py-2 text-right text-xs font-semibold tracking-wide text-muted-foreground uppercase"
                        >
                          Amount
                        </th>
                        <th
                          scope="col"
                          // `pl-4` because this column follows a right-aligned one: without it
                          // the two headings touch and read as "AMOUNTRAISED BY".
                          className="py-2 pl-4 text-left text-xs font-semibold tracking-wide text-muted-foreground uppercase"
                        >
                          Raised by
                        </th>
                        <th scope="col" className="hidden py-2 sm:table-cell">
                          <span className="sr-only">Change or remove</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {job.charges.map((charge) => (
                        <tr key={charge.id} className="border-b border-border">
                          <td className="py-2.5">
                            <span className="block">{charge.description}</span>
                            <span className="block text-xs text-muted-foreground">
                              {chargeTypeName(charge.code, chargeTypes)}
                            </span>
                            {/*
                              Why it can't be changed here, and where it can (27 Nov) —
                              the server's words, so the page and the API agree. A sent
                              invoice's guidance is said once, above the table, rather
                              than on every one of its lines.
                            */}
                            {charge.changes.note !== null && (
                              <span className="mt-1 flex max-w-md items-start gap-1 text-xs text-muted-foreground">
                                <LockIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
                                {charge.onInvoice?.sent
                                  ? `Locked — on sent invoice ${charge.onInvoice.label}`
                                  : charge.changes.note}
                              </span>
                            )}
                            {/* On a phone, here — not in a column off to the side. */}
                            <ChargeRowActions
                              charge={charge}
                              className="-ml-2 mt-1 sm:hidden"
                              onChange={() => {
                                setChargeAction({ mode: 'change', chargeId: charge.id });
                              }}
                              onRemove={() => {
                                setChargeAction({ mode: 'remove', chargeId: charge.id });
                              }}
                            />
                          </td>
                          <td className="py-2.5 text-right tabular-nums">
                            {charge.quantity.toLocaleString('en-AU')}
                          </td>
                          <td className="py-2.5 text-right tabular-nums">
                            {formatMoney(charge.unitRate)}
                          </td>
                          <td className="py-2.5 text-right font-medium tabular-nums">
                            {formatMoney(charge.amount)}
                          </td>
                          <td className="py-2.5 pl-4">
                            <span className="flex flex-wrap items-center gap-1.5">
                              <Badge variant="outline">
                                {charge.source === 'driver'
                                  ? (charge.raisedBy ?? 'Driver')
                                  : charge.source === 'system'
                                    ? 'System'
                                    : 'Office'}
                              </Badge>
                              {charge.approvalState === 'pending' && (
                                <Badge variant="warning">Pending</Badge>
                              )}
                              {charge.approvalState === 'approved' && (
                                <Badge variant="success">Approved</Badge>
                              )}
                              {/*
                                A rejected charge used to carry no badge at all, so it sat
                                in the table looking exactly like a billable line.
                              */}
                              {charge.approvalState === 'rejected' && (
                                <Badge variant="destructive">Rejected</Badge>
                              )}
                              {charge.photoCount > 0 && (
                                <span className="flex items-center gap-1 text-xs text-muted-foreground">
                                  <ImageIcon aria-hidden className="size-3" />
                                  {charge.photoCount}
                                </span>
                              )}
                            </span>
                            {/*
                              Who turned this into money, and why.

                              The approvals queue is where the decision is made, and a
                              charge drops out of that queue the moment it is decided — so
                              this was the one screen where "who approved the $160?" could
                              be asked, and it had no answer.
                            */}
                            {charge.decidedBy !== null && (
                              <span className="mt-1 block text-xs text-muted-foreground">
                                {charge.approvalState === 'rejected' ? 'Rejected' : 'Approved'}
                                {` by ${charge.decidedBy}`}
                                {charge.decidedAt !== null && ` · ${formatDate(charge.decidedAt)}`}
                              </span>
                            )}
                            {charge.decisionNote !== null && (
                              <span className="mt-0.5 block text-xs italic text-muted-foreground">
                                “{charge.decisionNote}”
                              </span>
                            )}
                            {/*
                              Matt, 16 Nov: "an option to resend … additional charge job
                              notifications". Emailed once on approval; this sends it again.
                            */}
                            {seesPricing &&
                              charge.approvalState === 'approved' &&
                              EMAILED_CHARGES.has(charge.code) && (
                                <ResendChargeEmailButton jobId={job.id} chargeId={charge.id} />
                              )}
                          </td>
                          <td className="hidden py-2.5 pl-2 text-right align-top whitespace-nowrap sm:table-cell">
                            <ChargeRowActions
                              charge={charge}
                              onChange={() => {
                                setChargeAction({ mode: 'change', chargeId: charge.id });
                              }}
                              onRemove={() => {
                                setChargeAction({ mode: 'remove', chargeId: charge.id });
                              }}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr>
                        <td colSpan={3} className="py-2.5 text-right text-sm font-medium">
                          Total ex GST
                        </td>
                        <td className="py-2.5 text-right font-display font-semibold tabular-nums">
                          {formatMoney(valueExGst)}
                        </td>
                        <td colSpan={2} />
                      </tr>
                      {awaitingCents > 0 && (
                        <tr>
                          <td
                            colSpan={3}
                            className="pb-2.5 text-right text-xs text-muted-foreground"
                          >
                            Awaiting approval (not in the total)
                          </td>
                          <td className="pb-2.5 text-right text-xs text-muted-foreground tabular-nums">
                            {formatMoney(asMoney(awaitingCents))}
                          </td>
                          <td colSpan={2} />
                        </tr>
                      )}
                    </tfoot>
                  </table>
                </div>
              )}

              {job.charges.some((charge) => charge.approvalState === 'pending') && (
                <Alert variant="warning" title="Charges awaiting approval" className="mt-4">
                  Driver and system charges are approved by the office before they can be invoiced.
                  The photo evidence sits against each one.
                </Alert>
              )}
            </CardContent>
          </Card>
        </TabsPanel>

        {/* ── Photos ───────────────────────────────────────────────────── */}
        <TabsPanel value="photos">
          <Card>
            <CardHeader>
              <CardTitle>Site photos</CardTitle>
            </CardHeader>
            <CardContent>
              {job.photos.length === 0 ? (
                <EmptyState
                  icon={ImageIcon}
                  title="No photos yet"
                  description="Photos are captured by the driver on site and upload when signal returns."
                />
              ) : (
                <>
                  <p className="mb-4 text-sm text-muted-foreground">
                    Their protocol: front of site, the pile before, the pile after, the site closed
                    — and if it cannot be closed, the cars still on site. That last one is
                    commercial defence against being blamed for leaving a site open.
                  </p>
                  {/*
                    The same grid the approvals and futile queues decide on,
                    rather than a third copy of the tile. This tab used to render
                    its own placeholder — captioned, but with no photograph —
                    and that placeholder outlived the demo build it was written
                    for: the bytes have been in S3 for some time, and only the
                    missing `JobPhoto.url` kept them off the screen.
                  */}
                  <EvidenceGrid photos={job.photos} onStale={refetch} />
                </>
              )}
            </CardContent>
          </Card>
        </TabsPanel>

        {/* ── Documents ────────────────────────────────────────────────── */}
        <TabsPanel value="documents">
          <Card>
            <CardHeader>
              <CardTitle>Documents</CardTitle>
            </CardHeader>
            <CardContent>
              {job.documents.length === 0 ? (
                <EmptyState
                  icon={FileIcon}
                  title="No documents attached"
                  description="Purchase orders, call-ups, SWMS packs and weighbridge dockets appear here."
                />
              ) : (
                <ul className="divide-y divide-border">
                  {/*
                    The purchase order and call-up files arrive by email
                    (Matthew, 1 Dec) and open from here. The link is signed
                    for this page load, so it is followed now, not saved.
                  */}
                  {job.documents.map((document) => (
                    <li key={document.id} className="flex flex-wrap items-center gap-3 py-3">
                      <FileIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                      {/* `basis-48`: on a phone the badge and Open wrap under the name, not over it. */}
                      <div className="min-w-0 flex-1 basis-48">
                        <p className="truncate text-sm font-medium">{document.name}</p>
                        <p className="text-xs text-muted-foreground">
                          {[
                            formatDateTime(document.uploadedAt),
                            document.uploadedBy,
                            document.sizeKb === null ? '' : `${String(document.sizeKb)} KB`,
                          ]
                            .filter((part) => part !== '')
                            .join(' · ')}
                        </p>
                      </div>
                      <span className="ml-auto flex items-center gap-2">
                        <Badge variant="outline">{JOB_DOCUMENT_KIND_LABELS[document.kind]}</Badge>
                        {document.url !== null && (
                          <a
                            href={document.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={`Open ${document.name}`}
                            className={buttonVariants({ size: 'sm', variant: 'ghost' })}
                          >
                            <ExternalLinkIcon aria-hidden />
                            Open
                          </a>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </TabsPanel>

        {/* ── Comments ─────────────────────────────────────────────────── */}
        <TabsPanel value="comments">
          <JobCommentThreads job={job} />
        </TabsPanel>

        {/* ── Invoice ──────────────────────────────────────────────────── */}
        <TabsPanel value="invoice">
          <Card>
            <CardHeader>
              <CardTitle>Invoicing</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {/*
                Every invoice of the job, each with its own number, status and
                dates (Matthew, 1 Dec). It replaced one "Invoice number" row —
                the base invoice's — beside a state that summed up all of them,
                which read "#104234 · Waiting for approval" when #104234 was
                sent and a second invoice was the one waiting.
              */}
              <JobInvoiceList invoices={job.invoices ?? []} />
              <DetailList
                columns={2}
                items={[
                  { label: 'Purchase order', value: job.poNumber ?? 'Not supplied' },
                  // The job's charges, added up — not any one invoice's total.
                  { label: 'Job charges ex GST', value: formatMoney(valueExGst) },
                  { label: 'Job charges inc GST', value: formatMoney(valueIncGst) },
                ]}
              />

              <Alert variant="info" title="How this account is invoiced">
                The base invoice is raised on completion against the original PO. It waits under
                Invoices for someone in the office to approve and send it — or goes straight out,
                if invoice sending is set to automatic in Settings. Additional charges are invoiced
                separately once their own PO arrives, so cash for the job itself is never delayed
                by a second approval.
              </Alert>
            </CardContent>
          </Card>
        </TabsPanel>

        {/* ── Compliance (M4.8) ────────────────────────────────────────── */}
        <TabsPanel value="compliance">
          <ComplianceTab job={job} />
        </TabsPanel>
      </Tabs>

      {/* ── Unarrive ─────────────────────────────────────────────────────── */}
      <ConfirmDialog
        open={unarriveOpen}
        onCancel={() => {
          setUnarriveOpen(false);
        }}
        onConfirm={() => void doUnarrive()}
        title={`Unarrive job #${String(job.jobNumber)}?`}
        description="The arrival is cleared and the on-site clock stops. Nothing is charged. The job comes off its run and goes back to the allocator to place again."
        confirmLabel="Unarrive"
        pending={unarriveJob.isPending}
      />

      {siteContactOpen && (
        <SiteContactDialog
          job={job}
          onClose={() => {
            setSiteContactOpen(false);
          }}
        />
      )}

      {/* ── Reschedule ───────────────────────────────────────────────────── */}
      <Dialog
        open={rescheduleOpen}
        onClose={() => {
          setRescheduleOpen(false);
        }}
        title={`Reschedule job #${String(job.jobNumber)}`}
        description="The target date recalculates as the new ready date plus 5 business days. If the job is on a run, it comes off it and the allocator is alerted."
        footer={
          <>
            <Button
              variant="outline"
              onClick={() => {
                setRescheduleOpen(false);
              }}
              className="w-full sm:w-auto"
            >
              Cancel
            </Button>
            <Button
              onClick={() => void doReschedule()}
              disabled={!newReadyDate || rescheduleJob.isPending}
              className="w-full sm:w-auto"
            >
              Update ready date
            </Button>
          </>
        }
      >
        <div className="py-2">
          <Field id="reschedule-date" label="New ready date" required>
            {(aria) => (
              <DatePicker
                {...aria}
                value={newReadyDate}
                onChange={(event) => {
                  setNewReadyDate(event.target.value);
                }}
              />
            )}
          </Field>
          {job.driverId !== null && (
            <Alert variant="warning" title="Already allocated" className="mt-4">
              This job is on {job.driverName}’s run. Moving the date takes it off that day’s run
              sheet, so the driver needs to know.
            </Alert>
          )}
        </div>
      </Dialog>

      {/* ── Cancel ───────────────────────────────────────────────────────── */}
      <SetAreaDialog
        job={job}
        invoicePrefix={invoicePrefix}
        open={areaOpen}
        onClose={() => {
          setAreaOpen(false);
        }}
      />
      {weightOpen && (
        <SetWeightDialog
          job={job}
          invoicePrefix={invoicePrefix}
          open
          onClose={() => {
            setWeightOpen(false);
          }}
        />
      )}

      {canPlaceOnRun && (
        <AddToRunDialog
          // A fresh dialog each time it opens.
          key={runOpen ? 'open' : 'closed'}
          job={job}
          open={runOpen}
          onClose={() => {
            setRunOpen(false);
          }}
        />
      )}

      {seesPricing && job.status !== 'cancelled' && (
        <AddChargeDialog
          // A fresh dialog each time it opens — nothing typed last time survives.
          key={chargeOpen ? 'open' : 'closed'}
          job={job}
          open={chargeOpen}
          onClose={() => {
            setChargeOpen(false);
          }}
        />
      )}

      {(() => {
        // Read from the job each render: a save, or somebody else's, moves the figures.
        const target = chargeAction
          ? job.charges.find((charge) => charge.id === chargeAction.chargeId)
          : undefined;
        if (!seesPricing || !chargeAction || !target) return null;
        const close = () => {
          setChargeAction(null);
        };
        return chargeAction.mode === 'change' && target.changes.edit !== null ? (
          <ChangeChargeDialog
            key={`change-${target.id}`}
            job={job}
            charge={target}
            open
            onClose={close}
          />
        ) : chargeAction.mode === 'remove' ? (
          <RemoveChargeDialog
            key={`remove-${target.id}`}
            job={job}
            charge={target}
            open
            onClose={close}
          />
        ) : null;
      })()}

      {job.setPriceItem && (
        <SetQuantityDialog
          // A fresh dialog each time it opens — it starts on today's count.
          key={quantityOpen ? 'open' : 'closed'}
          job={job}
          open={quantityOpen}
          onClose={() => {
            setQuantityOpen(false);
          }}
        />
      )}

      <Dialog
        open={cancelOpen}
        onClose={() => {
          setCancelOpen(false);
        }}
        title={`Cancel job #${String(job.jobNumber)}?`}
        description="Cancellation is recorded with a structured reason so it becomes reportable."
        footer={
          <>
            <Button
              variant="outline"
              onClick={() => {
                setCancelOpen(false);
              }}
              className="w-full sm:w-auto"
            >
              Keep job
            </Button>
            <Button
              variant="destructive"
              onClick={() => void doCancel()}
              disabled={cancelJob.isPending}
              className="w-full sm:w-auto"
            >
              Cancel job
            </Button>
          </>
        }
      >
        <div className="space-y-4 py-2">
          <Field id="cancel-reason" label="Reason" required hint="Reason codes, never free text.">
            {(aria) => (
              <Select
                {...aria}
                value={cancelReason}
                onChange={(event) => {
                  setCancelReason(event.target.value as OfficeCancelReason);
                }}
              >
                {EXCEPTION_REASONS.map((reason) => (
                  <option key={reason} value={reason}>
                    {EXCEPTION_REASON_LABELS[reason]}
                  </option>
                ))}
              </Select>
            )}
          </Field>

          <Field id="cancel-note" label="Note">
            {(aria) => (
              <Textarea
                {...aria}
                rows={2}
                value={cancelNote}
                onChange={(event) => {
                  setCancelNote(event.target.value);
                }}
                placeholder="Anything the customer said, for the record."
              />
            )}
          </Field>
        </div>
      </Dialog>
    </div>
  );
}
