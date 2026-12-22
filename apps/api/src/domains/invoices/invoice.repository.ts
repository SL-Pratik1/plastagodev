import type {
  BrandId,
  Invoice,
  InvoiceChange,
  InvoiceChangeAction,
  InvoiceKind,
  InvoiceLine,
  InvoiceListItem,
  InvoiceStatus,
  PageMeta,
  XeroInvoiceStatus,
  XeroSyncState,
} from '@plastago/shared';
import mongoose from 'mongoose';
import { centsToMoney, fromDecimal128, moneyToCents, toDecimal128 } from '../../lib/money.js';
import { InvoiceChangeModel, InvoiceLineModel, InvoiceModel } from './invoice.model.js';
import { FreightItemModel } from '../freight-items/freight-item.model.js';
import { JobChargeModel, JobModel } from '../jobs/job.model.js';
import { AdditionalServiceModel } from '../settings/settings.model.js';
import { invoiceNumberClauses } from './invoice-search.js';
import type { ServiceFeeSite } from '../xero/xero-invoice-text.js';

/** A line's Xero codes (16 Nov). Null: sent without one. */
export interface XeroLineCodes {
  accountCode: string | null;
  itemCode: string | null;
}

/*
 * Which of a freight item's codes a priced line takes (Matt, 16 Nov: "Xero
 * Item Code (For Multi Rate, there will need to be 2: one for Service Charge
 * and one for Weight Charge)"). Every other code is an additional charge, and
 * takes that charge's own codes.
 */
const SERVICE_CHARGE_CODES: ReadonlySet<string> = new Set(['service-fee']);
const WEIGHT_CHARGE_CODES: ReadonlySet<string> = new Set(['area-charge', 'weight-charge']);
const ITEM_PRICE_CODES: ReadonlySet<string> = new Set(['freight-item', 'hook-bin']);

/**
 * Repository layer — the ONLY file in this domain that touches Mongoose
 * (§6A.3 #5).
 *
 * ── Where the access boundary is enforced ─────────────────────────────────
 * Every read takes an `InvoiceScope` and folds it into the FILTER. A customer
 * must never see another account's invoice, and an invoice carries what they
 * pay — so a row out of scope is never loaded, and cannot leak through a count,
 * a total or a sort.
 */

export interface InvoiceScope {
  /** Non-null narrows every read to one account. */
  accountId: string | null;
}

export interface ListInvoicesQuery {
  page: number;
  pageSize: number;
  sort?: string | undefined;
  q?: string | undefined;
  status?: InvoiceStatus | undefined;
  kind?: InvoiceKind | undefined;
  account?: string | undefined;
  brandId?: BrandId | undefined;
  xeroState?: XeroSyncState | undefined;
  issuedWindow?: string | undefined;
  payment?: string | undefined;
}

/**
 * The statuses an invoice can still be changed in: nothing has gone to the
 * customer. `unknown` is NOT one — it is the payment state TransVirtual could
 * not report for an invoice that was sent long ago.
 */
export const UNSENT_STATUSES: InvoiceStatus[] = ['draft', 'awaiting-po'];

/** One of a job's invoices as the billing sync reads it. See `forJob`. */
export interface JobInvoiceRow {
  id: string;
  kind: InvoiceKind;
  status: InvoiceStatus;
  invoiceNumber: number;
  poNumber: string | null;
  lines: Array<{
    sourceChargeId: string | null;
    description: string;
    quantity: number;
    unitRate: string;
    amount: string;
  }>;
}

export interface CreateInvoiceInput {
  invoiceNumber: number;
  kind: InvoiceKind;
  status: InvoiceStatus;
  accountId: string;
  accountName: string;
  brandId: BrandId;
  jobId: string | null;
  jobNumber: number | null;
  poNumber: string | null;
  issuedOn: string | null;
  dueOn: string | null;
  paymentTermsDays: number;
  subtotalExGst: string;
  gst: string;
  totalIncGst: string;
  templateName: string;
  notes: string;
  lines: Array<{
    description: string;
    quantity: number;
    unitRate: string;
    amount: string;
    raisedBy: string | null;
    sourceChargeId: string | null;
  }>;
}

interface RawInvoice {
  _id: mongoose.Types.ObjectId;
  invoiceNumber: number;
  kind: InvoiceKind;
  status: InvoiceStatus;
  accountId: mongoose.Types.ObjectId;
  accountName: string;
  brandId: mongoose.Types.ObjectId;
  jobId: mongoose.Types.ObjectId | null;
  jobNumber: number | null;
  poNumber: string | null;
  issuedOn: string | null;
  dueOn: string | null;
  sentAt: Date | null;
  paidAt: Date | null;
  paymentTermsDays: number;
  subtotalExGst: mongoose.Types.Decimal128;
  gst: mongoose.Types.Decimal128;
  totalIncGst: mongoose.Types.Decimal128;
  templateName: string;
  /**
   * ⚠️ Optional, not `string | null`.
   *
   * `.lean()` returns the stored document, and an invoice raised before PDFs
   * existed has no `pdfKey` path at all — so this is `undefined` there, not
   * `null`. Typing it as nullable would let `undefined` reach a
   * `z.string().nullable()` and fail the whole invoice payload.
   */
  pdfKey?: string | null;
  notes: string;
  xeroState: XeroSyncState;
  xeroLastSyncAt: Date | null;
  xeroMessage: string | null;
  xeroInvoiceId?: string | null;
  /** Absent on an invoice sent before 25 Nov — read as null. */
  xeroSentAs?: XeroInvoiceStatus | null;
  xeroSentAsReason?: string | null;
}

/**
 * Sort fields a caller may name.
 *
 * An allow-list, not a pass-through: `sort` arrives from a querystring, and
 * handing an arbitrary string to Mongo lets a caller sort by any field in the
 * document.
 */
const SORTABLE: Record<string, string> = {
  invoiceNumber: 'invoiceNumber',
  accountName: 'accountName',
  status: 'status',
  issuedOn: 'issuedOn',
  dueOn: 'dueOn',
  totalIncGst: 'totalIncGst',
  createdAt: 'createdAt',
};

interface InvoiceFilter {
  _id?: mongoose.Types.ObjectId | { $in: mongoose.Types.ObjectId[] };
  accountId?: mongoose.Types.ObjectId;
  status?: InvoiceStatus | { $in: InvoiceStatus[] };
  kind?: InvoiceKind;
  brandId?: mongoose.Types.ObjectId;
  xeroState?: XeroSyncState;
  jobId?: mongoose.Types.ObjectId;
  issuedOn?: { $gte?: string; $lte?: string } | null;
  poNumber?: { $nin: Array<string | null> };
  $or?: Array<Record<string, unknown>>;
  $and?: Array<Record<string, unknown>>;
}

export const invoiceRepository = {
  /**
   * The ids of the lines billed from a charge a DRIVER raised (1 Dec).
   *
   * The customer's PDF names who raised a line only for these — the driver's
   * evidence trail. A line the office added, or one the system priced, is the
   * business billing, and printing a staff member's name on it read as odd.
   */
  async driverRaisedLineIds(invoiceId: string): Promise<Set<string>> {
    if (!mongoose.isValidObjectId(invoiceId)) return new Set();

    const lines = await InvoiceLineModel.find(
      { invoiceId: new mongoose.Types.ObjectId(invoiceId), sourceChargeId: { $type: 'objectId' } },
      { _id: 1, sourceChargeId: 1 },
    ).lean<Array<{ _id: mongoose.Types.ObjectId; sourceChargeId: mongoose.Types.ObjectId }>>();
    if (lines.length === 0) return new Set();

    const driverCharges = await JobChargeModel.find(
      { _id: { $in: lines.map((line) => line.sourceChargeId) }, source: 'driver' },
      { _id: 1 },
    ).lean<Array<{ _id: mongoose.Types.ObjectId }>>();
    const driverChargeIds = new Set(driverCharges.map((charge) => charge._id.toHexString()));

    return new Set(
      lines
        .filter((line) => driverChargeIds.has(line.sourceChargeId.toHexString()))
        .map((line) => line._id.toHexString()),
    );
  },

  /**
   * Each line's Xero account and item code (Matt, 16 Nov), by line id —
   * found through the job charge the line was billed from: a priced line
   * takes its freight item's codes, an extra takes its charge's. A line with
   * no charge behind it, or a code nobody has filled in, gets none.
   *
   * Read when the invoice is SENT to Xero, not frozen on the line: the codes
   * are bookkeeping, not what the customer was billed, and a code corrected
   * after a failed send must be the one the retry carries.
   */
  async xeroCodesForLines(invoiceId: string): Promise<Map<string, XeroLineCodes>> {
    const result = new Map<string, XeroLineCodes>();
    if (!mongoose.isValidObjectId(invoiceId)) return result;

    const lines = await InvoiceLineModel.find(
      { invoiceId: new mongoose.Types.ObjectId(invoiceId) },
      { _id: 1, sourceChargeId: 1 },
    ).lean<
      Array<{ _id: mongoose.Types.ObjectId; sourceChargeId?: mongoose.Types.ObjectId | null }>
    >();

    const chargeIds = lines.flatMap((line) => (line.sourceChargeId ? [line.sourceChargeId] : []));
    if (chargeIds.length === 0) return result;

    const charges = await JobChargeModel.find(
      { _id: { $in: chargeIds } },
      { code: 1, jobId: 1 },
    ).lean<Array<{ _id: mongoose.Types.ObjectId; code: string; jobId: mongoose.Types.ObjectId }>>();
    const chargeById = new Map(charges.map((charge) => [charge._id.toHexString(), charge]));

    const jobs = await JobModel.find(
      { _id: { $in: [...new Set(charges.map((charge) => charge.jobId.toHexString()))] } },
      { freightItemId: 1 },
    ).lean<Array<{ _id: mongoose.Types.ObjectId; freightItemId: mongoose.Types.ObjectId }>>();
    const itemOfJob = new Map(
      jobs.map((job) => [job._id.toHexString(), job.freightItemId.toHexString()]),
    );

    const [items, services] = await Promise.all([
      FreightItemModel.find(
        { _id: { $in: [...new Set(itemOfJob.values())] } },
        { pricing: 1, xeroAccountCode: 1, xeroItemCode: 1, xeroWeightItemCode: 1 },
      ).lean<
        Array<{
          _id: mongoose.Types.ObjectId;
          pricing: string;
          xeroAccountCode?: string | null;
          xeroItemCode?: string | null;
          xeroWeightItemCode?: string | null;
        }>
      >(),
      AdditionalServiceModel.find(
        { code: { $in: [...new Set(charges.map((charge) => charge.code))] } },
        { code: 1, xeroAccountCode: 1, xeroItemCode: 1 },
      ).lean<
        Array<{ code: string; xeroAccountCode?: string | null; xeroItemCode?: string | null }>
      >(),
    ]);
    const itemById = new Map(items.map((item) => [item._id.toHexString(), item]));
    const serviceByCode = new Map(services.map((service) => [service.code, service]));

    for (const line of lines) {
      const charge = line.sourceChargeId
        ? chargeById.get(line.sourceChargeId.toHexString())
        : undefined;
      if (!charge) continue;

      const pricedLine =
        SERVICE_CHARGE_CODES.has(charge.code) ||
        WEIGHT_CHARGE_CODES.has(charge.code) ||
        ITEM_PRICE_CODES.has(charge.code);

      if (pricedLine) {
        const item = itemById.get(itemOfJob.get(charge.jobId.toHexString()) ?? '');
        if (!item) continue;
        result.set(line._id.toHexString(), {
          accountCode: item.xeroAccountCode ?? null,
          itemCode: WEIGHT_CHARGE_CODES.has(charge.code)
            ? (item.xeroWeightItemCode ?? null)
            : (item.xeroItemCode ?? null),
        });
        continue;
      }

      const service = serviceByCode.get(charge.code);
      if (!service) continue;
      result.set(line._id.toHexString(), {
        accountCode: service.xeroAccountCode ?? null,
        itemCode: service.xeroItemCode ?? null,
      });
    }

    return result;
  },

  /**
   * The invoice's service-fee lines, by line id, each with the site of the
   * job its charge was raised on — or null when that job can no longer be
   * read. Found the same way as `xeroCodesForLines`: through the charge the
   * line was billed from, never by matching the line's text, which an edit
   * could change.
   *
   * Read when the invoice is SENT to Xero, so the Xero line names the site
   * (Matt's Sortd ticket, Dec) while the stored line and the PDF stay as
   * they are.
   */
  async serviceFeeSitesForLines(invoiceId: string): Promise<Map<string, ServiceFeeSite | null>> {
    const result = new Map<string, ServiceFeeSite | null>();
    if (!mongoose.isValidObjectId(invoiceId)) return result;

    const lines = await InvoiceLineModel.find(
      { invoiceId: new mongoose.Types.ObjectId(invoiceId), sourceChargeId: { $type: 'objectId' } },
      { _id: 1, sourceChargeId: 1 },
    ).lean<Array<{ _id: mongoose.Types.ObjectId; sourceChargeId: mongoose.Types.ObjectId }>>();
    if (lines.length === 0) return result;

    const charges = await JobChargeModel.find(
      {
        _id: { $in: lines.map((line) => line.sourceChargeId) },
        code: { $in: [...SERVICE_CHARGE_CODES] },
      },
      { jobId: 1 },
    ).lean<Array<{ _id: mongoose.Types.ObjectId; jobId: mongoose.Types.ObjectId }>>();
    if (charges.length === 0) return result;
    const jobOfCharge = new Map(
      charges.map((charge) => [charge._id.toHexString(), charge.jobId.toHexString()]),
    );

    const jobs = await JobModel.find(
      {
        _id: {
          $in: [...new Set(jobOfCharge.values())].map((id) => new mongoose.Types.ObjectId(id)),
        },
      },
      { lotNumber: 1, addressLine: 1, suburb: 1 },
    ).lean<
      Array<{
        _id: mongoose.Types.ObjectId;
        lotNumber?: string | null;
        addressLine?: string | null;
        suburb?: string | null;
      }>
    >();
    const siteOfJob = new Map(
      jobs.map((job): [string, ServiceFeeSite] => [
        job._id.toHexString(),
        {
          lotNumber: job.lotNumber ?? null,
          addressLine: job.addressLine ?? null,
          suburb: job.suburb ?? null,
        },
      ]),
    );

    for (const line of lines) {
      const jobId = jobOfCharge.get(line.sourceChargeId.toHexString());
      if (jobId === undefined) continue;
      result.set(line._id.toHexString(), siteOfJob.get(jobId) ?? null);
    }

    return result;
  },

  async list(
    query: ListInvoicesQuery,
    scope: InvoiceScope,
  ): Promise<{ data: InvoiceListItem[]; meta: PageMeta }> {
    const filter = buildFilter(query, scope);

    const sortKey = query.sort?.replace(/^-/, '') ?? '';
    const direction: 1 | -1 = query.sort?.startsWith('-') ? -1 : 1;
    const sortField = SORTABLE[sortKey];

    /*
     * Newest invoice first by default: the office works from the top, and an
     * invoice list ordered by anything else reads as stale. Mongo's natural
     * order is not an order anyone can predict.
     */
    const sort: Record<string, 1 | -1> = sortField
      ? { [sortField]: direction }
      : { invoiceNumber: -1 };

    const [rows, total] = await Promise.all([
      InvoiceModel.find(filter)
        .sort(sort)
        .skip((query.page - 1) * query.pageSize)
        .limit(query.pageSize)
        .lean<RawInvoice[]>(),
      InvoiceModel.countDocuments(filter),
    ]);

    return {
      data: rows.map(toListItem),
      meta: {
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
      },
    };
  },

  /**
   * Claim the right to resend: true for the first caller, false when it was
   * resent inside `windowMs`. One atomic update, so a double click or two
   * people pressing at once cannot both win — the customer got the same
   * invoice twice, a millisecond apart, before this existed.
   */
  async claimResend(
    id: string,
    scope: InvoiceScope,
    now: Date,
    windowMs: number,
  ): Promise<boolean> {
    if (!mongoose.isValidObjectId(id)) return false;

    const filter: InvoiceFilter = {
      _id: new mongoose.Types.ObjectId(id),
      $or: [{ lastResentAt: null }, { lastResentAt: { $lt: new Date(now.getTime() - windowMs) } }],
    };
    applyScope(filter, scope);

    const result = await InvoiceModel.updateOne(filter, { $set: { lastResentAt: now } });
    return result.modifiedCount === 1;
  },

  /**
   * Give an invoice its issue and due dates if it has none.
   *
   * Every invoice raised in this system is dated when it is raised; this is for
   * the ones that were not — imported from the old platform, or seeded — so one
   * never goes out with blank ISSUED and DUE boxes. Only writes while still
   * blank: a dated invoice keeps its dates.
   */
  async ensureIssueDates(id: string, issuedOn: string, dueOn: string): Promise<void> {
    if (!mongoose.isValidObjectId(id)) return;
    await InvoiceModel.updateOne(
      { _id: new mongoose.Types.ObjectId(id), issuedOn: null },
      { $set: { issuedOn, dueOn } },
    );
  },

  /** One invoice with its lines. Null when it does not exist or is out of scope. */
  async findById(id: string, scope: InvoiceScope): Promise<Invoice | null> {
    if (!mongoose.isValidObjectId(id)) return null;

    const filter: InvoiceFilter = { _id: new mongoose.Types.ObjectId(id) };
    applyScope(filter, scope);

    const row = await InvoiceModel.findOne(filter).lean<RawInvoice>();
    if (!row) return null;

    const lines = await InvoiceLineModel.find({ invoiceId: row._id }).sort({ position: 1 }).lean();

    return {
      ...toListItem(row),
      lines: lines.map((line): InvoiceLine => ({
        id: line._id.toHexString(),
        description: line.description,
        quantity: line.quantity,
        unitRate: fromDecimal128(line.unitRate),
        amount: fromDecimal128(line.amount),
        raisedBy: line.raisedBy ?? null,
        /*
         * Which lines may come off is the job card's rule (Matthew, 1 Dec),
         * which needs the job, the price list and the brands — so the service
         * decides it, for the office only. See `withRemovableLines`.
         */
        removable: false,
      })),
      // Not sent: with neither the customer nor Xero (16 Nov). The service hides it from customers.
      editable: UNSENT_STATUSES.includes(row.status) && !row.xeroInvoiceId,
      changes: [],
      // Read off the job by the service, for the office only (27 Nov).
      weightBilling: null,
      templateName: row.templateName,
      // Coalesced for the reason on the raw shape above: absent means "no PDF
      // yet", which the contract expresses as null.
      pdfKey: row.pdfKey ?? null,
      sentAt: row.sentAt ? row.sentAt.toISOString() : null,
      xeroState: row.xeroState,
      xeroLastSyncAt: row.xeroLastSyncAt ? row.xeroLastSyncAt.toISOString() : null,
      xeroMessage: row.xeroMessage,
      xeroSentAs: row.xeroSentAs ?? null,
      xeroSentAsReason: row.xeroSentAsReason ?? null,
      paymentTermsDays: row.paymentTermsDays,
      notes: row.notes,
      // Read from the send log by the service, for the office only.
      emails: [],
    };
  },

  /**
   * Writes an invoice and its lines.
   *
   * The invoice is written FIRST so a failure part-way leaves an invoice with
   * no lines rather than orphaned lines pointing at nothing — the former is
   * visible and fixable, the latter is invisible.
   */
  async create(input: CreateInvoiceInput): Promise<InvoiceListItem> {
    const created = await InvoiceModel.create({
      invoiceNumber: input.invoiceNumber,
      kind: input.kind,
      status: input.status,
      accountId: new mongoose.Types.ObjectId(input.accountId),
      accountName: input.accountName,
      brandId: input.brandId,
      jobId: input.jobId ? new mongoose.Types.ObjectId(input.jobId) : null,
      jobNumber: input.jobNumber,
      poNumber: input.poNumber,
      issuedOn: input.issuedOn,
      dueOn: input.dueOn,
      paymentTermsDays: input.paymentTermsDays,
      subtotalExGst: toDecimal128(input.subtotalExGst),
      gst: toDecimal128(input.gst),
      totalIncGst: toDecimal128(input.totalIncGst),
      templateName: input.templateName,
      notes: input.notes,
      xeroState: 'not-synced',
    });

    if (input.lines.length > 0) {
      await InvoiceLineModel.insertMany(
        input.lines.map((line, position) => ({
          invoiceId: created._id,
          description: line.description,
          quantity: line.quantity,
          unitRate: toDecimal128(line.unitRate),
          amount: toDecimal128(line.amount),
          raisedBy: line.raisedBy,
          sourceChargeId: line.sourceChargeId
            ? new mongoose.Types.ObjectId(line.sourceChargeId)
            : null,
          position,
        })),
      );
    }

    return toListItem(created.toObject() as unknown as RawInvoice);
  },

  /** One line of one invoice, with the charge it was billed from (16 Nov). */
  /**
   * The job charge behind each of an invoice's lines, by line id — null for a
   * line typed in by hand. What the invoice page's bin is decided from (1 Dec).
   */
  async lineCharges(invoiceId: string): Promise<Map<string, string | null>> {
    if (!mongoose.isValidObjectId(invoiceId)) return new Map();
    const lines = await InvoiceLineModel.find(
      { invoiceId: new mongoose.Types.ObjectId(invoiceId) },
      { sourceChargeId: 1 },
    ).lean<Array<{ _id: mongoose.Types.ObjectId; sourceChargeId?: mongoose.Types.ObjectId | null }>>();
    return new Map(
      lines.map((line) => [
        line._id.toHexString(),
        line.sourceChargeId ? line.sourceChargeId.toHexString() : null,
      ]),
    );
  },

  async findLine(
    invoiceId: string,
    lineId: string,
  ): Promise<{
    id: string;
    description: string;
    quantity: number;
    unitRate: string;
    amount: string;
    sourceChargeId: string | null;
  } | null> {
    if (!mongoose.isValidObjectId(invoiceId) || !mongoose.isValidObjectId(lineId)) return null;
    const line = await InvoiceLineModel.findOne({
      _id: new mongoose.Types.ObjectId(lineId),
      invoiceId: new mongoose.Types.ObjectId(invoiceId),
    }).lean();
    return line
      ? {
          id: line._id.toHexString(),
          description: line.description,
          quantity: line.quantity,
          unitRate: fromDecimal128(line.unitRate),
          amount: fromDecimal128(line.amount),
          sourceChargeId: line.sourceChargeId ? line.sourceChargeId.toHexString() : null,
        }
      : null;
  },

  /**
   * Whether any line was typed in rather than built from a job charge (an
   * imported or demo invoice). Rebuilding the invoice from its job's charges
   * would drop those lines, so the changes that rebuild it are refused (16 Nov).
   */
  async hasLinesWithoutCharges(invoiceId: string): Promise<boolean> {
    if (!mongoose.isValidObjectId(invoiceId)) return false;
    const found = await InvoiceLineModel.exists({
      invoiceId: new mongoose.Types.ObjectId(invoiceId),
      sourceChargeId: null,
    });
    return found !== null;
  },

  /**
   * Re-prices a line that has no job charge behind it — an imported invoice's
   * (16 Nov) — and recomputes the totals from every line. Only while unsent:
   * the status is in the filter, so a send in between writes nothing.
   */
  async repriceLooseLine(
    invoiceId: string,
    lineId: string,
    figures: { quantity: number; unitRate: string; amount: string },
  ): Promise<boolean> {
    if (!mongoose.isValidObjectId(invoiceId) || !mongoose.isValidObjectId(lineId)) return false;
    const _id = new mongoose.Types.ObjectId(invoiceId);
    const still = await InvoiceModel.exists({ _id, status: { $in: UNSENT_STATUSES } });
    if (!still) return false;

    await InvoiceLineModel.updateOne(
      { _id: new mongoose.Types.ObjectId(lineId), invoiceId: _id },
      {
        $set: {
          quantity: figures.quantity,
          unitRate: toDecimal128(figures.unitRate),
          amount: toDecimal128(figures.amount),
        },
      },
    );
    const lines = await InvoiceLineModel.find({ invoiceId: _id }, { amount: 1 }).lean();
    const subtotalCents = lines.reduce(
      (sum, line) => sum + moneyToCents(fromDecimal128(line.amount)),
      0,
    );
    const gstCents = Math.round(subtotalCents / 10);
    const updated = await InvoiceModel.updateOne(
      { _id, status: { $in: UNSENT_STATUSES } },
      {
        $set: {
          subtotalExGst: toDecimal128(centsToMoney(subtotalCents)),
          gst: toDecimal128(centsToMoney(gstCents)),
          totalIncGst: toDecimal128(centsToMoney(subtotalCents + gstCents)),
          // The stored PDF shows the old figures; an unsent one re-renders on demand.
          pdfKey: null,
          pdfRenderedAt: null,
        },
      },
    );
    return updated.matchedCount === 1;
  },

  /** Writes one change to the trail (16 Nov). */
  async recordChange(input: {
    invoiceId: string;
    jobId: string | null;
    action: InvoiceChangeAction;
    description: string;
    before: { quantity: number; unitRate: string; amount: string } | null;
    after: { quantity: number; unitRate: string; amount: string } | null;
    reason: string;
    byId: string;
    by: string;
  }): Promise<void> {
    await InvoiceChangeModel.create({
      invoiceId: new mongoose.Types.ObjectId(input.invoiceId),
      jobId: input.jobId ? new mongoose.Types.ObjectId(input.jobId) : null,
      action: input.action,
      description: input.description,
      beforeQuantity: input.before?.quantity ?? null,
      beforeUnitRate: input.before ? toDecimal128(input.before.unitRate) : null,
      beforeAmount: input.before ? toDecimal128(input.before.amount) : null,
      afterQuantity: input.after?.quantity ?? null,
      afterUnitRate: input.after ? toDecimal128(input.after.unitRate) : null,
      afterAmount: input.after ? toDecimal128(input.after.amount) : null,
      reason: input.reason,
      byId: new mongoose.Types.ObjectId(input.byId),
      by: input.by,
    });
  },

  /** An invoice's changes, newest first (16 Nov). */
  async changesFor(invoiceId: string): Promise<InvoiceChange[]> {
    if (!mongoose.isValidObjectId(invoiceId)) return [];
    const rows = await InvoiceChangeModel.find({
      invoiceId: new mongoose.Types.ObjectId(invoiceId),
    })
      .sort({ createdAt: -1 })
      .lean();
    const figures = (
      quantity: number | null | undefined,
      unitRate: mongoose.Types.Decimal128 | null | undefined,
      amount: mongoose.Types.Decimal128 | null | undefined,
    ) =>
      quantity === null || quantity === undefined || !unitRate || !amount
        ? null
        : { quantity, unitRate: fromDecimal128(unitRate), amount: fromDecimal128(amount) };
    return rows.map((row) => ({
      id: row._id.toHexString(),
      action: row.action,
      description: row.description,
      before: figures(row.beforeQuantity, row.beforeUnitRate, row.beforeAmount),
      after: figures(row.afterQuantity, row.afterUnitRate, row.afterAmount),
      reason: row.reason,
      by: row.by,
      at: (row as unknown as { createdAt: Date }).createdAt.toISOString(),
    }));
  },

  /** Removes an invoice and its lines. Compensation for a failed create. */
  async deleteCascade(invoiceId: string): Promise<void> {
    if (!mongoose.isValidObjectId(invoiceId)) return;
    const _id = new mongoose.Types.ObjectId(invoiceId);

    await Promise.all([
      InvoiceModel.deleteOne({ _id }),
      InvoiceLineModel.deleteMany({ invoiceId: _id }),
    ]);
  },

  /**
   * The Invoices page's two worklists, counted (27 Nov). Office only — no
   * scope argument, because a customer never reaches the office list.
   * Both are served by the `status_issued` index.
   */
  async counts(): Promise<{ waitingForApproval: number; awaitingPo: number }> {
    const [waitingForApproval, awaitingPo] = await Promise.all([
      InvoiceModel.countDocuments({ status: 'draft' }),
      InvoiceModel.countDocuments({ status: 'awaiting-po' }),
    ]);
    return { waitingForApproval, awaitingPo };
  },

  /**
   * Every invoice raised for a job, with what each line was raised from.
   *
   * The billing sync reads this to tell what is already billed — a charge on a
   * SENT invoice is settled — from what an unsent invoice still carries and may
   * need bringing up to date.
   */
  async forJob(jobId: string): Promise<JobInvoiceRow[]> {
    if (!mongoose.isValidObjectId(jobId)) return [];

    const rows = await InvoiceModel.find(
      { jobId: new mongoose.Types.ObjectId(jobId) },
      { kind: 1, status: 1, invoiceNumber: 1, poNumber: 1 },
    ).lean<
      Array<{
        _id: mongoose.Types.ObjectId;
        kind: InvoiceKind;
        status: InvoiceStatus;
        invoiceNumber: number;
        poNumber: string | null;
      }>
    >();

    if (rows.length === 0) return [];

    const lines = await InvoiceLineModel.find(
      { invoiceId: { $in: rows.map((row) => row._id) } },
      { invoiceId: 1, sourceChargeId: 1, description: 1, quantity: 1, unitRate: 1, amount: 1 },
    )
      .sort({ position: 1 })
      .lean<
        Array<{
          invoiceId: mongoose.Types.ObjectId;
          sourceChargeId: mongoose.Types.ObjectId | null;
          description: string;
          quantity: number;
          unitRate: mongoose.Types.Decimal128;
          amount: mongoose.Types.Decimal128;
        }>
      >();

    return rows.map((row) => ({
      id: row._id.toHexString(),
      kind: row.kind,
      status: row.status,
      invoiceNumber: row.invoiceNumber,
      poNumber: row.poNumber ?? null,
      lines: lines
        .filter((line) => line.invoiceId.equals(row._id))
        .map((line) => ({
          sourceChargeId: line.sourceChargeId ? line.sourceChargeId.toHexString() : null,
          description: line.description,
          quantity: line.quantity,
          unitRate: fromDecimal128(line.unitRate),
          amount: fromDecimal128(line.amount),
        })),
    }));
  },

  /**
   * Rewrites an UNSENT invoice's lines and totals.
   *
   * ⚠️ The status is in the FILTER: an invoice that went out between the read
   * and this write is a document a builder is holding, and must not change
   * under them. Null means it had already gone, and nothing was written.
   *
   * The stored PDF is cleared with it — it shows the old lines, and an unsent
   * invoice is re-rendered on demand.
   */
  async replaceLines(
    invoiceId: string,
    input: Pick<CreateInvoiceInput, 'subtotalExGst' | 'gst' | 'totalIncGst' | 'lines'>,
  ): Promise<InvoiceListItem | null> {
    if (!mongoose.isValidObjectId(invoiceId)) return null;
    const _id = new mongoose.Types.ObjectId(invoiceId);

    const updated = await InvoiceModel.findOneAndUpdate(
      { _id, status: { $in: UNSENT_STATUSES } },
      {
        $set: {
          subtotalExGst: toDecimal128(input.subtotalExGst),
          gst: toDecimal128(input.gst),
          totalIncGst: toDecimal128(input.totalIncGst),
          pdfKey: null,
          pdfRenderedAt: null,
        },
      },
      { returnDocument: 'after' },
    ).lean<RawInvoice>();

    if (!updated) return null;

    await InvoiceLineModel.deleteMany({ invoiceId: _id });
    if (input.lines.length > 0) {
      await InvoiceLineModel.insertMany(
        input.lines.map((line, position) => ({
          invoiceId: _id,
          description: line.description,
          quantity: line.quantity,
          unitRate: toDecimal128(line.unitRate),
          amount: toDecimal128(line.amount),
          raisedBy: line.raisedBy,
          sourceChargeId: line.sourceChargeId
            ? new mongoose.Types.ObjectId(line.sourceChargeId)
            : null,
          position,
        })),
      );
    }

    return toListItem(updated);
  },

  /**
   * Removes an UNSENT invoice that has nothing billable left on it.
   *
   * Only ever an unsent one, for the reason `replaceLines` gives. Returns
   * whether anything was removed.
   */
  async deleteUnsent(invoiceId: string): Promise<boolean> {
    if (!mongoose.isValidObjectId(invoiceId)) return false;
    const _id = new mongoose.Types.ObjectId(invoiceId);

    const result = await InvoiceModel.deleteOne({ _id, status: { $in: UNSENT_STATUSES } });
    if (result.deletedCount === 0) return false;

    await InvoiceLineModel.deleteMany({ invoiceId: _id });
    return true;
  },

  /**
   * Moves invoices from one set of statuses to another, in bulk.
   *
   * ⚠️ `fromStatuses` is part of the FILTER, not checked beforehand. Bulk
   * actions arrive from a grid where the selection may be seconds stale, and
   * sending an invoice that has moved to `awaiting-po` in the meantime is
   * exactly what the queue exists to prevent. Returns how many actually moved.
   */
  async transitionMany(input: {
    ids: readonly string[];
    fromStatuses: InvoiceStatus[];
    to: InvoiceStatus;
    scope: InvoiceScope;
    set?: Record<string, unknown>;
    /** When set, only invoices that already carry a PO are moved. */
    requirePo?: boolean;
  }): Promise<number> {
    const ids = input.ids
      .filter((id) => mongoose.isValidObjectId(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    if (ids.length === 0) return 0;

    const filter: InvoiceFilter = {
      _id: { $in: ids },
      status: { $in: input.fromStatuses },
    };
    applyScope(filter, input.scope);

    if (input.requirePo) {
      // Approving without a PO would defeat the account's whole PO policy.
      filter.poNumber = { $nin: [null, ''] };
    }

    const result = await InvoiceModel.updateMany(filter, {
      $set: { status: input.to, ...input.set },
    });

    return result.modifiedCount;
  },

  /** How many of an account's invoices are held for a PO. */
  async countAwaitingPo(accountId: string): Promise<number> {
    if (!mongoose.isValidObjectId(accountId)) return 0;
    return InvoiceModel.countDocuments({
      accountId: new mongoose.Types.ObjectId(accountId),
      status: 'awaiting-po',
    });
  },

  /**
   * Release every invoice an account has held for a PO, back to `draft`.
   *
   * For when the office switches the account's PO requirement off: the
   * condition those invoices were waiting on no longer exists. `draft`, not
   * `sent` — releasing unblocks, it does not post. Returns the jobs touched,
   * so their invoice badge can follow.
   */
  async releaseAwaitingPo(accountId: string): Promise<{ released: number; jobIds: string[] }> {
    if (!mongoose.isValidObjectId(accountId)) return { released: 0, jobIds: [] };
    const filter = {
      accountId: new mongoose.Types.ObjectId(accountId),
      status: 'awaiting-po' as const,
    };

    const held = await InvoiceModel.find(filter, { jobId: 1 }).lean<
      Array<{ jobId: mongoose.Types.ObjectId | null }>
    >();
    if (held.length === 0) return { released: 0, jobIds: [] };

    const result = await InvoiceModel.updateMany(filter, { $set: { status: 'draft' } });
    const jobIds = new Set(
      held.flatMap((invoice) => (invoice.jobId ? [invoice.jobId.toHexString()] : [])),
    );
    return { released: result.modifiedCount, jobIds: [...jobIds] };
  },

  /**
   * M7.3 — records the PO that unblocks an invoice, and releases it.
   *
   * One atomic update, because the PO arriving IS the exit condition from the
   * queue. Storing the number without moving the status would leave the row
   * sitting there with a PO printed beside it, which is how a queue stops being
   * trusted.
   */
  /**
   * Point an invoice at its rendered PDF (M7.6).
   *
   * ⚠️ Deliberately UNSCOPED, and deliberately not a status transition. It is
   * called by the render service after it has already loaded the invoice
   * through the caller's scope, and it records a fact about a document rather
   * than a decision about an invoice — so it must not be able to move a row
   * between statuses by accident.
   */
  async recordPdf(
    id: string,
    input: { pdfKey: string; templateId: string; templateName: string },
  ): Promise<void> {
    if (!mongoose.isValidObjectId(id)) return;

    await InvoiceModel.updateOne(
      { _id: new mongoose.Types.ObjectId(id) },
      {
        $set: {
          pdfKey: input.pdfKey,
          templateId: mongoose.isValidObjectId(input.templateId)
            ? new mongoose.Types.ObjectId(input.templateId)
            : null,
          // Frozen copy — see the note on the model.
          templateName: input.templateName,
          pdfRenderedAt: new Date(),
        },
      },
    );
  },

  async recordPo(
    id: string,
    poNumber: string,
    scope: InvoiceScope,
  ): Promise<{ matched: boolean; jobId: string | null }> {
    if (!mongoose.isValidObjectId(id)) return { matched: false, jobId: null };

    const filter: InvoiceFilter = { _id: new mongoose.Types.ObjectId(id) };
    applyScope(filter, scope);

    const updated = await InvoiceModel.findOneAndUpdate(
      filter,
      [
        {
          $set: {
            poNumber,
            /*
             * `draft`, not `sent`: the PO unblocks the invoice, it does not post
             * it. Sending stays a deliberate act (M7.7). An invoice that was
             * never awaiting a PO keeps whatever status it had — recording a PO
             * on a sent invoice must not un-send it.
             */
            status: {
              $cond: [{ $eq: ['$status', 'awaiting-po'] }, 'draft', '$status'],
            },
            /*
             * An unsent invoice's stored PDF was drawn without this PO, and
             * would have gone out without it — the number the builder's AP
             * system matches on. Cleared so it is drawn again with the PO. A
             * SENT invoice keeps its PDF: that is the document the customer holds.
             */
            pdfKey: { $cond: [{ $in: ['$status', UNSENT_STATUSES] }, null, '$pdfKey'] },
            pdfRenderedAt: {
              $cond: [{ $in: ['$status', UNSENT_STATUSES] }, null, '$pdfRenderedAt'],
            },
          },
        },
      ],
      { returnDocument: 'after', projection: { jobId: 1 }, updatePipeline: true },
    ).lean<{ jobId: mongoose.Types.ObjectId | null }>();

    if (!updated) return { matched: false, jobId: null };
    return { matched: true, jobId: updated.jobId ? updated.jobId.toHexString() : null };
  },

  async recordXeroResult(input: {
    id: string;
    state: XeroSyncState;
    message: string | null;
    xeroInvoiceId?: string | null;
    /**
     * What it went in as and why (25 Nov). Only on a successful push — a
     * failure leaves the last successful one standing, because that is what
     * Xero still holds.
     */
    sentAs?: { status: XeroInvoiceStatus; reason: string | null };
  }): Promise<boolean> {
    if (!mongoose.isValidObjectId(input.id)) return false;

    const result = await InvoiceModel.updateOne(
      { _id: new mongoose.Types.ObjectId(input.id) },
      {
        $set: {
          xeroState: input.state,
          xeroMessage: input.message,
          xeroLastSyncAt: new Date(),
          ...(input.xeroInvoiceId === undefined ? {} : { xeroInvoiceId: input.xeroInvoiceId }),
          ...(input.sentAs === undefined
            ? {}
            : { xeroSentAs: input.sentAs.status, xeroSentAsReason: input.sentAs.reason }),
        },
      },
    );

    return result.matchedCount === 1;
  },

  /** Ids that exist and are in scope, for a bulk action's own reporting. */
  /** The brands a set of invoices print for — what a bulk send checks the letterhead of. */
  async brandIdsOf(ids: readonly string[], scope: InvoiceScope): Promise<string[]> {
    const objectIds = ids
      .filter((id) => mongoose.isValidObjectId(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    if (objectIds.length === 0) return [];

    const filter: InvoiceFilter = { _id: { $in: objectIds } };
    applyScope(filter, scope);

    const brandIds = await InvoiceModel.distinct('brandId', filter);
    return brandIds.map((id) => id.toString());
  },

  /** The jobs a set of invoices bill — whose grid badge a bulk action moves. */
  async jobIdsOf(ids: readonly string[], scope: InvoiceScope): Promise<string[]> {
    const objectIds = ids
      .filter((id) => mongoose.isValidObjectId(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    if (objectIds.length === 0) return [];

    const filter: InvoiceFilter = { _id: { $in: objectIds } };
    applyScope(filter, scope);

    const jobIds = await InvoiceModel.distinct('jobId', filter);
    return jobIds.flatMap((id) => (id ? [String(id)] : []));
  },

  async existingIds(ids: readonly string[], scope: InvoiceScope): Promise<string[]> {
    const objectIds = ids
      .filter((id) => mongoose.isValidObjectId(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    if (objectIds.length === 0) return [];

    const filter: InvoiceFilter = { _id: { $in: objectIds } };
    applyScope(filter, scope);

    const rows = await InvoiceModel.find(filter, { _id: 1 }).lean<
      Array<{ _id: mongoose.Types.ObjectId }>
    >();

    return rows.map((row) => row._id.toHexString());
  },
};

/* ── Mapping ─────────────────────────────────────────────────────────────── */

function toListItem(row: RawInvoice): InvoiceListItem {
  return {
    id: row._id.toHexString(),
    invoiceNumber: row.invoiceNumber,
    kind: row.kind,
    status: row.status,
    brandId: row.brandId.toHexString(),
    accountId: row.accountId.toHexString(),
    accountName: row.accountName,
    jobId: row.jobId ? row.jobId.toHexString() : null,
    jobNumber: row.jobNumber,
    poNumber: row.poNumber,
    issuedOn: row.issuedOn,
    dueOn: row.dueOn,
    subtotalExGst: fromDecimal128(row.subtotalExGst),
    gst: fromDecimal128(row.gst),
    totalIncGst: fromDecimal128(row.totalIncGst),
    paidAt: row.paidAt ? row.paidAt.toISOString() : null,
  };
}

/* ── Filtering ───────────────────────────────────────────────────────────── */

/**
 * Folds the caller's scope into a filter.
 *
 * Applied LAST so a facet cannot overwrite it — `account` below is deliberately
 * ignored when a scope pins the account, because a customer nominating another
 * account's id must not widen their own view.
 */
function applyScope(filter: InvoiceFilter, scope: InvoiceScope): void {
  if (scope.accountId !== null) {
    filter.accountId = new mongoose.Types.ObjectId(scope.accountId);
  }
}

function buildFilter(query: ListInvoicesQuery, scope: InvoiceScope): InvoiceFilter {
  const filter: InvoiceFilter = {};
  // Clauses that each need an `$or` of their own, so they cannot share one.
  const all: Array<Record<string, unknown>> = [];

  const search = searchClause(query.q);
  if (search) all.push(search);

  const payment = paymentClause(query.payment);
  if (payment) all.push(payment);

  if (query.status) filter.status = query.status;
  if (query.kind) filter.kind = query.kind;
  if (query.brandId) filter.brandId = new mongoose.Types.ObjectId(query.brandId);
  if (query.xeroState) filter.xeroState = query.xeroState;

  if (query.account && mongoose.isValidObjectId(query.account)) {
    filter.accountId = new mongoose.Types.ObjectId(query.account);
  }

  if (query.issuedWindow === 'unissued') {
    filter.issuedOn = null;
  } else if (query.issuedWindow) {
    const window = resolveWindow(query.issuedWindow);
    if (window) filter.issuedOn = window;
  }

  if (all.length > 0) filter.$and = all;

  applyScope(filter, scope);
  return filter;
}

/**
 * The search box (30 Nov): an invoice number, a PO, or part of a customer's
 * name — the portal's rule (`portal.repository.ts`), so the office and the
 * customer find the same invoice by the same thing.
 *
 * The number is read from the digits, so "PGE-104103" (with the brand prefix,
 * as printed) and "104103" both find it. It used to be a `$text` search over
 * the name and PO only — no number at all, and only whole words.
 */
function searchClause(q: string | undefined): Record<string, unknown> | null {
  const term = q?.trim();
  if (!term) return null;

  const like = { $regex: escapeRegex(term), $options: 'i' };

  return {
    $or: [{ accountName: like }, { poNumber: like }, ...invoiceNumberClauses(term)],
  };
}

/** The "Payment" filter as a clause — see `INVOICE_PAYMENT_FILTERS`. */
function paymentClause(payment: string | undefined): Record<string, unknown> | null {
  switch (payment) {
    case 'outstanding':
      return { status: { $in: ['sent', 'overdue'] } };
    case 'overdue':
      // The dashboard tile's rule: marked overdue, or sent and past its due date.
      return { $or: [{ status: 'overdue' }, { status: 'sent', dueOn: { $lt: today() } }] };
    case 'paid':
      return { status: 'paid' };
    case 'unknown':
      return { status: 'unknown' };
    default:
      return null;
  }
}

/** A typed search reaches Mongo as text, never as a pattern — "(" would be an invalid one. */
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function today(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
}

function shiftDays(days: number): string {
  const now = new Date();
  now.setDate(now.getDate() + days);
  return now.toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
}

/** Relative windows, matching how the office phrases a filter. */
function resolveWindow(window: string): { $gte?: string; $lte?: string } | null {
  switch (window) {
    case 'today':
      return { $gte: today(), $lte: today() };
    case 'this-month':
      // From the 1st of the month in Sydney — issue dates are Sydney dates.
      return { $gte: `${today().slice(0, 7)}-01`, $lte: today() };
    case 'last-7':
      return { $gte: shiftDays(-7), $lte: today() };
    case 'last-30':
      return { $gte: shiftDays(-30), $lte: today() };
    case 'last-90':
      return { $gte: shiftDays(-90), $lte: today() };
    default:
      return null;
  }
}
