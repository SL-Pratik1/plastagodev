import type { Role, TipOffReconciliation } from '@plastago/shared';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrandModel } from '../src/domains/brands/brand.model.js';
import { InvoiceLineModel, InvoiceModel } from '../src/domains/invoices/invoice.model.js';
import { JobChargeModel, JobEventModel, JobModel } from '../src/domains/jobs/job.model.js';

/**
 * Billing a per-kg job on its real weight (Matt, 27 Nov), against a real Mongo.
 *
 * What is proven here: which kg a job ends up billed on, from which source,
 * when an automatic figure may replace it and when it may not (an office Set
 * kg; a sent invoice), the job's kg line and price following it on an unsent
 * invoice, everything put back when that invoice cannot follow, and the bell
 * the office gets each time.
 *
 * Rebuilding the invoice from the charges is the invoices domain's work and is
 * a spy here, as in `jobs.charge-change.integration.test.ts`.
 */

const billing = vi.hoisted(() => ({
  billApprovedCharges: vi.fn(),
  sendWeighedInvoice: vi.fn(),
}));
const bells = vi.hoisted(() => [] as Array<{ title: string; body: string; subjectKey: string }>);

vi.mock('../src/domains/invoices/invoice.service.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/domains/invoices/invoice.service.js')>();
  return { ...actual, invoiceService: { ...actual.invoiceService, ...billing } };
});

vi.mock('../src/domains/notifications/notification.service.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/domains/notifications/notification.service.js')>();
  return {
    ...actual,
    notificationService: {
      ...actual.notificationService,
      notifyOffice: (bell: { title: string; body: string; subjectKey: string }) => {
        bells.push({ title: bell.title, body: bell.body, subjectKey: bell.subjectKey });
        return Promise.resolve();
      },
    },
  };
});

const { jobService } = await import('../src/domains/jobs/job.service.js');

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
// `dbName` wins over any database in the URI: this never touches a real one.
const TEST_DB = 'plastago_billed_weight_test';

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    reachable = true;
  } catch {
    reachable = false;
  }
});

afterAll(async () => {
  if (reachable) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

const ACCOUNT_ID = new mongoose.Types.ObjectId();
const BRAND_ID = new mongoose.Types.ObjectId();
const RATE_CARD_ID = new mongoose.Types.ObjectId();
const RUN_ID = new mongoose.Types.ObjectId();
const AT = new Date('2026-11-27T05:00:00.000Z');

const OFFICE = {
  userId: new mongoose.Types.ObjectId().toHexString(),
  name: 'Priya Raman',
  roles: ['office-staff'] as Role[],
  accountId: null,
};

const D = (value: string) => mongoose.Types.Decimal128.fromString(value);

beforeEach(async () => {
  if (!reachable) return;
  billing.billApprovedCharges.mockReset();
  billing.sendWeighedInvoice.mockReset();
  billing.sendWeighedInvoice.mockResolvedValue({ held: [], invoiced: [], sent: [], waiting: [] });
  bells.length = 0;
  await Promise.all([
    JobModel.deleteMany({}),
    JobChargeModel.deleteMany({}),
    JobEventModel.deleteMany({}),
    InvoiceModel.deleteMany({}),
    InvoiceLineModel.deleteMany({}),
    BrandModel.deleteMany({}),
  ]);
  await BrandModel.collection.insertOne({
    _id: BRAND_ID,
    name: 'PlastaGo',
    invoicePrefix: 'PGE',
    active: true,
  });
});

/**
 * A finished hand-loaded per-kg job booked at 200 kg × $0.16 + a $220 fee,
 * with an unsent (or sent) invoice carrying both lines.
 */
async function seedWeighedJob(
  options: {
    invoice?: 'draft' | 'sent' | null;
    status?: string;
    loadType?: 'hand-load' | 'bagged';
    recoveredWeightKg?: number | null;
    billedWeightKg?: number | null;
    billedWeightSource?: string | null;
  } = {},
): Promise<{ jobId: string; weightChargeId: string; invoiceId: string | null }> {
  const jobId = new mongoose.Types.ObjectId();
  const invoiced = options.invoice !== null;
  await JobModel.collection.insertOne({
    _id: jobId,
    jobNumber: 70_101,
    status: options.status ?? 'completed',
    invoiceStatus: invoiced ? 'invoiced' : 'not-invoiced',
    brandId: BRAND_ID,
    accountId: ACCOUNT_ID,
    accountName: 'Clarendon Homes',
    builderName: 'Clarendon Homes',
    siteName: 'Lot 214 Allambie Circuit',
    suburb: 'Oran Park',
    zoneId: new mongoose.Types.ObjectId(),
    freightItemId: new mongoose.Types.ObjectId(),
    driverId: null,
    runId: RUN_ID,
    bookedByUserId: null,
    readyDate: '2026-11-27',
    expectedAreaM2: null,
    expectedWeightKg: 200,
    loadType: options.loadType ?? 'hand-load',
    recoveredWeightKg: options.recoveredWeightKg ?? null,
    recoveredWeightBasis: options.recoveredWeightKg ? 'actual' : null,
    weighingMethod: options.recoveredWeightKg ? 'crane-scale' : null,
    billedWeightKg: options.billedWeightKg === undefined ? 200 : options.billedWeightKg,
    billedWeightSource:
      options.billedWeightSource === undefined ? 'expected' : options.billedWeightSource,
    weighbridgeAt: null,
    appliedRate: { weightChargeKind: 'per-kg', rateCardId: RATE_CARD_ID },
    totalExGst: D('252.00'),
    gst: D('25.20'),
    totalIncGst: D('277.20'),
    createdAt: new Date('2026-11-20T00:00:00.000Z'),
  });

  const [fee, weight] = await JobChargeModel.create([
    charge(jobId, 'service-fee', 'Service fee — Sydney', 1, '220.00', '220.00'),
    charge(jobId, 'weight-charge', 'Plasterboard (per kg)', 200, '0.16', '32.00'),
  ]);
  if (!fee || !weight) throw new Error('charges not seeded');

  let invoiceId: string | null = null;
  if (invoiced) {
    const _id = new mongoose.Types.ObjectId();
    invoiceId = _id.toHexString();
    await InvoiceModel.collection.insertOne({
      _id,
      invoiceNumber: 104_201,
      kind: 'base',
      status: options.invoice ?? 'draft',
      accountId: ACCOUNT_ID,
      accountName: 'Clarendon Homes',
      brandId: BRAND_ID,
      jobId,
      jobNumber: 70_101,
      poNumber: null,
      sentAt: options.invoice === 'sent' ? AT : null,
      xeroInvoiceId: null,
      subtotalExGst: D('252.00'),
      gst: D('25.20'),
      totalIncGst: D('277.20'),
    });
    await InvoiceLineModel.collection.insertMany(
      [fee, weight].map((row, position) => ({
        invoiceId: _id,
        sourceChargeId: row._id,
        description: row.description,
        quantity: row.quantity,
        unitRate: row.unitRate,
        amount: row.amount,
        raisedBy: null,
        position,
      })),
    );
  }
  return { jobId: jobId.toHexString(), weightChargeId: weight._id.toHexString(), invoiceId };
}

function charge(
  jobId: mongoose.Types.ObjectId,
  code: string,
  description: string,
  quantity: number,
  unitRate: string,
  amount: string,
) {
  return {
    jobId,
    code,
    description,
    quantity,
    unitRate: D(unitRate),
    amount: D(amount),
    source: 'system' as const,
    approvalState: 'not-required' as const,
    raisedBy: null,
    raisedAt: new Date(),
    photoCount: 0,
    note: null,
    addedOnInvoiceKind: null,
  };
}

/** What billing says when it rebuilt the invoice. */
function rebuilt() {
  return {
    invoices: [
      { invoiceNumber: 104_201, jobNumber: 70_101, kind: 'base', status: 'draft', change: 'updated' },
    ],
    awaitingJobCompletion: [],
    notInvoiced: [],
  };
}

type Line = TipOffReconciliation['lines'][number];

function line(jobId: string, overrides: Partial<Line> = {}): Line {
  return {
    jobId,
    jobNumber: 70_101,
    siteName: 'Lot 214 Allambie Circuit',
    loadType: 'hand-load',
    areaM2: 300,
    measuredKg: null,
    imputedKg: 260,
    shareOfRemainder: 0.5,
    wholeLoad: false,
    ...overrides,
  };
}

async function tipOff(jobId: string, lines: Line[]) {
  await jobService.billFromTipOff({
    stops: [{ jobId, jobNumber: 70_101, chargedPerKg: true }],
    lines,
    actor: 'Troy Holm',
    at: AT,
  });
}

async function jobRow(jobId: string) {
  const row = await JobModel.findById(jobId).lean<{
    billedWeightKg: number | null;
    billedWeightSource: string | null;
    weighbridgeAt: Date | null;
    totalExGst: mongoose.Types.Decimal128;
    gst: mongoose.Types.Decimal128;
  }>();
  if (!row) throw new Error('job gone');
  return {
    kg: row.billedWeightKg,
    source: row.billedWeightSource,
    weighbridgeAt: row.weighbridgeAt,
    total: row.totalExGst.toString(),
    gst: row.gst.toString(),
  };
}

async function weightLine(chargeId: string) {
  const row = await JobChargeModel.findById(chargeId).lean();
  return { quantity: row?.quantity, amount: row?.amount.toString() };
}

describe('the weighbridge split on a hand load (rule 2)', () => {
  it('replaces the expected kg on the unsent invoice, and says so in red', async ({ skip }) => {
    if (!reachable) skip();
    const { jobId, weightChargeId } = await seedWeighedJob();
    billing.billApprovedCharges.mockResolvedValue(rebuilt());

    await tipOff(jobId, [line(jobId, { imputedKg: 260 })]);

    expect(await jobRow(jobId)).toMatchObject({
      kg: 260,
      source: 'weighbridge-split',
      total: '261.60',
      gst: '26.16',
    });
    expect((await jobRow(jobId)).weighbridgeAt).toEqual(AT);
    // 260 × $0.16, at the line's own rate.
    expect(await weightLine(weightChargeId)).toEqual({ quantity: 260, amount: '41.60' });
    expect(billing.billApprovedCharges).toHaveBeenCalledWith([jobId]);

    const event = await JobEventModel.findOne({ label: 'kg updated' }).lean();
    expect(event?.detail).toBe('200 kg → 260 kg — Weighbridge split (estimated)');

    expect(bells).toHaveLength(1);
    expect(bells[0]?.title).toBe('Job #70101 — kg updated from the weighbridge');
    expect(bells[0]?.body).toBe(
      'Its weighbridge split (estimated) is 260 kg. The invoice now bills 260 kg instead of 200 kg. That is far from the expected 200 kg. Check it before you send it.',
    );
    expect(billing.sendWeighedInvoice).toHaveBeenCalledWith(jobId);

    const job = await jobService.get(jobId, OFFICE);
    expect(job.weightBilling).toEqual({
      kg: 260,
      source: 'weighbridge-split',
      expectedKg: 200,
      estimated: true,
      bigDifference: true,
      waitingForWeighbridge: false,
      editable: true,
    });
  });

  it('bills the whole docket on a truck that carried only this job — actual (rule 3)', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const { jobId } = await seedWeighedJob();
    billing.billApprovedCharges.mockResolvedValue(rebuilt());

    await tipOff(jobId, [line(jobId, { imputedKg: 230, wholeLoad: true, shareOfRemainder: 1 })]);

    expect(await jobRow(jobId)).toMatchObject({ kg: 230, source: 'weighbridge' });
    expect(bells[0]?.body).toMatch(/^The weighbridge \(the only job on the truck\) says 230 kg\./);
    // 15%: not far enough to be red.
    expect(bells[0]?.body).not.toMatch(/far from/);
  });

  it('leaves a crane-weighed job on its crane kg', async ({ skip }) => {
    if (!reachable) skip();
    const { jobId } = await seedWeighedJob({
      loadType: 'bagged',
      recoveredWeightKg: 205,
      billedWeightKg: 205,
      billedWeightSource: 'crane-scale',
    });

    await tipOff(jobId, [line(jobId, { loadType: 'bagged', measuredKg: 205, imputedKg: null })]);

    expect(await jobRow(jobId)).toMatchObject({ kg: 205, source: 'crane-scale' });
    expect(bells).toHaveLength(0);
    expect(billing.billApprovedCharges).not.toHaveBeenCalled();
  });
});

describe('when the weighbridge cannot be used', () => {
  it('keeps the booked kg on a job with no m², and tells the office', async ({ skip }) => {
    if (!reachable) skip();
    const { jobId } = await seedWeighedJob();

    await tipOff(jobId, [
      line(jobId, { imputedKg: null, shareOfRemainder: null, keepsBookedKg: true }),
    ]);

    expect(await jobRow(jobId)).toMatchObject({ kg: 200, source: 'expected' });
    // Stamped all the same: it is no longer waiting for its truck.
    expect((await jobRow(jobId)).weighbridgeAt).toEqual(AT);
    expect(bells[0]?.title).toBe('Job #70101 — kg not changed by the weighbridge');
    expect(bells[0]?.body).toBe(
      'It has no m², so the weighbridge figure could not be shared to it. It stays on 200 kg. Check it before you send the invoice, and use Set kg if it needs changing.',
    );
    expect(billing.sendWeighedInvoice).not.toHaveBeenCalled();
  });

  it('does not trust a share when another job on the truck had no size', async ({ skip }) => {
    if (!reachable) skip();
    const { jobId } = await seedWeighedJob();
    const hookBin = new mongoose.Types.ObjectId().toHexString();

    await tipOff(jobId, [
      line(jobId, { imputedKg: 3400, shareOfRemainder: 1 }),
      line(hookBin, { jobNumber: 70_102, areaM2: 0, imputedKg: null, shareOfRemainder: null }),
    ]);

    expect(await jobRow(jobId)).toMatchObject({ kg: 200, source: 'expected' });
    expect(bells[0]?.body).toMatch(/can’t be trusted\. It stays on 200 kg\./);
  });

  it('never bills a share of 0 kg', async ({ skip }) => {
    if (!reachable) skip();
    const { jobId } = await seedWeighedJob();

    await tipOff(jobId, [line(jobId, { imputedKg: 0, shareOfRemainder: 0 })]);

    expect(await jobRow(jobId)).toMatchObject({ kg: 200, source: 'expected' });
    expect(bells[0]?.body).toMatch(/^Its share of the weighbridge came to 0 kg\./);
  });
});

describe('the office always wins (rule 6, safety rule c)', () => {
  it('sets the kg on an unsent invoice with Set kg, and a later docket does not move it', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const { jobId, weightChargeId } = await seedWeighedJob();
    billing.billApprovedCharges.mockResolvedValue(rebuilt());
    await tipOff(jobId, [line(jobId, { imputedKg: 260 })]);

    await jobService.setWeight(jobId, 240, OFFICE);
    expect(await jobRow(jobId)).toMatchObject({ kg: 240, source: 'office' });
    expect(await weightLine(weightChargeId)).toEqual({ quantity: 240, amount: '38.40' });

    // The driver corrects the docket afterwards.
    bells.length = 0;
    await tipOff(jobId, [line(jobId, { imputedKg: 280 })]);

    expect(await jobRow(jobId)).toMatchObject({ kg: 240, source: 'office' });
    expect(await weightLine(weightChargeId)).toEqual({ quantity: 240, amount: '38.40' });
    expect(bells[0]).toMatchObject({
      title: 'Job #70101 — your kg stays',
      body: 'Its weighbridge split (estimated) is 280 kg. You set 240 kg with Set kg, so that stays.',
    });
  });

  it('keeps Set kg before the pickup as the BOOKED kg, which the crane can still replace', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const { jobId } = await seedWeighedJob({
      status: 'booked',
      invoice: null,
      billedWeightKg: null,
      billedWeightSource: null,
    });
    const reprice = vi.spyOn(jobService, 'reprice').mockResolvedValue(null);

    await jobService.setWeight(jobId, 180, OFFICE);

    const row = await JobModel.findById(jobId).lean<{
      expectedWeightKg: number;
      billedWeightSource: string | null;
    }>();
    expect(row).toMatchObject({ expectedWeightKg: 180, billedWeightSource: null });
    reprice.mockRestore();
  });
});

describe('a sent invoice is locked (safety rule a)', () => {
  it('leaves the kg alone after Send, and tells the office the weighbridge differs', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const { jobId, weightChargeId } = await seedWeighedJob({ invoice: 'sent' });

    await tipOff(jobId, [line(jobId, { imputedKg: 260 })]);

    expect(await jobRow(jobId)).toMatchObject({ kg: 200, source: 'expected' });
    expect(await weightLine(weightChargeId)).toEqual({ quantity: 200, amount: '32.00' });
    expect(bells[0]).toMatchObject({
      title: 'Job #70101 — invoice already sent',
      body: 'Its weighbridge split (estimated) is 260 kg. Invoice PGE-104201 was already sent at 200 kg, so it was not changed. Fix it in Xero if it needs changing.',
    });

    await expect(jobService.setWeight(jobId, 240, OFFICE)).rejects.toMatchObject({
      status: 409,
      message: "Invoice PGE-104201 for job #70101 has been sent, so its kg can't change now",
    });
    expect((await jobService.get(jobId, OFFICE)).weightBilling?.editable).toBe(false);
  });
});

describe('when the invoice cannot follow', () => {
  it('puts the kg, the line and the price back, and says the figure was not applied', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const { jobId, weightChargeId } = await seedWeighedJob();
    // Billing did not rebuild it, and it is still a draft: refused.
    billing.billApprovedCharges.mockResolvedValue({
      invoices: [],
      awaitingJobCompletion: [],
      notInvoiced: [{ jobNumber: 70_101, reason: 'Billing said no' }],
    });

    await tipOff(jobId, [line(jobId, { imputedKg: 260 })]);

    expect(await jobRow(jobId)).toMatchObject({
      kg: 200,
      source: 'expected',
      total: '252.00',
      gst: '25.20',
    });
    expect(await weightLine(weightChargeId)).toEqual({ quantity: 200, amount: '32.00' });
    expect(bells[0]?.title).toBe('Job #70101 — weighbridge kg not applied');
    expect(await JobEventModel.countDocuments({ label: 'kg updated' })).toBe(0);
  });
});

describe('settling the kg at completion (rule 1)', () => {
  it('bills a bagged job on its crane-scale kg', async ({ skip }) => {
    if (!reachable) skip();
    const { jobId } = await seedWeighedJob({
      invoice: null,
      loadType: 'bagged',
      recoveredWeightKg: 205,
      billedWeightKg: null,
      billedWeightSource: null,
    });
    const reprice = vi
      .spyOn(jobService, 'reprice')
      .mockResolvedValue({ jobNumber: 70_101, previous: '252.00', next: '252.80' });

    await jobService.settleBilledWeight(jobId, 'Troy Holm');

    expect(await jobRow(jobId)).toMatchObject({ kg: 205, source: 'crane-scale' });
    expect(reprice).toHaveBeenCalledWith(jobId, RATE_CARD_ID.toHexString(), {
      actor: 'Troy Holm',
      reason: 'kg set to 205 — Crane scale',
    });
    reprice.mockRestore();
  });

  it('bills a hand load on its expected kg, without re-pricing or a timeline line', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const { jobId } = await seedWeighedJob({
      invoice: null,
      billedWeightKg: null,
      billedWeightSource: null,
    });
    const reprice = vi.spyOn(jobService, 'reprice');

    await jobService.settleBilledWeight(jobId, 'Troy Holm');

    expect(await jobRow(jobId)).toMatchObject({ kg: 200, source: 'expected' });
    expect(reprice).not.toHaveBeenCalled();
    expect(await JobEventModel.countDocuments({ label: 'kg updated' })).toBe(0);

    // Hand loaded, on a run, not yet tipped off: billed on its expected kg for now.
    const job = await jobService.get(jobId, OFFICE);
    expect(job.weightBilling).toMatchObject({ waitingForWeighbridge: true, estimated: false });
    reprice.mockRestore();
  });

  it('leaves an office kg alone', async ({ skip }) => {
    if (!reachable) skip();
    const { jobId } = await seedWeighedJob({
      invoice: null,
      loadType: 'bagged',
      recoveredWeightKg: 205,
      billedWeightKg: 190,
      billedWeightSource: 'office',
    });

    await jobService.settleBilledWeight(jobId, 'Troy Holm');

    expect(await jobRow(jobId)).toMatchObject({ kg: 190, source: 'office' });
  });
});
