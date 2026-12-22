import type {
  AppliedRate,
  BilledWeightSource,
  LoadType,
  MapPin,
  RunSheetStop,
  BrandId,
  ChargeApprovalState,
  ChargeCode,
  ChargeSource,
  ExceptionReason,
  Job,
  JobCharge,
  JobComment,
  JobDocument,
  JobEvent,
  JobInvoice,
  JobListItem,
  JobStatus,
  InvoiceKind,
  InvoiceStatus,
  LocationSource,
  Money,
  PageMeta,
  ServiceLevel,
  WeightBasis,
  WeighingMethod,
  Zone,
} from '@plastago/shared';
import mongoose from 'mongoose';
import { UNKNOWN_ZONE_LABEL, toObjectId, zoneLabels } from '../settings/zone-lookup.js';
import { centsToMoney, fromDecimal128, moneyToCents, toDecimal128 } from '../../lib/money.js';
import { toJobPhotoViews } from './job-photo.view.js';
import { kgToBill, weightBillingOf, type WeightFacts } from './billed-weight.js';
import { chargeTotalsCents } from './charge-totals.js';
import { isChargedPerKg } from '../driver/weight-readings.js';
import { InvoiceLineModel, InvoiceModel } from '../invoices/invoice.model.js';
import { AccountModel } from '../accounts/account.model.js';
// Read for the run's DATE — the day a truck is booked — and nothing else.
import { RunModel } from '../dispatch/run.model.js';
import { freightItemRepository } from '../freight-items/freight-item.repository.js';
import {
  JobChargeModel,
  JobCommentModel,
  JobDocumentModel,
  JobEventModel,
  JobModel,
  JobPhotoModel,
  JobPreStartModel,
  JobRiskAssessmentModel,
} from './job.model.js';

/**
 * Repository layer — the ONLY file in this domain that touches Mongoose
 * (§6A.3 #5).
 *
 * ── Where the access boundary is enforced ─────────────────────────────────
 * Every read takes a `JobScope` and folds it into the FILTER, not into a
 * post-fetch `.filter()`. A row a caller may not see is never loaded, so it
 * cannot leak through a count, a total, a sort or a stack trace — and a filter
 * applied in a controller is one somebody can forget.
 */

export interface JobScope {
  /** Non-null narrows every read to one account. */
  accountId: string | null;
  /**
   * Non-null narrows further, to the jobs this person raised.
   *
   * ⚠️ A site supervisor's whole boundary. Until sites were removed they were
   * scoped by assigned sites (M1.5); with no site records the boundary is "the
   * jobs I booked". See `bookedByUserId` on the model.
   */
  bookedByUserId: string | null;
  /** Non-null narrows to one driver's own work — the driver app's only view. */
  driverId: string | null;
}

export interface ListJobsQuery {
  page: number;
  pageSize: number;
  sort?: string | undefined;
  q?: string | undefined;
  status?: JobStatus | undefined;
  account?: string | undefined;
  builder?: string | undefined;
  driver?: string | undefined;
  zoneId?: Zone | undefined;
  invoiceStatus?: Job['invoiceStatus'] | undefined;
  serviceLevel?: ServiceLevel | undefined;
  readyWindow?: string | undefined;
  risk?: string | undefined;
}

/** The projection M8.3's reminder sweep reads. See `dueForReadinessReminder`. */
export interface ReminderJob {
  id: string;
  jobNumber: number;
  accountId: string;
  accountName: string;
  siteName: string;
  readyDate: string;
  targetDate: string;
  /** The date of the run it is on — the day the truck is booked to come. */
  runDate: string;
  siteContactEmail: string | null;
  siteContactMobile: string | null;
  /** Who may see it in the portal besides the account's administrators. */
  bookedByUserId: string | null;
}

export interface CreateJobInput {
  jobNumber: number;
  accountId: string;
  accountName: string;
  brandId: BrandId;
  builderName: string;
  siteName: string;
  lotNumber: string | null;
  addressLine: string;
  suburb: string;
  postcode: string;
  zoneId: Zone;
  latitude: number;
  longitude: number;
  /** I3 — whether the pin is the site itself or the middle of the suburb. */
  locationSource: LocationSource;
  accessNotes: string;
  gateHours: string | null;
  inductionRequired: boolean;
  craneAvailable: boolean;
  siteContactName: string | null;
  siteContactMobile: string | null;
  siteContactEmail: string | null;
  poNumber: string | null;
  /** M2.12 — the confirmed order this job fulfils. See the note on the model. */
  purchaseOrderId: string | null;
  bookedByName: string | null;
  bookedByUserId: string | null;
  bookedBySource: 'portal' | 'office' | 'call-up';
  readyDate: string;
  targetDate: string;
  serviceLevel: ServiceLevel;
  /** A reference into the freight items (Matt, 2 Nov). */
  freightItemId: string;
  /** How many of it — see `itemQuantity` on the model (6 Nov). */
  itemQuantity: number;
  expectedAreaM2: number | null;
  /** Per-kg pricing (16 Nov). Null when the item is not, or nobody has said yet. */
  expectedWeightKg?: number | null;
  bagCount: number;
  notes: string;
  totalExGst: string;
  gst: string;
  totalIncGst: string;
  /**
   * M6.2 — the rates as applied, frozen so nothing can reprice this job.
   *
   * ⚠️ Nullable, matching the Mongoose model exactly (`job.model.ts` defaults
   * this to `null` and documents that as the correct state for "jobs created
   * before rate snapshots existed"). The historical-backfill migration is
   * the first caller that legitimately needs to pass `null` — every
   * interactive booking path always has a real applied rate.
   */
  appliedRate: AppliedRate | null;
  riskAssessmentRequired: boolean;
}

/** The site contact on a job — blanks stored as null, as a booking stores them. */
export interface JobSiteContact {
  siteContactName: string | null;
  siteContactMobile: string | null;
  siteContactEmail: string | null;
}

export interface AppendEventInput {
  jobId: string;
  label: string;
  actor: string;
  status?: JobStatus | null;
  detail?: string | null;
  latitude?: number | null;
  longitude?: number | null;
}

export interface CreateCommentInput {
  jobId: string;
  body: string;
  author: string;
  authorId: string | null;
  visibility: JobComment['visibility'];
  deliveredAt: Date | null;
  fromDriver: boolean;
  fromCustomer: boolean;
}

/* ── Raw document shapes ─────────────────────────────────────────────────── */

interface RawJob {
  _id: mongoose.Types.ObjectId;
  jobNumber: number;
  status: JobStatus;
  accountId: mongoose.Types.ObjectId;
  accountName: string;
  brandId: mongoose.Types.ObjectId;
  builderName: string;
  siteName: string;
  lotNumber: string | null;
  addressLine: string;
  suburb: string;
  postcode: string;
  zoneId: mongoose.Types.ObjectId;
  latitude: number;
  longitude: number;
  locationSource: LocationSource;
  accessNotes: string;
  gateHours: string | null;
  inductionRequired: boolean;
  craneAvailable: boolean;
  siteContactName: string | null;
  siteContactMobile: string | null;
  siteContactEmail: string | null;
  poNumber: string | null;
  bookedByName: string | null;
  bookedByUserId: mongoose.Types.ObjectId | null;
  bookedBySource: 'portal' | 'office' | 'call-up' | null;
  readyDate: string;
  targetDate: string;
  serviceLevel: ServiceLevel;
  driverId: mongoose.Types.ObjectId | null;
  driverName: string | null;
  runId?: mongoose.Types.ObjectId | null;
  expectedAreaM2: number | null;
  /** Absent on every job booked before 16 Nov. */
  expectedWeightKg?: number | null;
  recoveredWeightKg: number | null;
  recoveredWeightBasis: WeightBasis | null;
  /** Absent on every job weighed before 16 Nov. */
  weighingMethod?: WeighingMethod | null;
  /** The kg a per-kg job is billed on, and from where (27 Nov). Absent before then. */
  billedWeightKg?: number | null;
  billedWeightSource?: BilledWeightSource | null;
  weighbridgeAt?: Date | null;
  /** The driver's bagged / hand-load answer. Null until the weights are saved. */
  loadType?: LoadType | null;
  bagCount: number;
  collectedBagCount: number | null;
  freightItemId: mongoose.Types.ObjectId;
  /** Absent only on a job written before 6 Nov that boot has not reached yet — read as 1. */
  itemQuantity?: number;
  totalExGst: mongoose.Types.Decimal128;
  gst: mongoose.Types.Decimal128;
  totalIncGst: mongoose.Types.Decimal128;
  invoiceStatus: Job['invoiceStatus'];
  invoiceNumber: number | null;
  invoicedAt: Date | null;
  notes: string;
  exceptionReason: ExceptionReason | null;
  exceptionNote: string | null;
  arrivedAt: Date | null;
  onSiteMinutes: number | null;
  completedAt: Date | null;
  riskAssessmentRequired: boolean;
  createdAt: Date;
  appliedRate?: {
    weightChargeKind?: 'per-m2' | 'fixed' | 'hook-bin' | 'set-price' | 'per-kg';
  } | null;
}

/**
 * Sort fields a caller may name.
 *
 * An allow-list, not a pass-through: `sort` arrives from a querystring, and
 * handing an arbitrary string to Mongo lets a caller sort by any field in the
 * document — including ones a projection deliberately withholds.
 */
const SORTABLE: Record<string, string> = {
  jobNumber: 'jobNumber',
  accountName: 'accountName',
  siteName: 'siteName',
  suburb: 'suburb',
  status: 'status',
  readyDate: 'readyDate',
  targetDate: 'targetDate',
  driverName: 'driverName',
  expectedAreaM2: 'expectedAreaM2',
  totalExGst: 'totalExGst',
  createdAt: 'createdAt',
};

/** Statuses that are still in play — the office's working set. */
const OPEN_STATUSES: JobStatus[] = ['booked', 'assigned', 'in-transit', 'arrived'];

interface JobFilter {
  _id?: mongoose.Types.ObjectId;
  accountId?: mongoose.Types.ObjectId;
  bookedByUserId?: mongoose.Types.ObjectId;
  driverId?: mongoose.Types.ObjectId | null;
  status?: JobStatus | { $in: JobStatus[] };
  builderName?: string;
  zoneId?: mongoose.Types.ObjectId;
  invoiceStatus?: Job['invoiceStatus'];
  serviceLevel?: ServiceLevel;
  readyDate?: { $gte?: string; $lte?: string };
  targetDate?: { $lt: string };
  /**
   * The search box. See the note in `buildFilter`: a job number exactly, or a
   * text search — each OR part of the customer's PO.
   */
  $or?: Array<
    | { jobNumber: number }
    | { $text: { $search: string } }
    | { poNumber: { $regex: string; $options: 'i' } }
  >;
}

export const jobRepository = {
  /**
   * The jobs grid — the screen the office lives in.
   *
   * Deliberately renders from the job document alone: `JobListItem` is flat, so
   * a page of 20 rows is one query and one count, never a join per row.
   */
  async list(
    query: ListJobsQuery,
    scope: JobScope,
  ): Promise<{ data: JobListItem[]; meta: PageMeta }> {
    const filter = buildFilter(query, scope);

    const sortKey = query.sort?.replace(/^-/, '') ?? '';
    // Typed as the literal union rather than `number`, so the sort object below
    // needs no assertion to satisfy it.
    const direction: 1 | -1 = query.sort?.startsWith('-') ? -1 : 1;
    const sortField = SORTABLE[sortKey];

    /*
     * A text search orders by relevance unless the caller asked otherwise.
     * Otherwise: newest job first, because the office works from the top of the
     * list. Mongo's natural order is not an order anyone can predict.
     *
     * ⚠️ Keyed off whether `$text` is ACTUALLY in the filter, not off whether a
     * search term was supplied. A numeric term is matched against `jobNumber`
     * instead (see `buildFilter`), and asking Mongo for `textScore` with no
     * `$text` query is an error — so keying this off `query.q` would make every
     * search-by-job-number fail outright.
     */
    const relevance = filter.$or?.some((clause) => '$text' in clause) ?? false;

    const sort: Record<string, 1 | -1 | { $meta: 'textScore' }> = sortField
      ? { [sortField]: direction }
      : relevance
        ? { score: { $meta: 'textScore' } }
        : { jobNumber: -1 };

    const projection = relevance && !sortField ? { score: { $meta: 'textScore' } } : {};

    const [rows, total] = await Promise.all([
      JobModel.find(filter, projection)
        .sort(sort)
        .skip((query.page - 1) * query.pageSize)
        .limit(query.pageSize)
        .lean<RawJob[]>(),
      JobModel.countDocuments(filter),
    ]);

    /*
     * `hasPendingCharges` is on the grid contract and lives in another
     * collection. Resolved for the WHOLE PAGE in one query rather than one per
     * row — the classic N+1 that makes a 20-row grid issue 21 queries.
     */
    /*
     * The zone NAMES, for the whole page at once.
     *
     * ⚠️ The grid shows the zone's CURRENT name, unlike an invoice line, which
     * froze its own text when the job was priced. Renaming a zone should move
     * every row of this grid and no figure on any invoice — which is exactly
     * the split between this join and `appliedRate.zoneLabel`.
     */
    const [pending, zones, items, totals] = await Promise.all([
      jobIdsWithPendingCharges(rows.map((row) => row._id)),
      zoneLabels(),
      // The freight item names for the page, in one read (6 Nov).
      freightItemRepository.labelsByIds(rows.map((row) => String(row.freightItemId))),
      // What each job's charges come to — the job card's figure (1 Dec).
      chargeTotalsCents(rows),
    ]);

    return {
      data: rows.map((row) =>
        toListItem(row, pending.has(row._id.toHexString()), zones, items, totals),
      ),
      meta: {
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
      },
    };
  },

  /**
   * One job with everything hanging off it.
   *
   * Null when it does not exist OR is out of scope — the service turns both into
   * the same 404, because a 403 would confirm the job exists.
   */
  async findById(id: string, scope: JobScope): Promise<Job | null> {
    if (!mongoose.isValidObjectId(id)) return null;

    // Scoping applied to the QUERY: a customer asking for another account's job
    // gets no document back, rather than a document that is then filtered.
    const filter: JobFilter = { _id: new mongoose.Types.ObjectId(id) };
    applyScope(filter, scope);

    const row = await JobModel.findOne(filter).lean<RawJob>();
    if (!row) return null;

    /*
     * Seven collections, fetched in parallel. In sequence this one screen would
     * be seven round trips deep, and the detail page is opened constantly.
     */
    const [charges, events, photos, documents, comments, preStart, riskAssessment, freightItem] =
      await Promise.all([
        JobChargeModel.find({ jobId: row._id }).sort({ raisedAt: 1 }).lean<RawJobCharge[]>(),
        JobEventModel.find({ jobId: row._id }).sort({ at: 1 }).lean(),
        JobPhotoModel.find({ jobId: row._id }).sort({ takenAt: 1 }).lean(),
        JobDocumentModel.find({ jobId: row._id }).sort({ uploadedAt: 1 }).lean(),
        JobCommentModel.find({ jobId: row._id }).sort({ at: 1 }).lean(),
        preStartForJob(row),
        JobRiskAssessmentModel.findOne({ jobId: row._id }).lean(),
        freightItemRepository.findById(row.freightItemId.toHexString()),
      ]);

    /*
     * Which of those charges an invoice already carries — the answer to "is
     * there money on this job nobody has billed?". A charge approved after the
     * job's invoice was raised sat on the job unbilled, with nothing anywhere to
     * say so.
     */
    const invoicedChargeIds = await invoicedCharges(charges.map((charge) => charge._id));

    return {
      ...toListItem(
        row,
        charges.some((charge) => charge.approvalState === 'pending'),
        await zoneLabels(),
        // Today's name. What the invoice printed is frozen on its charge lines.
        new Map(
          freightItem
            ? [
                [
                  freightItem.id,
                  { name: freightItem.name, setPrice: freightItem.pricing === 'set-price' },
                ],
              ]
            : [],
        ),
      ),
      freightItemId: row.freightItemId.toHexString(),
      runId: row.runId ? row.runId.toHexString() : null,
      chargeRateCardId: await rateCardForCharges(id),
      // A job priced before rate snapshots existed was priced per m².
      areaPriced: (row.appliedRate?.weightChargeKind ?? 'per-m2') === 'per-m2',
      // Charged per kg (16 Nov) — cannot be invoiced without its kg.
      weightPriced: row.appliedRate?.weightChargeKind === 'per-kg',
      /*
       * What it is billed on, and where from (27 Nov). Editable here only while
       * it is on no invoice; the service widens that to "on an unsent one",
       * which needs the invoices.
       */
      weightBilling: weightBillingOf(
        weightFactsOf(row),
        row.invoiceStatus === 'not-invoiced',
      ),
      notes: row.notes,
      exceptionReason: row.exceptionReason,
      exceptionNote: row.exceptionNote,
      arrivedAt: row.arrivedAt ? row.arrivedAt.toISOString() : null,
      onSiteMinutes: row.onSiteMinutes,
      charges: charges.map((charge) => toJobCharge(charge, invoicedChargeIds)),
      events: events.map((event): JobEvent => ({
        id: event._id.toHexString(),
        at: event.at.toISOString(),
        label: event.label,
        actor: event.actor ?? '',
        status: event.status ?? null,
        detail: event.detail ?? null,
        latitude: event.latitude ?? null,
        longitude: event.longitude ?? null,
      })),
      photos: await toJobPhotoViews(photos),
      documents: documents.map((document): JobDocument => ({
        id: document._id.toHexString(),
        name: document.name,
        kind: document.kind,
        uploadedAt: document.uploadedAt.toISOString(),
        uploadedBy: document.uploadedBy ?? '',
        sizeKb: document.sizeKb,
        /*
         * Nothing to open: only the demo seed files these rows, without a
         * stored copy. The emailed files the job card opens (1 Dec) are added
         * by `jobService.get`, signed for the caller.
         */
        url: null,
      })),
      comments: comments.map(toComment),
      invoiceNumber: row.invoiceNumber,
      invoicedAt: row.invoicedAt ? row.invoicedAt.toISOString() : null,
      gst: fromDecimal128(row.gst),
      totalIncGst: fromDecimal128(row.totalIncGst),
      compliance: {
        // The rule as it was AT CREATION, read off the job — never re-derived
        // from the account, which would let a settings change rewrite history.
        riskAssessmentRequired: row.riskAssessmentRequired,
        preStart: preStart
          ? {
              completedAt: preStart.completedAt.toISOString(),
              driverName: preStart.driverName,
              vehicleRego: preStart.vehicleRego ?? '',
              odometerKm: preStart.odometerKm,
              failedItems: preStart.failedItems.map((item) => ({
                key: item.key,
                label: item.label,
                note: item.note ?? '',
              })),
              itemsChecked: preStart.itemsChecked,
            }
          : null,
        riskAssessment: riskAssessment
          ? {
              completedAt: riskAssessment.completedAt.toISOString(),
              driverName: riskAssessment.driverName,
              hazards: riskAssessment.hazards,
              controls: riskAssessment.controls,
              note: riskAssessment.note ?? '',
              safeToProceed: riskAssessment.safeToProceed,
              swmsVersion: riskAssessment.swmsVersion,
              builderPortalCode: riskAssessment.builderPortalCode ?? null,
              uploadState: riskAssessment.uploadState,
              // The PDF is filed as a job document; null while it is being made.
              document: null,
            }
          : null,
      },
    };
  },

  /**
   * Every invoice raised for one job, oldest first — the job card's Invoice
   * tab (Matthew, 1 Dec: *"All invoices should show in the job card … when a
   * customer calls about their job I can see all related invoices"*).
   *
   * ⚠️ Every status, drafts and awaiting-PO included. The portal's own list
   * hides what the customer has not been sent; the office is exactly who
   * needs to see an invoice still waiting on them.
   */
  async invoicesOf(jobId: string): Promise<JobInvoice[]> {
    if (!mongoose.isValidObjectId(jobId)) return [];

    const rows = await InvoiceModel.find(
      { jobId: new mongoose.Types.ObjectId(jobId) },
      {
        invoiceNumber: 1,
        brandId: 1,
        kind: 1,
        status: 1,
        totalIncGst: 1,
        issuedOn: 1,
        sentAt: 1,
        createdAt: 1,
      },
    )
      // Raised order; the number breaks a tie, as it is handed out in sequence.
      .sort({ createdAt: 1, invoiceNumber: 1 })
      .lean<
        Array<{
          _id: mongoose.Types.ObjectId;
          invoiceNumber: number;
          brandId: mongoose.Types.ObjectId;
          kind: InvoiceKind;
          status: InvoiceStatus;
          totalIncGst: mongoose.Types.Decimal128;
          issuedOn?: string | null;
          sentAt?: Date | null;
        }>
      >();

    return rows.map((row) => ({
      id: row._id.toHexString(),
      invoiceNumber: row.invoiceNumber,
      brandId: row.brandId.toHexString(),
      kind: row.kind,
      status: row.status,
      totalIncGst: fromDecimal128(row.totalIncGst),
      issuedOn: row.issuedOn ?? null,
      sentAt: row.sentAt ? row.sentAt.toISOString() : null,
    }));
  },

  /**
   * REFERENCE → `purchaseorders._id` — the confirmed order the job was booked
   * against, or null. Read on its own because the job contract does not carry
   * it; the job card needs it only to find that order's file (1 Dec).
   */
  async purchaseOrderIdOf(jobId: string): Promise<string | null> {
    if (!mongoose.isValidObjectId(jobId)) return null;

    const row = await JobModel.findById(jobId, { purchaseOrderId: 1 }).lean<{
      purchaseOrderId?: mongoose.Types.ObjectId | null;
    }>();
    return row?.purchaseOrderId ? row.purchaseOrderId.toHexString() : null;
  },

  /** The status and driver of one job, without loading its whole history. */
  /**
   * M8.3 — the jobs a readiness reminder is worth sending about: every open
   * job on a run dated `runDate`.
   *
   * ⚠️ Selected by the RUN's date, not the job's `targetDate`. The target is
   * the SLA deadline — ready date plus five business days — and nobody's truck
   * is booked for it: a job on tomorrow's run with a later deadline was never
   * asked, while a job with no truck at all was asked about "tomorrow's
   * pickup". A run is the only record of the day a truck is actually going.
   *
   * ── Why only `booked` and `assigned` ──────────────────────────────────────
   * Everything further along has already left the depot: a truck in transit
   * cannot be stood down by a supervisor tapping a link, and asking whether the
   * site is ready while the driver is at the gate is worse than silence.
   *
   * ⚠️ Reads only the fields a message needs. The reminder runs over every site
   * booked for tomorrow, and assembling a full job — charges, events, photos,
   * comments — for each of them would be a page of joins to produce one line of
   * text.
   */
  async dueForReadinessReminder(runDate: string): Promise<ReminderJob[]> {
    const runs = await RunModel.find({ date: runDate }, { _id: 1 }).lean<
      Array<{ _id: mongoose.Types.ObjectId }>
    >();

    if (runs.length === 0) return [];

    const rows = await JobModel.find(
      { runId: { $in: runs.map((run) => run._id) }, status: { $in: ['booked', 'assigned'] } },
      {
        jobNumber: 1,
        accountId: 1,
        accountName: 1,
        siteName: 1,
        readyDate: 1,
        targetDate: 1,
        siteContactEmail: 1,
        siteContactMobile: 1,
        bookedByUserId: 1,
      },
    )
      .sort({ siteName: 1 })
      .lean<
        Array<{
          _id: mongoose.Types.ObjectId;
          jobNumber: number;
          accountId: mongoose.Types.ObjectId;
          accountName: string;
          siteName: string;
          readyDate: string;
          targetDate: string;
          siteContactEmail: string | null;
          siteContactMobile: string | null;
          bookedByUserId?: mongoose.Types.ObjectId | null;
        }>
      >();

    return rows.map((row) => ({
      id: row._id.toHexString(),
      jobNumber: row.jobNumber,
      accountId: row.accountId.toHexString(),
      accountName: row.accountName,
      siteName: row.siteName,
      readyDate: row.readyDate,
      targetDate: row.targetDate,
      runDate,
      siteContactEmail: row.siteContactEmail,
      siteContactMobile: row.siteContactMobile,
      bookedByUserId: row.bookedByUserId ? row.bookedByUserId.toHexString() : null,
    }));
  },

  /**
   * The run a job is on — its date, and who is driving it. Null when the job
   * is not on a run.
   *
   * Read when a job's date moves or it is cancelled: whether the driver has to
   * be told, and whether the job can stay where it is, both depend on this.
   */
  /** How many stops are on a run — for "the run now has N stops". */
  async countStopsOnRun(runId: string): Promise<number> {
    if (!mongoose.isValidObjectId(runId)) return 0;
    return JobModel.countDocuments({ runId: new mongoose.Types.ObjectId(runId) });
  },

  async allocationOf(id: string): Promise<{
    runId: string;
    runNumber: number;
    runName: string;
    runDate: string;
    driverId: string | null;
    status: JobStatus;
  } | null> {
    if (!mongoose.isValidObjectId(id)) return null;

    const job = await JobModel.findById(id, { runId: 1, driverId: 1, status: 1 }).lean<{
      runId?: mongoose.Types.ObjectId | null;
      driverId?: mongoose.Types.ObjectId | null;
      status: JobStatus;
    }>();
    if (!job?.runId) return null;

    const run = await RunModel.findById(job.runId, { runNumber: 1, name: 1, date: 1 }).lean<{
      _id: mongoose.Types.ObjectId;
      runNumber: number;
      name: string;
      date: string;
    }>();
    if (!run) return null;

    return {
      runId: run._id.toHexString(),
      runNumber: run.runNumber,
      runName: run.name,
      runDate: run.date,
      driverId: job.driverId ? job.driverId.toHexString() : null,
      status: job.status,
    };
  },

  /**
   * Takes a job off its run, back into the allocator's "to plan" list.
   *
   * ── Why this is not the dispatch board's own "remove stop" ────────────────
   * The board refuses to change a run that has a driver ("unassign it first"),
   * so an allocator never edits a sheet under a driver's feet. This is the one
   * exception, and it is not a planning edit: the job's ready date has moved
   * past the run's day, so it CANNOT be collected on that run any more. Leaving
   * it there keeps it on the driver's sheet for a day the site is not ready —
   * the wasted trip the move was meant to prevent. The driver is texted.
   *
   * Every open status goes back to `booked`, in-transit and arrived included:
   * a job with no run and no driver cannot honestly be "in transit".
   *
   * The stops left behind are renumbered, so the sheet never reads 1, 2, 4.
   * Returns false when the job was no longer on that run.
   */
  async releaseFromRun(
    id: string,
    runId: string,
    /** Narrower than "any open status" for an unarrive, which only an arrived job can take. */
    fromStatuses: readonly JobStatus[] = ['booked', 'assigned', 'in-transit', 'arrived'],
  ): Promise<boolean> {
    if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(runId)) return false;

    const run = new mongoose.Types.ObjectId(runId);

    const released = await JobModel.updateOne(
      {
        _id: new mongoose.Types.ObjectId(id),
        runId: run,
        status: { $in: [...fromStatuses] },
      },
      {
        $set: {
          status: 'booked',
          runId: null,
          runSequence: null,
          driverId: null,
          driverName: null,
          /*
           * Found by us (21 Oct): a job released from its run is back to
           * "to place", so the on-site clock stops with it. Left set, a job
           * that had been marked arrived kept counting its time on site.
           */
          arrivedAt: null,
          onSiteMinutes: null,
        },
      },
    );

    if (released.modifiedCount === 0) return false;

    const remaining = await JobModel.find({ runId: run }, { _id: 1 })
      .sort({ runSequence: 1 })
      .lean<Array<{ _id: mongoose.Types.ObjectId }>>();

    if (remaining.length > 0) {
      await JobModel.bulkWrite(
        remaining.map((stop, index) => ({
          updateOne: {
            filter: { _id: stop._id, runId: run },
            update: { $set: { runSequence: index + 1 } },
          },
        })),
      );
    }

    return true;
  },

  async findSummary(
    id: string,
    scope: JobScope,
  ): Promise<{
    id: string;
    jobNumber: number;
    status: JobStatus;
    driverId: string | null;
    /** Ex-GST, and the base a percentage charge is a percentage OF. */
    totalExGst: Money;
    /** Who a message on the customer thread is addressed to — see `addComment`. */
    accountId: string;
    accountName: string;
    siteName: string;
    bookedByUserId: string | null;
  } | null> {
    if (!mongoose.isValidObjectId(id)) return null;

    const filter: JobFilter = { _id: new mongoose.Types.ObjectId(id) };
    applyScope(filter, scope);

    const row = await JobModel.findOne(filter, {
      jobNumber: 1,
      status: 1,
      driverId: 1,
      totalExGst: 1,
      accountId: 1,
      accountName: 1,
      siteName: 1,
      bookedByUserId: 1,
    }).lean<
      Pick<
        RawJob,
        | '_id'
        | 'jobNumber'
        | 'status'
        | 'driverId'
        | 'totalExGst'
        | 'accountId'
        | 'accountName'
        | 'siteName'
        | 'bookedByUserId'
      >
    >();

    if (!row) return null;

    return {
      id: row._id.toHexString(),
      jobNumber: row.jobNumber,
      status: row.status,
      driverId: row.driverId ? row.driverId.toHexString() : null,
      totalExGst: fromDecimal128(row.totalExGst),
      accountId: row.accountId.toHexString(),
      accountName: row.accountName,
      siteName: row.siteName,
      bookedByUserId: row.bookedByUserId ? row.bookedByUserId.toHexString() : null,
    };
  },

  /** One charge, freshly read, so a create can answer with what it wrote. */
  async findCharge(id: string): Promise<JobCharge | null> {
    if (!mongoose.isValidObjectId(id)) return null;

    const row = await JobChargeModel.findById(id).lean<RawJobCharge>();
    if (!row) return null;

    return toJobCharge(row, await invoicedCharges([row._id]));
  },

  async create(input: CreateJobInput): Promise<JobListItem> {
    const created = await JobModel.create({
      jobNumber: input.jobNumber,
      status: 'booked',
      accountId: new mongoose.Types.ObjectId(input.accountId),
      accountName: input.accountName,
      brandId: input.brandId,
      builderName: input.builderName,
      siteName: input.siteName,
      lotNumber: input.lotNumber,
      addressLine: input.addressLine,
      suburb: input.suburb,
      postcode: input.postcode,
      zoneId: new mongoose.Types.ObjectId(input.zoneId),
      latitude: input.latitude,
      longitude: input.longitude,
      locationSource: input.locationSource,
      accessNotes: input.accessNotes,
      gateHours: input.gateHours,
      inductionRequired: input.inductionRequired,
      craneAvailable: input.craneAvailable,
      siteContactName: input.siteContactName,
      siteContactMobile: input.siteContactMobile,
      siteContactEmail: input.siteContactEmail,
      poNumber: input.poNumber,
      purchaseOrderId: input.purchaseOrderId
        ? new mongoose.Types.ObjectId(input.purchaseOrderId)
        : null,
      bookedByName: input.bookedByName,
      bookedByUserId: input.bookedByUserId
        ? new mongoose.Types.ObjectId(input.bookedByUserId)
        : null,
      bookedBySource: input.bookedBySource,
      readyDate: input.readyDate,
      targetDate: input.targetDate,
      serviceLevel: input.serviceLevel,
      driverId: null,
      driverName: null,
      expectedAreaM2: input.expectedAreaM2,
      expectedWeightKg: input.expectedWeightKg ?? null,
      recoveredWeightKg: null,
      // Nothing has been collected yet, so there is no weight and therefore no
      // basis. Null rather than a default: "estimated" on a job that has not
      // happened is a claim about a measurement nobody has taken.
      recoveredWeightBasis: null,
      bagCount: input.bagCount,
      freightItemId: new mongoose.Types.ObjectId(input.freightItemId),
      itemQuantity: input.itemQuantity,
      totalExGst: toDecimal128(input.totalExGst),
      gst: toDecimal128(input.gst),
      totalIncGst: toDecimal128(input.totalIncGst),
      /*
       * Both rates converted to `Decimal128` here rather than stored as the
       * strings they arrive as (§6A.10 #1). A rate that round-trips through a
       * string is a rate that can be compared with `>` and get the wrong
       * answer, and these are the figures a credit note is derived from.
       */
      appliedRate: input.appliedRate ? storedRate(input.appliedRate) : null,
      invoiceStatus: 'not-invoiced',
      notes: input.notes,
      riskAssessmentRequired: input.riskAssessmentRequired,
    });

    const row = created.toObject() as unknown as RawJob;
    return toListItem(
      row,
      false,
      await zoneLabels(),
      await freightItemRepository.labelsByIds([input.freightItemId]),
    );
  },

  /** Removes a job and everything keyed to it. Compensation for a failed create. */
  async deleteCascade(jobId: string): Promise<void> {
    if (!mongoose.isValidObjectId(jobId)) return;
    const _id = new mongoose.Types.ObjectId(jobId);

    await Promise.all([
      JobModel.deleteOne({ _id }),
      JobChargeModel.deleteMany({ jobId: _id }),
      JobEventModel.deleteMany({ jobId: _id }),
      JobPhotoModel.deleteMany({ jobId: _id }),
      JobDocumentModel.deleteMany({ jobId: _id }),
      JobCommentModel.deleteMany({ jobId: _id }),
      JobPreStartModel.deleteMany({ jobId: _id }),
      JobRiskAssessmentModel.deleteMany({ jobId: _id }),
    ]);
  },

  /**
   * An account's jobs that could still take a purchase order.
   *
   * Not cancelled, no order linked yet, and not invoiced — an invoice already
   * raised carries its own PO state and is released by approval, not by this.
   */
  async listWithoutPurchaseOrder(
    accountId: string,
  ): Promise<
    Array<{ id: string; jobNumber: number; siteName: string; readyDate: string; status: string }>
  > {
    if (!mongoose.isValidObjectId(accountId)) return [];

    const rows = await JobModel.find(
      {
        accountId: new mongoose.Types.ObjectId(accountId),
        purchaseOrderId: null,
        status: { $ne: 'cancelled' },
        invoiceStatus: 'not-invoiced',
      },
      { jobNumber: 1, siteName: 1, readyDate: 1, status: 1 },
    )
      .sort({ readyDate: -1 })
      .limit(50)
      .lean<
        Array<{
          _id: mongoose.Types.ObjectId;
          jobNumber: number;
          siteName: string;
          readyDate: string;
          status: string;
        }>
      >();

    return rows.map((row) => ({
      id: row._id.toHexString(),
      jobNumber: row.jobNumber,
      siteName: row.siteName,
      readyDate: row.readyDate,
      status: row.status,
    }));
  },

  /**
   * Links a confirmed purchase order to a job booked before it arrived.
   *
   * Every precondition is in the FILTER, so two reviewers attaching different
   * orders to one job cannot both win — and the unique index on
   * `purchaseOrderId` stops one order landing on two jobs. Returns the job's
   * previous PO text for the history line, or null when nothing matched.
   */
  async attachPurchaseOrder(input: {
    jobId: string;
    accountId: string;
    purchaseOrderId: string;
    poNumber: string;
  }): Promise<{ previousPoNumber: string | null } | null> {
    if (!mongoose.isValidObjectId(input.jobId)) return null;

    const before = await JobModel.findOneAndUpdate(
      {
        _id: new mongoose.Types.ObjectId(input.jobId),
        accountId: new mongoose.Types.ObjectId(input.accountId),
        purchaseOrderId: null,
        status: { $ne: 'cancelled' },
        invoiceStatus: 'not-invoiced',
      },
      {
        $set: {
          purchaseOrderId: new mongoose.Types.ObjectId(input.purchaseOrderId),
          poNumber: input.poNumber,
        },
      },
      { returnDocument: 'before', projection: { poNumber: 1 } },
    ).lean<{ poNumber?: string | null }>();

    return before ? { previousPoNumber: before.poNumber ?? null } : null;
  },

  async appendEvent(input: AppendEventInput): Promise<void> {
    await JobEventModel.create({
      jobId: new mongoose.Types.ObjectId(input.jobId),
      at: new Date(),
      label: input.label,
      actor: input.actor,
      status: input.status ?? null,
      detail: input.detail ?? null,
      latitude: input.latitude ?? null,
      longitude: input.longitude ?? null,
    });
  },

  /**
   * M2.4 — cancel with a structured reason.
   *
   * The status is part of the FILTER, not just the update: two people cancelling
   * the same job at once, or a cancel racing a completion, must not both win.
   * Returns false when nothing matched, which the service reads as "the job
   * moved underneath you".
   */
  async cancel(
    id: string,
    reason: ExceptionReason,
    note: string | null,
    cancellableFrom: JobStatus[],
  ): Promise<boolean> {
    if (!mongoose.isValidObjectId(id)) return false;

    const result = await JobModel.updateOne(
      { _id: new mongoose.Types.ObjectId(id), status: { $in: cancellableFrom } },
      {
        $set: {
          status: 'cancelled',
          exceptionReason: reason,
          exceptionNote: note,
          /*
           * M2.12 — cancelling RELEASES the purchase order.
           *
           * The pickup did not happen and nothing was invoiced, so the
           * builder's order is still live and must be bookable again. Leaving
           * the reference in place would trip `purchase_order_unique` and
           * strand a real order behind a cancelled job.
           *
           * ⚠️ The audit trail survives regardless: `poNumber` is a frozen copy
           * on this job and is deliberately not cleared, so the cancelled job
           * still says which order it was against. Only the live link goes.
           */
          purchaseOrderId: null,
        },
      },
    );

    return result.matchedCount === 1;
  },

  /**
   * Moves the ready date, and returns THE DATES IT REPLACED.
   *
   * ⚠️ The before-values come back from the update itself rather than from a
   * read beforehand, because M1.6's worked example is exactly this operation —
   * *"who changed job 61402's ready date from 12 Aug to 19 Aug?"* — and a `from`
   * read in a separate query is a `from` that another writer can invalidate in
   * between. An audit entry recording a value that was never replaced is worse
   * than no entry: it is evidence that happens to be wrong.
   */
  async reschedule(
    id: string,
    readyDate: string,
    targetDate: string,
  ): Promise<{ readyDate: string; targetDate: string; accountName: string } | null> {
    if (!mongoose.isValidObjectId(id)) return null;

    const previous = await JobModel.findOneAndUpdate(
      { _id: new mongoose.Types.ObjectId(id) },
      { $set: { readyDate, targetDate } },
      {
        returnDocument: 'before',
        projection: { readyDate: 1, targetDate: 1, accountName: 1 },
      },
    ).lean<{ readyDate: string; targetDate: string; accountName: string }>();

    return previous;
  },

  /**
   * "Edit site contact" (8 Dec) — returns THE CONTACT IT REPLACED, from the
   * update itself, for the same reason as `reschedule`: the job's trail says
   * who it was before, and a separate read could name the wrong person.
   */
  async setSiteContact(id: string, contact: JobSiteContact): Promise<JobSiteContact | null> {
    if (!mongoose.isValidObjectId(id)) return null;

    return JobModel.findOneAndUpdate(
      { _id: new mongoose.Types.ObjectId(id) },
      { $set: contact },
      {
        returnDocument: 'before',
        projection: { _id: 0, siteContactName: 1, siteContactMobile: 1, siteContactEmail: 1 },
      },
    ).lean<JobSiteContact>();
  },

  /**
   * M4.8b — carry an account's changed risk-assessment rule onto its open jobs.
   *
   * ⚠️ `inStatuses` is the whole boundary, and the service owns it. A job that
   * is finished keeps the rule it was done under — an audit next year must see
   * the rule that applied on the day, not today's.
   *
   * Returns the jobs that actually CHANGED, so the caller can put an entry on
   * each one's trail. A job already carrying the new value is not touched and
   * not returned, which also makes a repeated call a no-op.
   */
  async setRiskAssessmentOnOpenJobs(
    accountId: string,
    required: boolean,
    inStatuses: readonly JobStatus[],
  ): Promise<Array<{ id: string; jobNumber: number }>> {
    if (!mongoose.isValidObjectId(accountId)) return [];

    const filter = {
      accountId: new mongoose.Types.ObjectId(accountId),
      status: { $in: [...inStatuses] },
      riskAssessmentRequired: { $ne: required },
    };

    const candidates = await JobModel.find(filter, { jobNumber: 1 }).lean<
      Array<{ _id: mongoose.Types.ObjectId; jobNumber: number }>
    >();
    if (candidates.length === 0) return [];

    const ids = candidates.map((row) => row._id);
    const result = await JobModel.updateMany(
      { ...filter, _id: { $in: ids } },
      { $set: { riskAssessmentRequired: required } },
    );

    /*
     * The filter is re-applied on the write, so a job that finished between
     * the read and the write is left alone. In that rare case, re-read which
     * ones now carry the new value rather than reporting a change that did not
     * happen.
     */
    const changed =
      result.modifiedCount === candidates.length
        ? candidates
        : await JobModel.find(
            { _id: { $in: ids }, riskAssessmentRequired: required },
            { jobNumber: 1 },
          ).lean<Array<{ _id: mongoose.Types.ObjectId; jobNumber: number }>>();

    return changed.map((row) => ({ id: row._id.toHexString(), jobNumber: row.jobNumber }));
  },

  /**
   * Matt, 7 Dec — carry a customer's changed induction rule onto its open jobs.
   *
   * The twin of `setRiskAssessmentOnOpenJobs` above, and bound by the same
   * rules: `inStatuses` is the whole boundary and the service owns it; a
   * finished job keeps the rule it was done under; only jobs that actually
   * change are written and returned, so a repeated call is a no-op.
   *
   * ⚠️ Matched on the value a job SHOWS, not on `$ne`. A job from before the
   * field existed has no `inductionRequired` at all and reads as "no badge".
   * `$ne: false` would match it, rewrite it to the false it already shows, and
   * put "Site induction no longer required" on the trail of a job that never
   * had one.
   */
  async setInductionOnOpenJobs(
    accountId: string,
    required: boolean,
    inStatuses: readonly JobStatus[],
  ): Promise<Array<{ id: string; jobNumber: number }>> {
    if (!mongoose.isValidObjectId(accountId)) return [];

    const filter = {
      accountId: new mongoose.Types.ObjectId(accountId),
      status: { $in: [...inStatuses] },
      // On: every job not already on. Off: only the jobs that are on.
      inductionRequired: required ? { $ne: true } : true,
    };

    const candidates = await JobModel.find(filter, { jobNumber: 1 }).lean<
      Array<{ _id: mongoose.Types.ObjectId; jobNumber: number }>
    >();
    if (candidates.length === 0) return [];

    const ids = candidates.map((row) => row._id);
    const result = await JobModel.updateMany(
      { ...filter, _id: { $in: ids } },
      { $set: { inductionRequired: required } },
    );

    /*
     * The filter is re-applied on the write, so a job that finished between
     * the read and the write is left alone — and then must not be reported.
     * Re-read which ones now carry the new value, as the risk-assessment
     * twin does.
     */
    const changed =
      result.modifiedCount === candidates.length
        ? candidates
        : await JobModel.find(
            { _id: { $in: ids }, inductionRequired: required },
            { jobNumber: 1 },
          ).lean<Array<{ _id: mongoose.Types.ObjectId; jobNumber: number }>>();

    return changed.map((row) => ({ id: row._id.toHexString(), jobNumber: row.jobNumber }));
  },

  async addComment(input: CreateCommentInput): Promise<JobComment> {
    const created = await JobCommentModel.create({
      jobId: new mongoose.Types.ObjectId(input.jobId),
      body: input.body,
      author: input.author,
      authorId: input.authorId ? new mongoose.Types.ObjectId(input.authorId) : null,
      at: new Date(),
      visibility: input.visibility,
      deliveredAt: input.deliveredAt,
      fromDriver: input.fromDriver,
      fromCustomer: input.fromCustomer,
    });

    return toComment(created.toObject());
  },

  /**
   * M3.2 — the stops on one run, as the driver's sheet needs them.
   *
   * Every field here exists because a driver standing at a gate needs it: the
   * lot number because street numbers do not exist yet in greenfield estates,
   * the contact to tap-to-call when the gate is shut, the expected m² so they
   * know what they are collecting before they open the truck.
   */
  async runSheetStops(runId: string): Promise<RunSheetStop[]> {
    if (!mongoose.isValidObjectId(runId)) return [];

    const [rows, zones] = await Promise.all([
      JobModel.find({ runId: new mongoose.Types.ObjectId(runId) })
        .sort({ runSequence: 1 })
        .lean<Array<RawJob & { runSequence: number | null }>>(),
      zoneLabels(),
    ]);
    // What each stop collects — "2 × Hook bin" on the printed sheet (6 Nov).
    const items = await freightItemRepository.labelsByIds(
      rows.map((row) => String(row.freightItemId)),
    );

    return rows.map((row, index) => ({
      id: row._id.toHexString(),
      // Falls back to the position in the sorted list, so a sheet is never
      // handed to a driver with a blank or duplicated stop number.
      sequence: row.runSequence ?? index + 1,
      jobNumber: row.jobNumber,
      status: row.status,
      accountName: row.accountName,
      builderName: row.builderName,
      siteName: row.siteName,
      lotNumber: row.lotNumber ?? null,
      addressLine: row.addressLine,
      suburb: row.suburb,
      zoneId: row.zoneId.toString(),
      zoneLabel: zones.get(row.zoneId.toString()) ?? UNKNOWN_ZONE_LABEL,
      poNumber: row.poNumber ?? null,
      contactName: row.siteContactName ?? null,
      contactMobile: row.siteContactMobile ?? null,
      expectedAreaM2: row.expectedAreaM2,
      freightItemName: items.get(String(row.freightItemId))?.name ?? 'Unknown freight item',
      itemQuantity: row.itemQuantity ?? 1,
      setPriceItem: items.get(String(row.freightItemId))?.setPrice ?? false,
      // The booked kg on a per-kg pickup — its load, as the driver reads it (1 Dec).
      expectedWeightKg: row.expectedWeightKg ?? null,
      chargedPerKg: isChargedPerKg(row),
      bagCount: row.bagCount,
      accessNotes: row.accessNotes,
      craneAvailable: row.craneAvailable,
      inductionRequired: row.inductionRequired,
      serviceLevel: row.serviceLevel,
      latitude: row.latitude,
      longitude: row.longitude,
    }));
  },

  /**
   * M3.3 — pins for one date. Visual clustering, NOT a routing result.
   *
   * Every open job for the day, allocated or not: the map's job is to show the
   * allocator that four unallocated stops are sitting in the same street as a
   * run that already exists.
   *
   * `runName` is left null here and filled in by the dispatch service. This
   * repository must not read the runs collection — jobs know their run's id,
   * which is a reference; reaching into another domain's storage to resolve it
   * is the coupling the layering exists to prevent.
   */
  async mapPins(date: string): Promise<MapPin[]> {
    const rows = await JobModel.find({
      readyDate: { $lte: date },
      status: { $in: OPEN_STATUSES },
    }).lean<Array<RawJob & { runId: mongoose.Types.ObjectId | null }>>();

    const zones = await zoneLabels();
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });

    return rows.map((row) => ({
      id: row._id.toHexString(),
      jobNumber: row.jobNumber,
      latitude: row.latitude,
      longitude: row.longitude,
      status: row.status,
      accountName: row.accountName,
      siteName: row.siteName,
      suburb: row.suburb,
      zoneId: row.zoneId.toString(),
      zoneLabel: zones.get(row.zoneId.toString()) ?? UNKNOWN_ZONE_LABEL,
      driverName: row.driverName ?? null,
      runId: row.runId ? row.runId.toHexString() : null,
      runName: null,
      serviceLevel: row.serviceLevel,
      atRisk: row.targetDate < today,
    }));
  },

  /** Distinct builder names actually recorded on jobs, for the filter dropdown. */
  async builderNames(): Promise<string[]> {
    const names = await JobModel.distinct('builderName', { builderName: { $nin: ['', '—'] } });
    return names.sort((a, b) => a.localeCompare(b));
  },

  /**
   * An extra the office has added to a job (M6.5).
   *
   * ⚠️ `source: 'office'`, and that is not cosmetic. Invoicing SPLITS on this
   * field: a `driver` charge goes onto the additional-charges invoice with no
   * PO number and into the awaiting-PO queue, because it is work the builder
   * did not order. An office charge is the office's own decision and follows
   * the same route — see `billableCharges` — so the value has to say which of
   * the two a reader is looking at.
   */
  async addOfficeCharge(input: {
    jobId: string;
    code: ChargeCode;
    description: string;
    quantity: number;
    unitRate: Money;
    amount: Money;
    approvalState: ChargeApprovalState;
    raisedBy: string;
    note: string | null;
    /** Added by hand on an unsent invoice of this kind (16 Nov). */
    addedOnInvoiceKind?: InvoiceKind | null;
    /** Who raised it — the office by default; `system` for one the platform worked out (16 Nov). */
    source?: 'office' | 'system';
  }): Promise<string> {
    const created = await JobChargeModel.create({
      jobId: new mongoose.Types.ObjectId(input.jobId),
      code: input.code,
      description: input.description,
      quantity: input.quantity,
      unitRate: toDecimal128(input.unitRate),
      amount: toDecimal128(input.amount),
      source: input.source ?? 'office',
      approvalState: input.approvalState,
      raisedBy: input.raisedBy,
      raisedAt: new Date(),
      // Nobody stood at a fence to photograph this one.
      photoCount: 0,
      note: input.note,
      addedOnInvoiceKind: input.addedOnInvoiceKind ?? null,
    });

    return created._id.toHexString();
  },

  /**
   * A billed charge's new quantity and price (16 Nov) — the change an office
   * makes to its line on an unsent invoice, made at the source so the job, the
   * reports and a rebuilt invoice all agree. Returns what it was, so a failed
   * rebuild can put it back; null when there is no such charge.
   */
  async repriceCharge(
    chargeId: string,
    figures: { quantity: number; unitRate: Money; amount: Money },
  ): Promise<{ quantity: number; unitRate: Money; amount: Money } | null> {
    if (!mongoose.isValidObjectId(chargeId)) return null;
    const before = await JobChargeModel.findOneAndUpdate(
      { _id: new mongoose.Types.ObjectId(chargeId) },
      {
        $set: {
          quantity: figures.quantity,
          unitRate: toDecimal128(figures.unitRate),
          amount: toDecimal128(figures.amount),
        },
      },
      { returnDocument: 'before', projection: { quantity: 1, unitRate: 1, amount: 1 } },
    ).lean<{
      quantity: number;
      unitRate: mongoose.Types.Decimal128;
      amount: mongoose.Types.Decimal128;
    }>();
    return before
      ? {
          quantity: before.quantity,
          unitRate: fromDecimal128(before.unitRate),
          amount: fromDecimal128(before.amount),
        }
      : null;
  },

  /**
   * Deletes a hand-added invoice charge (16 Nov). Refuses any other charge.
   * Returns what it removed, so a failed rebuild can put it back; null when
   * there was nothing such to remove.
   */
  async deleteAddedOnInvoice(
    chargeId: string,
  ): Promise<{ code: ChargeCode; raisedBy: string | null; note: string | null } | null> {
    if (!mongoose.isValidObjectId(chargeId)) return null;
    const removed = await JobChargeModel.findOneAndDelete(
      { _id: new mongoose.Types.ObjectId(chargeId), addedOnInvoiceKind: { $type: 'string' } },
      { projection: { code: 1, raisedBy: 1, note: 1 } },
    ).lean<{ code: ChargeCode; raisedBy?: string | null; note?: string | null }>();
    return removed
      ? { code: removed.code, raisedBy: removed.raisedBy ?? null, note: removed.note ?? null }
      : null;
  },

  /* ── Changing a charge on the job card (Matt, 27 Nov) ──────────────────── */

  /** One charge of THIS job, as a change needs it. Null when it is not on the job (any more). */
  async findChargeOnJob(jobId: string, chargeId: string): Promise<ChargeForChange | null> {
    if (!mongoose.isValidObjectId(jobId) || !mongoose.isValidObjectId(chargeId)) return null;
    const row = await JobChargeModel.findOne({
      _id: new mongoose.Types.ObjectId(chargeId),
      jobId: new mongoose.Types.ObjectId(jobId),
    }).lean<RawJobCharge & { addedOnInvoiceKind?: InvoiceKind | null }>();
    return row ? toChargeForChange(row) : null;
  },

  /**
   * The live charges of these codes on a job — what a re-price re-works when
   * one of them is a percentage of the job's price. Rejected ones and ones
   * added on an invoice (a share of THAT invoice) are left alone.
   */
  async chargesWithCodes(jobId: string, codes: readonly string[]): Promise<ChargeForChange[]> {
    if (!mongoose.isValidObjectId(jobId) || codes.length === 0) return [];
    const rows = await JobChargeModel.find({
      jobId: new mongoose.Types.ObjectId(jobId),
      code: { $in: [...codes] },
      approvalState: { $ne: 'rejected' },
      source: { $in: ['office', 'system'] },
      addedOnInvoiceKind: null,
    }).lean<Array<RawJobCharge & { addedOnInvoiceKind?: InvoiceKind | null }>>();
    return rows.map(toChargeForChange);
  },

  /**
   * The invoice each of these charges is on.
   *
   * A charge is billed once, so there is normally one. Where one somehow sits
   * on two, the invoice that has gone out wins — it is the one that fixes the
   * figure.
   */
  async invoicesForCharges(chargeIds: readonly string[]): Promise<Map<string, ChargeInvoice>> {
    const ids = chargeIds.filter((id) => mongoose.isValidObjectId(id));
    if (ids.length === 0) return new Map();

    const lines = await InvoiceLineModel.find(
      { sourceChargeId: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) } },
      { invoiceId: 1, sourceChargeId: 1 },
    ).lean<
      Array<{ invoiceId: mongoose.Types.ObjectId; sourceChargeId: mongoose.Types.ObjectId }>
    >();
    if (lines.length === 0) return new Map();

    const byId = await describeInvoices({
      _id: { $in: [...new Set(lines.map((line) => line.invoiceId.toHexString()))] },
    });

    const result = new Map<string, ChargeInvoice>();
    for (const line of lines) {
      const invoice = byId.get(line.invoiceId.toHexString());
      if (!invoice) continue;
      const key = line.sourceChargeId.toHexString();
      const held = result.get(key);
      // The one that has gone out wins.
      if (!held || (held.sentAt === null && invoice.sentAt !== null)) result.set(key, invoice);
    }
    return result;
  },

  /**
   * A job's invoices with lines typed in by hand — imported, or seeded for a
   * demo — whose lines name no charge. Whether such an invoice billed a given
   * charge cannot be told, so the job card does not change one under it.
   * Sent ones first: they are the ones that fix a figure.
   */
  async typedInvoicesForJob(jobId: string): Promise<ChargeInvoice[]> {
    if (!mongoose.isValidObjectId(jobId)) return [];
    const invoices = await describeInvoices({ jobId: new mongoose.Types.ObjectId(jobId) });
    return [...invoices.values()]
      .filter((invoice) => invoice.typedLineCount > 0)
      .sort((a, b) => Number(b.sentAt !== null) - Number(a.sentAt !== null));
  },

  /** An invoice's state now — to tell whether it went out while a charge on it was changing. */
  async invoiceState(
    invoiceId: string,
  ): Promise<{ status: InvoiceStatus; inXero: boolean } | null> {
    if (!mongoose.isValidObjectId(invoiceId)) return null;
    const row = await InvoiceModel.findById(invoiceId, { status: 1, xeroInvoiceId: 1 }).lean<{
      status: InvoiceStatus;
      xeroInvoiceId?: string | null;
    }>();
    return row
      ? {
          status: row.status,
          inXero: typeof row.xeroInvoiceId === 'string' && row.xeroInvoiceId !== '',
        }
      : null;
  },

  /**
   * New figures for a charge — only if it still reads as the person saw it.
   *
   * ⚠️ The figures and the approval state are part of the FILTER: two people
   * changing the same charge, or a change racing an approval, must not both
   * win. False when it moved (or went) in the meantime.
   */
  async repriceChargeIf(
    jobId: string,
    chargeId: string,
    seen: { quantity: number; amount: Money; approvalState: ChargeApprovalState },
    figures: { quantity: number; unitRate: Money; amount: Money },
  ): Promise<boolean> {
    if (!mongoose.isValidObjectId(jobId) || !mongoose.isValidObjectId(chargeId)) return false;
    const updated = await JobChargeModel.updateOne(
      {
        _id: new mongoose.Types.ObjectId(chargeId),
        jobId: new mongoose.Types.ObjectId(jobId),
        quantity: seen.quantity,
        amount: toDecimal128(seen.amount),
        approvalState: seen.approvalState,
      },
      {
        $set: {
          quantity: figures.quantity,
          unitRate: toDecimal128(figures.unitRate),
          amount: toDecimal128(figures.amount),
        },
      },
    );
    return updated.matchedCount === 1;
  },

  /**
   * Takes a charge off its job — only if it still reads as the person saw it.
   * Returns the whole stored row, so a failed invoice rebuild can put it back
   * exactly (same id, same approval record); null when it moved or was gone.
   */
  async deleteChargeIf(
    jobId: string,
    chargeId: string,
    seen: { quantity: number; amount: Money; approvalState: ChargeApprovalState },
  ): Promise<StoredCharge | null> {
    if (!mongoose.isValidObjectId(jobId) || !mongoose.isValidObjectId(chargeId)) return null;
    const removed = await JobChargeModel.findOneAndDelete({
      _id: new mongoose.Types.ObjectId(chargeId),
      jobId: new mongoose.Types.ObjectId(jobId),
      quantity: seen.quantity,
      amount: toDecimal128(seen.amount),
      approvalState: seen.approvalState,
    }).lean<StoredCharge>();
    return removed ?? null;
  },

  /** Every charge on a job, as a change reads it — for saying what may be changed. */
  async chargesOfJob(jobId: string): Promise<ChargeForChange[]> {
    if (!mongoose.isValidObjectId(jobId)) return [];
    const rows = await JobChargeModel.find({ jobId: new mongoose.Types.ObjectId(jobId) }).lean<
      Array<RawJobCharge & { addedOnInvoiceKind?: InvoiceKind | null }>
    >();
    return rows.map(toChargeForChange);
  },

  /** Puts back a charge `deleteChargeIf` removed, exactly as it was. */
  async restoreCharge(stored: StoredCharge): Promise<void> {
    await JobChargeModel.collection.insertOne(stored);
  },
};

/** One charge as a change on the job card reads it (27 Nov). */
export interface ChargeForChange {
  id: string;
  code: ChargeCode;
  description: string;
  quantity: number;
  unitRate: Money;
  amount: Money;
  source: ChargeSource;
  approvalState: ChargeApprovalState;
  addedOnInvoiceKind: InvoiceKind | null;
}

/** The invoice a charge is on, as a change needs to know it. */
export interface ChargeInvoice {
  invoiceId: string;
  invoiceNumber: number;
  brandId: string;
  status: InvoiceStatus;
  sentAt: Date | null;
  inXero: boolean;
  lineCount: number;
  /** Lines with no job charge behind them — see `ChargeInvoiceForRule`. */
  typedLineCount: number;
}

/**
 * The invoices matching a filter, as a charge change needs to know them: their
 * number, brand, whether they went out, and how many of their lines are
 * built from charges and how many typed in by hand.
 */
async function describeInvoices(
  filter: { _id: { $in: string[] } } | { jobId: mongoose.Types.ObjectId },
): Promise<Map<string, ChargeInvoice>> {
  const invoices = await InvoiceModel.find(filter, {
    invoiceNumber: 1,
    brandId: 1,
    status: 1,
    sentAt: 1,
    xeroInvoiceId: 1,
  }).lean<
    Array<{
      _id: mongoose.Types.ObjectId;
      invoiceNumber: number;
      brandId: mongoose.Types.ObjectId;
      status: InvoiceStatus;
      sentAt?: Date | null;
      xeroInvoiceId?: string | null;
    }>
  >();
  if (invoices.length === 0) return new Map();

  const counts = await InvoiceLineModel.aggregate<{
    _id: mongoose.Types.ObjectId;
    lines: number;
    typed: number;
  }>([
    { $match: { invoiceId: { $in: invoices.map((invoice) => invoice._id) } } },
    {
      $group: {
        _id: '$invoiceId',
        lines: { $sum: 1 },
        // Typed in by hand: no job charge behind the line.
        typed: { $sum: { $cond: [{ $ifNull: ['$sourceChargeId', false] }, 0, 1] } },
      },
    },
  ]);
  const lineCounts = new Map(counts.map((row) => [row._id.toHexString(), row]));

  return new Map(
    invoices.map((invoice): [string, ChargeInvoice] => [
      invoice._id.toHexString(),
      {
        invoiceId: invoice._id.toHexString(),
        invoiceNumber: invoice.invoiceNumber,
        brandId: invoice.brandId.toHexString(),
        status: invoice.status,
        sentAt: invoice.sentAt ?? null,
        inXero: typeof invoice.xeroInvoiceId === 'string' && invoice.xeroInvoiceId !== '',
        lineCount: lineCounts.get(invoice._id.toHexString())?.lines ?? 0,
        typedLineCount: lineCounts.get(invoice._id.toHexString())?.typed ?? 0,
      },
    ]),
  );
}

/** A charge's stored row, whole — only ever handed back to `restoreCharge`. */
export type StoredCharge = { _id: mongoose.Types.ObjectId } & Record<string, unknown>;

function toChargeForChange(
  row: RawJobCharge & { addedOnInvoiceKind?: InvoiceKind | null },
): ChargeForChange {
  return {
    id: row._id.toHexString(),
    code: row.code,
    description: row.description,
    quantity: row.quantity,
    // Its own rate, to the places it was stored with: a new quantity is priced on it.
    unitRate: rateFromDecimal128(row.unitRate),
    amount: fromDecimal128(row.amount),
    source: row.source,
    approvalState: row.approvalState,
    addedOnInvoiceKind: row.addedOnInvoiceKind ?? null,
  };
}

/**
 * A stored RATE as a string, keeping up to four places. `fromDecimal128` keeps
 * two, which is right for an amount and would re-price "0.1625 × 400" wrongly.
 */
function rateFromDecimal128(value: mongoose.Types.Decimal128): Money {
  const match = /^(-?\d+)(?:\.(\d{1,4})\d*)?$/.exec(value.toString());
  if (!match) return fromDecimal128(value);
  return `${match[1] ?? '0'}.${(match[2] ?? '').padEnd(2, '0')}`;
}

/* ── Mapping ─────────────────────────────────────────────────────────────── */

/** One `jobcharges` row as Mongo hands it back. */
interface RawJobCharge {
  _id: mongoose.Types.ObjectId;
  code: ChargeCode;
  description: string;
  quantity: number;
  unitRate: mongoose.Types.Decimal128;
  amount: mongoose.Types.Decimal128;
  source: ChargeSource;
  approvalState: ChargeApprovalState;
  raisedBy?: string | null;
  raisedAt: Date;
  photoCount: number;
  note?: string | null;
  decidedBy?: string | null;
  decidedAt?: Date | null;
  decisionNote?: string | null;
}

/**
 * A stored charge on the wire.
 *
 * Shared by the detail read and by the single-charge read a create answers
 * with, so the two cannot drift — a charge that came back from `POST` shaped
 * differently from the same charge on the next `GET` is a bug that only shows
 * up after a refresh.
 */
function toJobCharge(charge: RawJobCharge, invoicedIds: ReadonlySet<string>): JobCharge {
  return {
    id: charge._id.toHexString(),
    code: charge.code,
    description: charge.description,
    quantity: charge.quantity,
    unitRate: fromDecimal128(charge.unitRate),
    amount: fromDecimal128(charge.amount),
    source: charge.source,
    approvalState: charge.approvalState,
    raisedBy: charge.raisedBy ?? null,
    raisedAt: charge.raisedAt.toISOString(),
    photoCount: charge.photoCount,
    note: charge.note ?? null,
    decidedBy: charge.decidedBy ?? null,
    decidedAt: charge.decidedAt ? charge.decidedAt.toISOString() : null,
    decisionNote: charge.decisionNote ?? null,
    invoiced: invoicedIds.has(charge._id.toHexString()),
    // Filled in by the service, for the roles that may change charges (27 Nov).
    onInvoice: null,
    changes: { edit: null, remove: false, note: null },
  };
}

/** The ids, of those given, that some invoice line was raised from. One query. */
async function invoicedCharges(ids: readonly mongoose.Types.ObjectId[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();

  const lines = await InvoiceLineModel.find(
    { sourceChargeId: { $in: ids } },
    { sourceChargeId: 1 },
  ).lean<Array<{ sourceChargeId: mongoose.Types.ObjectId | null }>>();

  return new Set(
    lines.flatMap((line) => (line.sourceChargeId ? [line.sourceChargeId.toHexString()] : [])),
  );
}

/**
 * The driver's pre-start for the job's day, for the Compliance tab.
 *
 * Matt, 21 Oct: a pre-start is logged against the vehicle, one per driver, day
 * and vehicle — no longer keyed to the day's first job. So it is found by the
 * job's driver and day; when they checked two vehicles that day, the last one
 * checked before they arrived — or, for a job not yet started, the latest.
 */
async function preStartForJob(row: RawJob) {
  if (!row.driverId) return null;

  const at = row.arrivedAt ?? row.completedAt;
  let day: string | null = at
    ? at.toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' })
    : null;

  if (!day && row.runId) {
    const run = await RunModel.findById(row.runId).select({ date: 1 }).lean<{ date: string }>();
    day = run?.date ?? null;
  }
  if (!day) return null;

  const checks = await JobPreStartModel.find({ driverId: row.driverId, date: day })
    .sort({ completedAt: 1 })
    .lean();
  if (checks.length === 0) return null;

  if (!at) return checks.at(-1) ?? null;
  return checks.filter((check) => check.completedAt <= at).at(-1) ?? checks[0] ?? null;
}

function toListItem(
  row: RawJob,
  hasPendingCharges: boolean,
  zones: ReadonlyMap<string, string>,
  /** Freight items by id — today's names, like the zones above, and whether counted. */
  items: ReadonlyMap<string, { name: string; setPrice: boolean }>,
  /**
   * What each job's charge lines come to, ex GST in cents — see
   * `chargeTotalsCents`. Absent on the single-job read, which has no grid
   * column to fill.
   */
  totals?: ReadonlyMap<string, number>,
): JobListItem {
  const item = items.get(String(row.freightItemId));
  const chargedCents = totals?.get(row._id.toHexString());
  return {
    id: row._id.toHexString(),
    jobNumber: row.jobNumber,
    status: row.status,
    brandId: row.brandId.toHexString(),
    accountId: row.accountId.toHexString(),
    accountName: row.accountName,
    builderName: row.builderName,
    siteName: row.siteName,
    lotNumber: row.lotNumber ?? null,
    addressLine: row.addressLine,
    suburb: row.suburb,
    postcode: row.postcode,
    zoneId: row.zoneId.toString(),
    zoneLabel: zones.get(row.zoneId.toString()) ?? UNKNOWN_ZONE_LABEL,
    latitude: row.latitude,
    longitude: row.longitude,
    accessNotes: row.accessNotes,
    gateHours: row.gateHours ?? null,
    inductionRequired: row.inductionRequired,
    craneAvailable: row.craneAvailable,
    siteContactName: row.siteContactName ?? null,
    siteContactMobile: row.siteContactMobile ?? null,
    siteContactEmail: row.siteContactEmail ?? null,
    poNumber: row.poNumber ?? null,
    bookedByName: row.bookedByName ?? null,
    bookedByUserId: row.bookedByUserId ? row.bookedByUserId.toHexString() : null,
    bookedBySource: row.bookedBySource ?? null,
    readyDate: row.readyDate,
    targetDate: row.targetDate,
    serviceLevel: row.serviceLevel,
    driverId: row.driverId ? row.driverId.toHexString() : null,
    driverName: row.driverName ?? null,
    // Null, not zero. See the warning on the model.
    expectedAreaM2: row.expectedAreaM2,
    expectedWeightKg: row.expectedWeightKg ?? null,
    recoveredWeightKg: row.recoveredWeightKg,
    recoveredWeightBasis: row.recoveredWeightBasis,
    // An actual weight from before 16 Nov was the crane scale's.
    weighingMethod:
      row.weighingMethod ?? (row.recoveredWeightBasis === 'actual' ? 'crane-scale' : null),
    // The order's allowance and the driver's count, kept apart — the gap
    // between them is what gets charged separately (Matt, 08:28).
    bagCount: row.bagCount,
    collectedBagCount: row.collectedBagCount ?? null,
    freightItemName: item?.name ?? 'Unknown freight item',
    itemQuantity: row.itemQuantity ?? 1,
    setPriceItem: item?.setPrice ?? false,
    /*
     * The job's charges, added up, as its card shows them (1 Dec live QA) —
     * the booked quote missed every charge added or changed after booking.
     * A job with no charge lines at all keeps its booked price.
     */
    totalExGst:
      chargedCents === undefined ? fromDecimal128(row.totalExGst) : centsToMoney(chargedCents),
    invoiceStatus: row.invoiceStatus,
    hasPendingCharges,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

interface RawComment {
  _id: mongoose.Types.ObjectId;
  body: string;
  author: string;
  at: Date;
  visibility: JobComment['visibility'];
  deliveredAt?: Date | null | undefined;
  fromDriver: boolean;
  /** Absent on comments written before customers could reply. */
  fromCustomer?: boolean | undefined;
}

function toComment(row: RawComment): JobComment {
  return {
    id: row._id.toHexString(),
    body: row.body,
    author: row.author,
    at: row.at.toISOString(),
    visibility: row.visibility,
    deliveredAt: row.deliveredAt ? row.deliveredAt.toISOString() : null,
    fromDriver: row.fromDriver,
    fromCustomer: row.fromCustomer === true,
  };
}

/* ── Filtering ───────────────────────────────────────────────────────────── */

/**
 * Folds the caller's scope into a filter.
 *
 * ⚠️ Assigns to distinct keys and is applied LAST, so a facet cannot overwrite
 * it. `account` below is deliberately ignored when a scope pins the account —
 * a customer nominating another account's id must not widen their own view.
 */
function applyScope(filter: JobFilter, scope: JobScope): void {
  if (scope.accountId !== null) {
    filter.accountId = new mongoose.Types.ObjectId(scope.accountId);
  }
  if (scope.bookedByUserId !== null) {
    filter.bookedByUserId = new mongoose.Types.ObjectId(scope.bookedByUserId);
  }
  if (scope.driverId !== null) {
    filter.driverId = new mongoose.Types.ObjectId(scope.driverId);
  }
}

/** The most of a search term matched against a PO — longer than any real one. */
const SEARCH_TERM_MAX = 60;

/** A typed term as literal text in a pattern: "PO (2)" finds "PO (2)", not a group. */
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildFilter(query: ListJobsQuery, scope: JobScope): JobFilter {
  const filter: JobFilter = {};

  /*
   * ⚠️ A NUMBER is a job number, not a text search.
   *
   * The text index covers the site, the account, the builder, the suburb and
   * the customer's PO — but `jobNumber` is numeric, and MongoDB's text index
   * cannot index a number at all. So typing "61402" into the grid used to
   * return nothing, which is the single most common search the office runs:
   * the number is on every run sheet and every invoice, and it is what gets
   * quoted down the phone.
   *
   * Digits are therefore matched EXACTLY against the number, using its unique
   * index. A `#` prefix is stripped because people type the number the way it
   * is printed.
   *
   * ⚠️ And PART of the customer's PO, either way (Matt's Sortd ticket, Dec):
   * the text index only matches whole words, so "4500123" never found
   * "PO-4500123", and a number-only PO was never searched at all. The PO is
   * matched anywhere in it, case-insensitive, with the typed term escaped so
   * "(" or "." is a character and not a pattern. Mongo only takes `$text`
   * inside an `$or` when every other branch has an index, which is what
   * `job_po_number` in `job.model.ts` is for.
   */
  if (query.q) {
    const term = query.q.trim().replace(/^#/, '');
    // Nothing left after the "#" matches no PO — an empty pattern would match them all.
    const po =
      term === ''
        ? []
        : [
            {
              poNumber: {
                $regex: escapeRegex(term.slice(0, SEARCH_TERM_MAX)),
                $options: 'i' as const,
              },
            },
          ];

    if (/^\d+$/.test(term)) {
      filter.$or = [{ jobNumber: Number(term) }, ...po];
    } else {
      filter.$or = [{ $text: { $search: query.q } }, ...po];
    }
  }
  if (query.status) filter.status = query.status;
  if (query.builder) filter.builderName = query.builder;
  /*
   * ⚠️ Silently dropped when it is not an id at all, rather than 422'd.
   *
   * The grid's zone filter is in the URL, so a bookmark taken before zones
   * became records carries `?zoneId=sydney`. Refusing it would break the
   * bookmark with a validation error about a field the person never typed;
   * ignoring it shows the unfiltered grid, which is what they can see and act
   * on.
   */
  const zoneFilter = query.zoneId ? toObjectId(query.zoneId) : null;
  if (zoneFilter) filter.zoneId = zoneFilter;
  if (query.invoiceStatus) filter.invoiceStatus = query.invoiceStatus;
  if (query.serviceLevel) filter.serviceLevel = query.serviceLevel;

  if (query.account && mongoose.isValidObjectId(query.account)) {
    filter.accountId = new mongoose.Types.ObjectId(query.account);
  }

  /*
   * `unallocated` is a real answer, not a missing filter: it is the first column
   * of the dispatch board and the question the office asks every morning.
   */
  if (query.driver === 'unallocated') {
    filter.driverId = null;
  } else if (query.driver && mongoose.isValidObjectId(query.driver)) {
    filter.driverId = new mongoose.Types.ObjectId(query.driver);
  }

  if (query.readyWindow) {
    const window = resolveWindow(query.readyWindow);
    if (window) filter.readyDate = window;
  }

  /*
   * "At risk" is a job still open whose target date has passed — the SLA breach
   * the office is chasing (M2.4a). Expressed against stored fields so it stays a
   * query rather than a scan.
   */
  if (query.risk === 'at-risk') {
    filter.status = { $in: OPEN_STATUSES };
    filter.targetDate = { $lt: today() };
  }

  // LAST, so nothing above can widen it.
  applyScope(filter, scope);

  return filter;
}

/** Today in the business's own timezone, as `YYYY-MM-DD`. */
function today(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
}

function shiftDays(days: number): string {
  const now = new Date();
  now.setDate(now.getDate() + days);
  return now.toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
}

/**
 * Relative date windows, matching how the office phrases a filter — "the next
 * three days", "this month". A single token rather than a pair of dates,
 * because that is the question being asked.
 */
function resolveWindow(window: string): { $gte?: string; $lte?: string } | null {
  switch (window) {
    case 'overdue':
      return { $lte: shiftDays(-1) };
    case 'today':
      return { $gte: today(), $lte: today() };
    case 'next-3':
      return { $gte: today(), $lte: shiftDays(3) };
    case 'next-7':
      return { $gte: today(), $lte: shiftDays(7) };
    case 'last-7':
      return { $gte: shiftDays(-7), $lte: today() };
    case 'last-30':
      return { $gte: shiftDays(-30), $lte: today() };
    default:
      return null;
  }
}

/**
 * Which of these jobs have a charge awaiting approval (M2.7).
 *
 * One query for the whole page. `distinct` rather than a group: the answer is a
 * set membership test, and the charge rows themselves are not wanted here.
 */
async function jobIdsWithPendingCharges(ids: mongoose.Types.ObjectId[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();

  const jobIds = await JobChargeModel.distinct('jobId', {
    jobId: { $in: ids },
    approvalState: 'pending',
  });

  return new Set(jobIds.map((id) => id.toHexString()));
}

/**
 * Writes the priced lines of a job as its own charge rows.
 *
 * ── Why the quote is persisted as charges rather than recomputed later ────
 * Because the invoice has to reproduce what the customer was quoted, to the
 * cent (Risk 1). Rates are effective-dated (M6.2) — a job is priced by the date
 * it RAN — so re-running the quote at invoice time would silently re-price
 * history the first time somebody edits a rate card. Storing the lines at
 * booking makes the job the single source of truth, and the invoice a straight
 * copy of it.
 *
 * `system` source and `not-required` approval: these are what the price list
 * says, not something anybody raised or has to approve.
 */
/**
 * Which of these purchase orders already have a job against them (M2.12).
 *
 * ── Why the booking form needs this ───────────────────────────────────────
 * Wisdom's order says it in capitals: *"ONE PURCHASE ORDER NUMBER ONLY PER TAX
 * INVOICE."* The unique index on `purchaseOrderId` enforces it, but a database
 * error at the moment somebody submits a booking form is not an explanation —
 * so the picker greys the used ones out and says which job took them.
 *
 * One query for the whole page rather than one per row: the classic N+1 that
 * turns a fifty-order picker into fifty-one queries.
 */
export async function jobsForPurchaseOrders(
  purchaseOrderIds: readonly string[],
): Promise<Map<string, number>> {
  const ids = purchaseOrderIds
    .filter((id) => mongoose.isValidObjectId(id))
    .map((id) => new mongoose.Types.ObjectId(id));

  if (ids.length === 0) return new Map();

  /*
   * No status filter, deliberately. Cancelling NULLS the reference (see
   * `cancel`), so a released order simply does not appear here — one mechanism
   * rather than two that can disagree. A status clause here plus a live
   * reference on the row would grey an order out in the picker while the unique
   * index still refused it, which is the worst of both.
   */
  const rows = await JobModel.find(
    { purchaseOrderId: { $in: ids } },
    { purchaseOrderId: 1, jobNumber: 1 },
  ).lean<Array<{ purchaseOrderId: mongoose.Types.ObjectId; jobNumber: number }>>();

  return new Map(rows.map((row) => [row.purchaseOrderId.toHexString(), row.jobNumber]));
}

/** What re-pricing a job reads: the inputs that decide its price, and the price. */
export interface JobPricingInputs {
  id: string;
  jobNumber: number;
  zoneId: string;
  expectedAreaM2: number | null;
  /**
   * The kg a per-kg price is worked on (16 Nov): the BILLED kg once the job is
   * finished and weighed (27 Nov), else the kg it was booked at.
   */
  expectedWeightKg: number | null;
  bagCount: number;
  freightItemId: string;
  itemQuantity: number;
  readyDate: string;
  totalExGst: string;
}

const PRICING_PROJECTION = {
  jobNumber: 1,
  zoneId: 1,
  expectedAreaM2: 1,
  expectedWeightKg: 1,
  billedWeightKg: 1,
  bagCount: 1,
  freightItemId: 1,
  itemQuantity: 1,
  readyDate: 1,
  totalExGst: 1,
} as const;

function toPricingInputs(row: {
  _id: mongoose.Types.ObjectId;
  jobNumber: number;
  zoneId: mongoose.Types.ObjectId;
  expectedAreaM2: number | null;
  expectedWeightKg?: number | null;
  billedWeightKg?: number | null;
  bagCount: number;
  freightItemId: mongoose.Types.ObjectId;
  itemQuantity?: number;
  readyDate: string;
  totalExGst: mongoose.Types.Decimal128;
}): JobPricingInputs {
  return {
    id: row._id.toHexString(),
    jobNumber: row.jobNumber,
    zoneId: row.zoneId.toHexString(),
    expectedAreaM2: row.expectedAreaM2,
    // Billed once settled (27 Nov) — see `kgToBill`.
    expectedWeightKg: kgToBill({
      billedWeightKg: row.billedWeightKg ?? null,
      expectedWeightKg: row.expectedWeightKg ?? null,
    }),
    bagCount: row.bagCount,
    freightItemId: row.freightItemId.toHexString(),
    // A job from before 6 Nov that boot has not reached yet held one of it.
    itemQuantity: row.itemQuantity ?? 1,
    readyDate: row.readyDate,
    totalExGst: fromDecimal128(row.totalExGst),
  };
}

/**
 * The card a job's additional charges are priced on (Matt, 16 Nov: "Additional
 * Charges need to be on the rate card so they can be different for different
 * customers") — the card that priced the job, else its account's card. Null
 * only for a job that does not exist; a card id that no longer names a card
 * simply finds no prices of its own, and the standard price applies.
 */
export async function rateCardForCharges(jobId: string): Promise<string | null> {
  if (!mongoose.isValidObjectId(jobId)) return null;
  const row = await JobModel.findById(jobId, { accountId: 1, appliedRate: 1 }).lean<{
    accountId: mongoose.Types.ObjectId;
    appliedRate?: { rateCardId?: mongoose.Types.ObjectId | string | null } | null;
  }>();
  if (!row) return null;
  if (row.appliedRate?.rateCardId) return String(row.appliedRate.rateCardId);
  const account = await AccountModel.findById(row.accountId, { rateCardId: 1 }).lean<{
    rateCardId?: mongoose.Types.ObjectId | null;
  }>();
  return account?.rateCardId ? String(account.rateCardId) : null;
}

export async function pricingInputsFor(jobId: string): Promise<JobPricingInputs | null> {
  if (!mongoose.isValidObjectId(jobId)) return null;
  const row = await JobModel.findById(jobId, PRICING_PROJECTION).lean<
    Parameters<typeof toPricingInputs>[0]
  >();
  return row ? toPricingInputs(row) : null;
}

/**
 * An account's jobs that are still open and on no invoice — the ones whose
 * price may still move when the office changes the customer's rate card.
 */
const repriceableFilter = (accountId: string, openStatuses: readonly JobStatus[]) => ({
  accountId: new mongoose.Types.ObjectId(accountId),
  status: { $in: [...openStatuses] },
  invoiceStatus: 'not-invoiced' as const,
});

export async function countRepriceableJobs(
  accountId: string,
  openStatuses: readonly JobStatus[],
): Promise<number> {
  if (!mongoose.isValidObjectId(accountId)) return 0;
  return JobModel.countDocuments(repriceableFilter(accountId, openStatuses));
}

export async function repriceableJobs(
  accountId: string,
  openStatuses: readonly JobStatus[],
): Promise<JobPricingInputs[]> {
  if (!mongoose.isValidObjectId(accountId)) return [];
  const rows = await JobModel.find(repriceableFilter(accountId, openStatuses), PRICING_PROJECTION)
    .sort({ jobNumber: 1 })
    .lean<Array<Parameters<typeof toPricingInputs>[0]>>();
  return rows.map(toPricingInputs);
}

/** The applied-rate snapshot as it is stored — money as `Decimal128`. */
function storedRate(rate: AppliedRate) {
  return {
    // A reference since 5 Nov — the card's Mongo id, not its old slug.
    rateCardId: new mongoose.Types.ObjectId(rate.rateCardId),
    rateCardLabel: rate.rateCardLabel,
    zoneId: new mongoose.Types.ObjectId(rate.zoneId),
    zoneLabel: rate.zoneLabel,
    scheduleFrom: rate.scheduleFrom,
    serviceCharge: toDecimal128(rate.serviceCharge),
    ratePerM2: toDecimal128(rate.ratePerM2),
    weightChargeKind: rate.weightChargeKind,
    weightCharge: rate.weightCharge === null ? null : toDecimal128(rate.weightCharge),
  };
}

/**
 * The charge codes a quote writes — and so the ones a re-quote replaces.
 *
 * Office extras, driver charges and Extra Load Time are never in this list, so
 * re-pricing a job cannot touch anything somebody raised by hand.
 */
const QUOTED_CHARGE_CODES: readonly ChargeCode[] = [
  'service-fee',
  'area-charge',
  'weight-charge',
  'hook-bin',
  'freight-item',
  'recycling-bags',
];

/**
 * Re-price a job that has not been invoiced: new totals, a new rate snapshot
 * and new quoted charge lines, replacing the old ones.
 *
 * ⚠️ Refuses (returns false) once anything on the job is on an invoice. A
 * figure a customer has been sent never moves — that is what `appliedRate`
 * exists to guarantee, and this is the only write that changes it.
 */
export async function replaceQuote(
  jobId: string,
  quote: {
    totals: { subtotalExGst: string; gst: string; totalIncGst: string };
    appliedRate: AppliedRate;
    lines: ReadonlyArray<{
      code: ChargeCode;
      description: string;
      quantity: number;
      unitRate: string;
      amount: string;
    }>;
  },
): Promise<boolean> {
  if (!mongoose.isValidObjectId(jobId)) return false;
  const _id = new mongoose.Types.ObjectId(jobId);

  const updated = await JobModel.updateOne(
    { _id, invoiceStatus: 'not-invoiced' },
    {
      $set: {
        totalExGst: toDecimal128(quote.totals.subtotalExGst),
        gst: toDecimal128(quote.totals.gst),
        totalIncGst: toDecimal128(quote.totals.totalIncGst),
        appliedRate: storedRate(quote.appliedRate),
      },
    },
  );
  if (updated.matchedCount === 0) return false;

  await JobChargeModel.deleteMany({
    jobId: _id,
    source: 'system',
    code: { $in: QUOTED_CHARGE_CODES },
  });
  await writeQuotedCharges(jobId, quote.lines);
  return true;
}

/**
 * Take the quoted SERVICE FEE off a job that has not been invoiced (6 Nov) —
 * the one-off fix for set-price jobs booked while a hook bin still carried it.
 *
 * Deliberately NOT a re-price. It keeps every other quoted line exactly as
 * booked, so it cannot move a bin's price, and it needs no rate card — a job
 * whose card has since stopped offering the bin still loses the fee. The new
 * GST is worked out once on the new subtotal, the same way a quote does.
 *
 * Null when there is nothing to do: no such job, no fee line, no line for the
 * item itself, or the job reached an invoice (checked in the same write — a
 * sent figure never moves).
 */
export async function dropQuotedServiceFee(
  jobId: string,
): Promise<{ jobNumber: number; previous: string; next: string } | null> {
  if (!mongoose.isValidObjectId(jobId)) return null;
  const _id = new mongoose.Types.ObjectId(jobId);

  /*
   * ⚠️ Only where the item's OWN line is there. A job whose quote somehow
   * holds the fee and nothing else would be left at $0.00 — collected and
   * never billed (found in QA on seeded data). Left for the office instead.
   */
  const itemLines = await JobChargeModel.countDocuments({
    jobId: _id,
    source: 'system',
    code: { $in: ['freight-item', 'hook-bin'] },
  });
  if (itemLines === 0) return null;

  const [job, fees] = await Promise.all([
    JobModel.findOne(
      { _id, invoiceStatus: 'not-invoiced' },
      { jobNumber: 1, totalExGst: 1, appliedRate: 1 },
    ).lean<{
      jobNumber: number;
      totalExGst: mongoose.Types.Decimal128;
      appliedRate?: unknown;
    }>(),
    JobChargeModel.find({ jobId: _id, source: 'system', code: 'service-fee' }, { amount: 1 }).lean<
      Array<{ _id: mongoose.Types.ObjectId; amount: mongoose.Types.Decimal128 }>
    >(),
  ]);
  if (!job || fees.length === 0) return null;

  const previousCents = moneyToCents(fromDecimal128(job.totalExGst));
  const feeCents = fees.reduce((sum, fee) => sum + moneyToCents(fromDecimal128(fee.amount)), 0);
  const nextCents = Math.max(0, previousCents - feeCents);
  const gstCents = Math.round(nextCents / 10);

  const updated = await JobModel.updateOne(
    { _id, invoiceStatus: 'not-invoiced' },
    {
      $set: {
        totalExGst: toDecimal128(centsToMoney(nextCents)),
        gst: toDecimal128(centsToMoney(gstCents)),
        totalIncGst: toDecimal128(centsToMoney(nextCents + gstCents)),
        // The snapshot says what was APPLIED — no service fee any more.
        ...(job.appliedRate ? { 'appliedRate.serviceCharge': toDecimal128('0.00') } : {}),
      },
    },
  );
  if (updated.matchedCount === 0) return null;

  await JobChargeModel.deleteMany({ _id: { $in: fees.map((fee) => fee._id) } });
  return {
    jobNumber: job.jobNumber,
    previous: centsToMoney(previousCents),
    next: centsToMoney(nextCents),
  };
}

/**
 * What setting a job's m² or its quantity needs to know first. Null for no
 * such job.
 */
export async function areaStateOf(jobId: string): Promise<{
  status: JobStatus;
  invoiceStatus: Job['invoiceStatus'];
  expectedAreaM2: number | null;
  expectedWeightKg: number | null;
  freightItemId: string;
  itemQuantity: number;
  rateCardId: string | null;
} | null> {
  if (!mongoose.isValidObjectId(jobId)) return null;
  const row = await JobModel.findById(jobId, {
    status: 1,
    invoiceStatus: 1,
    expectedAreaM2: 1,
    expectedWeightKg: 1,
    freightItemId: 1,
    itemQuantity: 1,
    'appliedRate.rateCardId': 1,
  }).lean<{
    status: JobStatus;
    invoiceStatus: Job['invoiceStatus'];
    expectedAreaM2: number | null;
    expectedWeightKg?: number | null;
    freightItemId: mongoose.Types.ObjectId;
    itemQuantity?: number;
    appliedRate?: { rateCardId?: mongoose.Types.ObjectId | string } | null;
  }>();
  if (!row) return null;
  return {
    status: row.status,
    invoiceStatus: row.invoiceStatus,
    expectedAreaM2: row.expectedAreaM2,
    expectedWeightKg: row.expectedWeightKg ?? null,
    freightItemId: row.freightItemId.toHexString(),
    itemQuantity: row.itemQuantity ?? 1,
    rateCardId: row.appliedRate?.rateCardId ? String(row.appliedRate.rateCardId) : null,
  };
}

/**
 * Set how many of the freight item a job carries (6 Nov) — "Change quantity".
 *
 * The same guard as `setExpectedArea` below: never once the job is on an
 * invoice, never on a cancelled job. False when that lost a race.
 */
export async function setItemQuantity(jobId: string, itemQuantity: number): Promise<boolean> {
  if (!mongoose.isValidObjectId(jobId)) return false;
  const updated = await JobModel.updateOne(
    {
      _id: new mongoose.Types.ObjectId(jobId),
      invoiceStatus: 'not-invoiced',
      status: { $ne: 'cancelled' },
    },
    { $set: { itemQuantity } },
  );
  return updated.matchedCount === 1;
}

/**
 * Set a job's m² — the office filling in what its purchase order left out.
 *
 * Conditional on the job being on no invoice, the same guard as `replaceQuote`:
 * a figure the customer has been sent never moves. False when that lost a race.
 */
export async function setExpectedArea(jobId: string, expectedAreaM2: number): Promise<boolean> {
  if (!mongoose.isValidObjectId(jobId)) return false;
  const updated = await JobModel.updateOne(
    {
      _id: new mongoose.Types.ObjectId(jobId),
      invoiceStatus: 'not-invoiced',
      status: { $ne: 'cancelled' },
    },
    { $set: { expectedAreaM2 } },
  );
  return updated.matchedCount === 1;
}

/** The facts the billed-weight rule reads, off a stored job (27 Nov). */
function weightFactsOf(row: {
  status: JobStatus;
  runId?: mongoose.Types.ObjectId | null;
  expectedWeightKg?: number | null;
  billedWeightKg?: number | null;
  billedWeightSource?: BilledWeightSource | null;
  loadType?: LoadType | null;
  recoveredWeightKg: number | null;
  recoveredWeightBasis: WeightBasis | null;
  weighingMethod?: WeighingMethod | null;
  weighbridgeAt?: Date | null;
  appliedRate?: { weightChargeKind?: string | null } | null;
}): WeightFacts {
  return {
    status: row.status,
    weightPriced: row.appliedRate?.weightChargeKind === 'per-kg',
    onRun: Boolean(row.runId),
    expectedWeightKg: row.expectedWeightKg ?? null,
    billedWeightKg: row.billedWeightKg ?? null,
    billedWeightSource: row.billedWeightSource ?? null,
    loadType: row.loadType ?? null,
    recoveredWeightKg: row.recoveredWeightKg,
    recoveredWeightBasis: row.recoveredWeightBasis,
    weighingMethod: row.weighingMethod ?? null,
    weighbridgeAt: row.weighbridgeAt ?? null,
  };
}

/** A job's billed-weight facts, unscoped — for the services that settle them. */
export async function weightFactsFor(
  jobId: string,
): Promise<(WeightFacts & { jobNumber: number; invoiceStatus: Job['invoiceStatus'] }) | null> {
  if (!mongoose.isValidObjectId(jobId)) return null;
  const row = await JobModel.findById(jobId, {
    jobNumber: 1,
    status: 1,
    invoiceStatus: 1,
    runId: 1,
    expectedWeightKg: 1,
    billedWeightKg: 1,
    billedWeightSource: 1,
    loadType: 1,
    recoveredWeightKg: 1,
    recoveredWeightBasis: 1,
    weighingMethod: 1,
    weighbridgeAt: 1,
    'appliedRate.weightChargeKind': 1,
  }).lean<Parameters<typeof weightFactsOf>[0] & {
    jobNumber: number;
    invoiceStatus: Job['invoiceStatus'];
  }>();
  if (!row) return null;
  return { ...weightFactsOf(row), jobNumber: row.jobNumber, invoiceStatus: row.invoiceStatus };
}

/**
 * Write the kg a per-kg job is billed on, and where it came from (27 Nov).
 *
 * ⚠️ `unlessOffice` is part of the FILTER: an automatic figure — a crane
 * reading, a weighbridge docket — must lose to a Set kg the office typed a
 * moment before, not overwrite it. False when nothing was written.
 */
export async function setBilledWeight(
  jobId: string,
  billed: { kg: number | null; source: BilledWeightSource | null },
  options: { unlessOffice: boolean },
): Promise<boolean> {
  if (!mongoose.isValidObjectId(jobId)) return false;
  const updated = await JobModel.updateOne(
    {
      _id: new mongoose.Types.ObjectId(jobId),
      status: { $ne: 'cancelled' },
      ...(options.unlessOffice ? { billedWeightSource: { $ne: 'office' } } : {}),
    },
    { $set: { billedWeightKg: billed.kg, billedWeightSource: billed.source } },
  );
  return updated.matchedCount === 1;
}

/**
 * Moves a job's quoted price by one line's change (27 Nov) — its kg line, after
 * a re-weigh on a job already on an unsent invoice, where `replaceQuote` (on no
 * invoice only) cannot reach. GST is worked out once on the new subtotal, the
 * way a quote does. Conditional on the price it read, so two changes at once
 * cannot both apply to the same starting figure. Null when that lost a race.
 */
export async function shiftQuotedTotals(jobId: string, deltaCents: number): Promise<Money | null> {
  if (!mongoose.isValidObjectId(jobId)) return null;
  const _id = new mongoose.Types.ObjectId(jobId);
  const row = await JobModel.findById(_id, { totalExGst: 1 }).lean<{
    totalExGst: mongoose.Types.Decimal128;
  }>();
  if (!row) return null;

  const subtotal = moneyToCents(fromDecimal128(row.totalExGst)) + deltaCents;
  const gst = Math.round(subtotal / 10);
  const updated = await JobModel.updateOne(
    { _id, totalExGst: row.totalExGst },
    {
      $set: {
        totalExGst: toDecimal128(centsToMoney(subtotal)),
        gst: toDecimal128(centsToMoney(gst)),
        totalIncGst: toDecimal128(centsToMoney(subtotal + gst)),
      },
    },
  );
  return updated.matchedCount === 1 ? centsToMoney(subtotal) : null;
}

/** Stamps the jobs a weighbridge docket reached (27 Nov) — see `weighbridgeAt` on the model. */
export async function markWeighbridged(jobIds: readonly string[], at: Date): Promise<void> {
  const ids = jobIds.filter((id) => mongoose.isValidObjectId(id));
  if (ids.length === 0) return;
  await JobModel.updateMany(
    { _id: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) } },
    { $set: { weighbridgeAt: at } },
  );
}

/**
 * Set a job's kg (Matt, 16 Nov) — the same guard as the m²: never once it is
 * on an invoice, never on a cancelled job. False when that lost a race.
 */
export async function setExpectedWeight(jobId: string, expectedWeightKg: number): Promise<boolean> {
  if (!mongoose.isValidObjectId(jobId)) return false;
  const updated = await JobModel.updateOne(
    {
      _id: new mongoose.Types.ObjectId(jobId),
      invoiceStatus: 'not-invoiced',
      status: { $ne: 'cancelled' },
    },
    { $set: { expectedWeightKg } },
  );
  return updated.matchedCount === 1;
}

export async function writeQuotedCharges(
  jobId: string,
  lines: ReadonlyArray<{
    code: ChargeCode;
    description: string;
    quantity: number;
    unitRate: string;
    amount: string;
  }>,
): Promise<void> {
  if (lines.length === 0) return;

  const _id = new mongoose.Types.ObjectId(jobId);
  const raisedAt = new Date();

  await JobChargeModel.insertMany(
    lines.map((line) => ({
      jobId: _id,
      code: line.code,
      description: line.description,
      quantity: line.quantity,
      unitRate: toDecimal128(line.unitRate),
      amount: toDecimal128(line.amount),
      source: 'system',
      approvalState: 'not-required',
      raisedBy: null,
      raisedAt,
      photoCount: 0,
      note: null,
    })),
  );
}

/**
 * The charges an invoice is built from, split by who raised them.
 *
 * Only APPROVED and `not-required` charges are billable: a `pending` charge is
 * one the office has not yet looked at, and a `rejected` one is a charge they
 * decided not to make. Billing either would be billing a decision nobody took.
 */
export async function billableCharges(jobId: string): Promise<
  Array<{
    id: string;
    code: ChargeCode;
    description: string;
    quantity: number;
    unitRate: string;
    amount: string;
    source: 'office' | 'driver' | 'system';
    raisedBy: string | null;
    /** Added by hand on an invoice of this kind (16 Nov); null otherwise. */
    addedOnInvoiceKind: InvoiceKind | null;
  }>
> {
  if (!mongoose.isValidObjectId(jobId)) return [];

  const rows = await JobChargeModel.find({
    jobId: new mongoose.Types.ObjectId(jobId),
    approvalState: { $in: ['approved', 'not-required'] },
  })
    .sort({ raisedAt: 1 })
    .lean();

  return rows.map((row) => ({
    id: row._id.toHexString(),
    code: row.code,
    description: row.description,
    quantity: row.quantity,
    unitRate: fromDecimal128(row.unitRate),
    amount: fromDecimal128(row.amount),
    source: row.source,
    raisedBy: row.raisedBy ?? null,
    addedOnInvoiceKind: row.addedOnInvoiceKind ?? null,
  }));
}

/**
 * What a job has to show for itself before it is billed automatically (21 Oct):
 * the photo slots whose bytes really arrived, and whether the driver saved
 * what they collected.
 *
 * `uploadedAt`, never the storage key — a key is assigned before a byte exists.
 */
export async function completionEvidence(
  jobId: string,
): Promise<{ uploadedSlots: string[]; weightsRecorded: boolean }> {
  const _id = new mongoose.Types.ObjectId(jobId);

  const [slots, job] = await Promise.all([
    JobPhotoModel.distinct('slot', { jobId: _id, uploadedAt: { $ne: null }, slot: { $ne: null } }),
    JobModel.findById(_id)
      .select({ weightsRecordedAt: 1 })
      .lean<{ weightsRecordedAt?: Date | null }>(),
  ]);

  return {
    uploadedSlots: (slots as Array<string | null>).filter((slot): slot is string => slot !== null),
    weightsRecorded: Boolean(job?.weightsRecordedAt),
  };
}

/**
 * Marks a job's invoice rollup, so the jobs grid agrees with the invoice list.
 *
 * `invoiceNumber` left out keeps the one already recorded; `null` clears it,
 * for the one case where a job ends up with no invoice at all — its only draft
 * held nothing billable and was removed.
 */
export async function setInvoiceStatus(
  jobId: string,
  status: Job['invoiceStatus'],
  invoiceNumber?: number | null,
): Promise<void> {
  if (!mongoose.isValidObjectId(jobId)) return;

  const numbering =
    invoiceNumber === undefined
      ? {}
      : invoiceNumber === null
        ? { invoiceNumber: null, invoicedAt: null }
        : { invoiceNumber, invoicedAt: new Date() };

  await JobModel.updateOne(
    { _id: new mongoose.Types.ObjectId(jobId) },
    { $set: { invoiceStatus: status, ...numbering } },
  );
}
