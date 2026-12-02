import type { ChargeCode, Role } from '@plastago/shared';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountModel } from '../src/domains/accounts/account.model.js';
import { BrandModel } from '../src/domains/brands/brand.model.js';
import {
  InvoiceChangeModel,
  InvoiceLineModel,
  InvoiceModel,
} from '../src/domains/invoices/invoice.model.js';
import { JobChargeModel, JobEventModel, JobModel } from '../src/domains/jobs/job.model.js';
import { AdditionalServiceModel } from '../src/domains/settings/settings.model.js';

/**
 * The bin on the invoice page (Matthew, 1 Dec: "I can't delete charges… Add,
 * edit, delete charges manually if required would be one of the things…
 * Probably just needs a little bin icon next to it"), against a real Mongo.
 *
 * What is proven here: the invoice page offers the bin on exactly the charges
 * the job card would let the office remove — the same rule, read the same way
 * — and taking one off there does what the job card does: the charge goes,
 * the invoice is rebuilt without it (real billing, not a spy), the reason is
 * on the invoice's trail and the job's timeline, and the charge is put back
 * when the invoice cannot follow.
 */

// Bells are not under test; the office has nobody to ring here anyway.
vi.mock('../src/domains/notifications/notification.service.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/domains/notifications/notification.service.js')>();
  return {
    ...actual,
    notificationService: { ...actual.notificationService, notifyOffice: () => Promise.resolve() },
  };
});

const { invoiceService } = await import('../src/domains/invoices/invoice.service.js');
const { jobService } = await import('../src/domains/jobs/job.service.js');

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
// `dbName` wins over any database in the URI: this never touches a real one.
const TEST_DB = 'plastago_invoice_remove_charge_test';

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
const JOB_NUMBER = 70_201;
const INVOICE_NUMBER = 104_103;

function caller(roles: Role[], accountId: string | null = null) {
  return {
    userId: new mongoose.Types.ObjectId().toHexString(),
    name: 'Priya Raman',
    roles,
    accountId,
  };
}
const OFFICE = caller(['office-staff']);
const CUSTOMER = caller(['customer-administrator'], ACCOUNT_ID.toHexString());

const D = (value: string) => mongoose.Types.Decimal128.fromString(value);
const oid = (id: string) => new mongoose.Types.ObjectId(id);

beforeEach(async () => {
  if (!reachable) return;
  await Promise.all([
    AccountModel.deleteMany({}),
    JobModel.deleteMany({}),
    JobChargeModel.deleteMany({}),
    JobEventModel.deleteMany({}),
    InvoiceModel.deleteMany({}),
    InvoiceLineModel.deleteMany({}),
    InvoiceChangeModel.deleteMany({}),
    AdditionalServiceModel.deleteMany({}),
    BrandModel.deleteMany({}),
  ]);
  await BrandModel.collection.insertOne({
    _id: BRAND_ID,
    name: 'PlastaGo',
    invoicePrefix: 'PGE',
    active: true,
  });
  // No PO needed: everything bills on the one invoice.
  await AccountModel.collection.insertOne({
    _id: ACCOUNT_ID,
    code: 'CLA001',
    name: 'Clarendon Homes',
    brandId: BRAND_ID,
    rateCardId: new mongoose.Types.ObjectId(),
    accountType: 'builder',
    poPolicy: 'not-required',
    captureMode: 'portal',
    status: 'active',
    paymentTermsDays: 7,
    primaryZoneId: new mongoose.Types.ObjectId(),
    riskAssessmentRequired: false,
    preferredPickupWindow: null,
    notes: '',
    abn: '',
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
  });
  await AdditionalServiceModel.create([
    { code: 'fuel-levy', label: 'Fuel levy', kind: 'fixed', value: '30.00', requiresApproval: false },
    {
      code: 'fuel-levy-percent',
      label: 'Fuel levy (10%)',
      kind: 'percentage',
      value: '10',
      requiresApproval: false,
    },
  ]);
});

/** A finished job — through the raw collection, as the other job integration tests do. */
async function seedJob(status = 'completed'): Promise<string> {
  const _id = new mongoose.Types.ObjectId();
  await JobModel.collection.insertOne({
    _id,
    jobNumber: JOB_NUMBER,
    status,
    invoiceStatus: 'waiting-approval',
    brandId: BRAND_ID,
    accountId: ACCOUNT_ID,
    accountName: 'Clarendon Homes',
    builderName: 'Clarendon Homes',
    siteName: 'Lot 214 Allambie Circuit',
    suburb: 'Oran Park',
    zoneId: new mongoose.Types.ObjectId(),
    freightItemId: new mongoose.Types.ObjectId(),
    driverId: null,
    runId: null,
    bookedByUserId: null,
    poNumber: null,
    readyDate: '2026-12-01',
    // Priced per m² — so it has its m², or billing would hold it.
    expectedAreaM2: 823.41,
    totalExGst: D('351.75'),
    gst: D('35.18'),
    totalIncGst: D('386.93'),
    createdAt: new Date('2026-11-28T00:00:00.000Z'),
  });
  return _id.toHexString();
}

interface ChargeSeed {
  code: ChargeCode;
  description: string;
  quantity: number;
  unitRate: string;
  amount: string;
  source: 'office' | 'driver' | 'system';
  approvalState: 'not-required' | 'pending' | 'approved' | 'rejected';
  raisedBy?: string | null;
  addedOnInvoiceKind?: 'base' | null;
}

const SERVICE_FEE: ChargeSeed = {
  code: 'service-fee',
  description: 'Service fee — Sydney',
  quantity: 1,
  unitRate: '220.00',
  amount: '220.00',
  source: 'system',
  approvalState: 'not-required',
};
const AREA: ChargeSeed = {
  code: 'area-charge',
  description: 'Plasterboard recycling (per m²)',
  quantity: 823.41,
  unitRate: '0.16',
  amount: '131.75',
  source: 'system',
  approvalState: 'not-required',
};
/** The case from the 1 Dec meeting: the driver's charge, approved, on the unsent invoice. */
const CONTAMINATION: ChargeSeed = {
  code: 'contamination',
  description: 'Contamination charge',
  quantity: 1,
  unitRate: '90.00',
  amount: '90.00',
  source: 'driver',
  approvalState: 'approved',
  raisedBy: 'Troy Holm',
};
const OFFICE_LEVY: ChargeSeed = {
  code: 'fuel-levy',
  description: 'Fuel levy',
  quantity: 1,
  unitRate: '30.00',
  amount: '30.00',
  source: 'office',
  approvalState: 'not-required',
};
const PERCENT_LEVY: ChargeSeed = {
  code: 'fuel-levy-percent',
  description: 'Fuel levy (10%)',
  quantity: 1,
  unitRate: '35.18',
  amount: '35.18',
  source: 'office',
  approvalState: 'not-required',
};
/** Added on the invoice itself (16 Nov). */
const HAND_ADDED: ChargeSeed = {
  code: 'fuel-levy',
  description: 'Fuel levy',
  quantity: 2,
  unitRate: '30.00',
  amount: '60.00',
  source: 'office',
  approvalState: 'not-required',
  addedOnInvoiceKind: 'base',
};

let raisedAt = Date.parse('2026-12-01T00:00:00.000Z');

async function seedCharge(jobId: string, seed: ChargeSeed): Promise<string> {
  raisedAt += 1000;
  const created = await JobChargeModel.create({
    jobId: oid(jobId),
    code: seed.code,
    description: seed.description,
    quantity: seed.quantity,
    unitRate: D(seed.unitRate),
    amount: D(seed.amount),
    source: seed.source,
    approvalState: seed.approvalState,
    raisedBy: seed.raisedBy ?? null,
    // In order, so the rebuilt invoice keeps the lines where they were.
    raisedAt: new Date(raisedAt),
    photoCount: 0,
    note: null,
    addedOnInvoiceKind: seed.addedOnInvoiceKind ?? null,
    ...(seed.approvalState === 'approved'
      ? { decidedBy: 'Matt Browne', decisionNote: 'Photos show 3 bags of rubble' }
      : {}),
  });
  return created._id.toHexString();
}

/** The job's invoice, its lines built from these charges (plus, optionally, one typed in). */
async function seedInvoice(
  jobId: string,
  chargeIds: string[],
  options: { status?: 'draft' | 'sent'; typedLine?: boolean } = {},
): Promise<string> {
  const _id = new mongoose.Types.ObjectId();
  const charges = await JobChargeModel.find({ _id: { $in: chargeIds.map(oid) } })
    .sort({ raisedAt: 1 })
    .lean();
  const cents =
    charges.reduce((total, charge) => total + Math.round(Number(charge.amount.toString()) * 100), 0) +
    (options.typedLine ? 10_000 : 0);
  const gst = Math.round(cents / 10);
  const sent = options.status === 'sent';
  await InvoiceModel.collection.insertOne({
    _id,
    invoiceNumber: INVOICE_NUMBER,
    kind: 'base',
    status: options.status ?? 'draft',
    accountId: ACCOUNT_ID,
    accountName: 'Clarendon Homes',
    brandId: BRAND_ID,
    jobId: oid(jobId),
    jobNumber: JOB_NUMBER,
    poNumber: null,
    issuedOn: '2026-12-01',
    dueOn: '2026-12-08',
    paymentTermsDays: 7,
    sentAt: sent ? new Date('2026-12-01T01:00:00Z') : null,
    xeroInvoiceId: null,
    xeroState: 'not-synced',
    templateName: 'Standard',
    notes: '',
    subtotalExGst: D((cents / 100).toFixed(2)),
    gst: D((gst / 100).toFixed(2)),
    totalIncGst: D(((cents + gst) / 100).toFixed(2)),
  });
  await InvoiceLineModel.collection.insertMany([
    ...charges.map((charge, position) => ({
      invoiceId: _id,
      sourceChargeId: charge._id,
      description: charge.description,
      quantity: charge.quantity,
      unitRate: charge.unitRate,
      amount: charge.amount,
      raisedBy: charge.raisedBy ?? null,
      position,
    })),
    ...(options.typedLine
      ? [
          {
            invoiceId: _id,
            sourceChargeId: null,
            description: 'Imported from TransVirtual',
            quantity: 1,
            unitRate: D('100.00'),
            amount: D('100.00'),
            raisedBy: null,
            position: 99,
          },
        ]
      : []),
  ]);
  await JobModel.collection.updateOne(
    { _id: oid(jobId) },
    { $set: { invoiceNumber: INVOICE_NUMBER, invoiceStatus: sent ? 'invoiced' : 'waiting-approval' } },
  );
  return _id.toHexString();
}

/** One line of the invoice, as the office's read gives it. */
async function lineOf(invoiceId: string, description: string) {
  const invoice = await invoiceService.get(invoiceId, OFFICE);
  const line = invoice.lines.find((candidate) => candidate.description === description);
  if (!line) throw new Error(`no line "${description}"`);
  return line;
}

async function removable(invoiceId: string, who = OFFICE) {
  return (await invoiceService.get(invoiceId, who)).lines.map((line) => line.removable);
}

async function events(jobId: string) {
  return JobEventModel.find({ jobId: oid(jobId) }).sort({ at: 1 }).lean();
}

describe('the bin on an unsent invoice (Matthew, 1 Dec)', () => {
  it('shows on the driver’s approved charge, and taking it off does what the job card does', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const fee = await seedCharge(jobId, SERVICE_FEE);
    const area = await seedCharge(jobId, AREA);
    const contamination = await seedCharge(jobId, CONTAMINATION);
    const invoiceId = await seedInvoice(jobId, [fee, area, contamination]);

    const before = await invoiceService.get(invoiceId, OFFICE);
    expect(before.totalIncGst).toBe('485.93');
    // The rate-card lines stay without one — Set m² and the rate card change those.
    expect(before.lines.map((line) => line.removable)).toEqual([false, false, true]);

    const line = await lineOf(invoiceId, 'Contamination charge');
    const after = await invoiceService.removeLine(
      invoiceId,
      line.id,
      { reason: 'Photos show a clean load' },
      OFFICE,
    );

    // Rebuilt without it, by the real billing — a lower total, to the cent.
    expect(after.lines.map((row) => row.description)).toEqual([
      'Service fee — Sydney',
      'Plasterboard recycling (per m²)',
    ]);
    expect(after).toMatchObject({ subtotalExGst: '351.75', gst: '35.18', totalIncGst: '386.93' });
    expect(await InvoiceModel.findById(invoiceId).lean()).toMatchObject({ status: 'draft' });
    // Off the job too, so nothing bills it again.
    expect(await JobChargeModel.findById(contamination).lean()).toBeNull();

    // The invoice's own trail…
    expect(after.changes).toHaveLength(1);
    expect(after.changes[0]).toMatchObject({
      action: 'line-removed',
      description: 'Contamination charge',
      before: { quantity: 1, unitRate: '90.00', amount: '90.00' },
      after: null,
      reason: 'Photos show a clean load',
      by: 'Priya Raman',
    });
    // …and the job's timeline, worded as the job card words it.
    const removed = (await events(jobId)).filter((entry) => entry.label === 'Charge removed');
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({
      actor: 'Priya Raman',
      detail:
        'Contamination charge (1 × $90.00 = $90.00) taken off. Invoice PGE-104103 updated to match. Why: Photos show a clean load',
    });

    // The job page says the same.
    const job = await jobService.get(jobId, OFFICE);
    expect(job.charges.map((charge) => charge.code)).toEqual(['service-fee', 'area-charge']);
  });

  it('still takes a charge added on the invoice off its own way (16 Nov)', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const fee = await seedCharge(jobId, SERVICE_FEE);
    const area = await seedCharge(jobId, AREA);
    const added = await seedCharge(jobId, HAND_ADDED);
    const invoiceId = await seedInvoice(jobId, [fee, area, added]);
    expect(await removable(invoiceId)).toEqual([false, false, true]);

    const after = await invoiceService.removeLine(
      invoiceId,
      (await lineOf(invoiceId, 'Fuel levy')).id,
      { reason: 'Added by mistake' },
      OFFICE,
    );

    expect(after.totalIncGst).toBe('386.93');
    expect(await JobChargeModel.findById(added).lean()).toBeNull();
    expect(after.changes[0]).toMatchObject({ action: 'line-removed', reason: 'Added by mistake' });
    expect((await events(jobId)).map((entry) => entry.label)).toContain('Invoice changed');
  });

  it('refuses a charge that changed since its line was built, rather than take it off unseen', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const fee = await seedCharge(jobId, SERVICE_FEE);
    const contamination = await seedCharge(jobId, CONTAMINATION);
    const invoiceId = await seedInvoice(jobId, [fee, contamination]);
    const line = await lineOf(invoiceId, 'Contamination charge');
    await JobChargeModel.updateOne(
      { _id: oid(contamination) },
      { $set: { quantity: 2, amount: D('180.00') } },
    );

    await expect(
      invoiceService.removeLine(invoiceId, line.id, { reason: 'Clean load' }, OFFICE),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining(
        'Somebody changed this charge a moment ago — it is now 2 × $90.00 = $180.00',
      ) as unknown,
    });
    expect(await JobChargeModel.findById(contamination).lean()).not.toBeNull();
  });

  it('puts the charge back when the invoice cannot follow', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const fee = await seedCharge(jobId, SERVICE_FEE);
    const contamination = await seedCharge(jobId, CONTAMINATION);
    const invoiceId = await seedInvoice(jobId, [fee, contamination]);
    const line = await lineOf(invoiceId, 'Contamination charge');
    // Billing will refuse: the account behind the job is gone.
    await AccountModel.deleteMany({});

    await expect(
      invoiceService.removeLine(invoiceId, line.id, { reason: 'Clean load' }, OFFICE),
    ).rejects.toMatchObject({
      status: 409,
      message:
        'Invoice PGE-104103 could not be brought up to date, so nothing was changed — The account behind this job no longer exists. Reload the job and try again.',
    });

    // Exactly as it was — same id, same approval record.
    expect(await JobChargeModel.findById(contamination).lean()).toMatchObject({
      code: 'contamination',
      approvalState: 'approved',
      decidedBy: 'Matt Browne',
    });
    expect(await InvoiceLineModel.countDocuments({ invoiceId: oid(invoiceId) })).toBe(2);
    expect(await InvoiceChangeModel.countDocuments({ invoiceId: oid(invoiceId) })).toBe(0);
    expect((await events(jobId)).map((entry) => entry.label)).not.toContain('Charge removed');
  });
});

describe('where there is no bin, the line is refused in the job card’s words', () => {
  it('a rate-card line', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const fee = await seedCharge(jobId, SERVICE_FEE);
    const area = await seedCharge(jobId, AREA);
    const levy = await seedCharge(jobId, OFFICE_LEVY);
    const invoiceId = await seedInvoice(jobId, [fee, area, levy]);
    expect(await removable(invoiceId)).toEqual([false, false, true]);

    for (const [description, words] of [
      ['Service fee — Sydney', 'Comes with the job’s rate card'],
      ['Plasterboard recycling (per m²)', 'change it with Set m²'],
    ] as const) {
      await expect(
        invoiceService.removeLine(
          invoiceId,
          (await lineOf(invoiceId, description)).id,
          { reason: 'Trying it' },
          OFFICE,
        ),
      ).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining(words) as unknown,
      });
    }
    expect(await JobChargeModel.countDocuments({ jobId: oid(jobId) })).toBe(3);
    expect(await InvoiceChangeModel.countDocuments({})).toBe(0);
  });

  it('a sent invoice', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const fee = await seedCharge(jobId, SERVICE_FEE);
    const contamination = await seedCharge(jobId, CONTAMINATION);
    const invoiceId = await seedInvoice(jobId, [fee, contamination], { status: 'sent' });

    expect(await invoiceService.get(invoiceId, OFFICE)).toMatchObject({ editable: false });
    expect(await removable(invoiceId)).toEqual([false, false]);
    const line = await lineOf(invoiceId, 'Contamination charge');
    await expect(
      invoiceService.removeLine(invoiceId, line.id, { reason: 'Clean load' }, OFFICE),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('This invoice has been sent') as unknown,
    });
    expect(await JobChargeModel.findById(contamination).lean()).not.toBeNull();
  });

  it('an invoice with a line typed in by hand — a rebuild would drop it', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const fee = await seedCharge(jobId, SERVICE_FEE);
    const contamination = await seedCharge(jobId, CONTAMINATION);
    const invoiceId = await seedInvoice(jobId, [fee, contamination], { typedLine: true });
    expect(await removable(invoiceId)).toEqual([false, false, false]);

    await expect(
      invoiceService.removeLine(
        invoiceId,
        (await lineOf(invoiceId, 'Contamination charge')).id,
        { reason: 'Clean load' },
        OFFICE,
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('has lines typed in by hand') as unknown,
    });
    await expect(
      invoiceService.removeLine(
        invoiceId,
        (await lineOf(invoiceId, 'Imported from TransVirtual')).id,
        { reason: 'Old line' },
        OFFICE,
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('This line was typed in') as unknown,
    });
    expect(await InvoiceLineModel.countDocuments({ invoiceId: oid(invoiceId) })).toBe(3);
  });

  it('the only line on the invoice', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const contamination = await seedCharge(jobId, CONTAMINATION);
    const invoiceId = await seedInvoice(jobId, [contamination]);
    expect(await removable(invoiceId)).toEqual([false]);

    await expect(
      invoiceService.removeLine(
        invoiceId,
        (await lineOf(invoiceId, 'Contamination charge')).id,
        { reason: 'Clean load' },
        OFFICE,
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('only line on invoice PGE-104103') as unknown,
    });
    expect(await JobChargeModel.findById(contamination).lean()).not.toBeNull();
  });

  it('a customer sees no bin, and may not take anything off', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const fee = await seedCharge(jobId, SERVICE_FEE);
    const contamination = await seedCharge(jobId, CONTAMINATION);
    const invoiceId = await seedInvoice(jobId, [fee, contamination]);
    expect(await removable(invoiceId)).toEqual([false, true]);

    expect(await removable(invoiceId, CUSTOMER)).toEqual([false, false]);
    await expect(
      invoiceService.removeLine(
        invoiceId,
        (await lineOf(invoiceId, 'Contamination charge')).id,
        { reason: 'Not ours' },
        CUSTOMER,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

/*
 * The point of the change: the invoice page and the job card answer "may this
 * come off?" the same way, line for line, whatever the state.
 */
describe('the invoice page and the job card agree on every line', () => {
  it.each([
    {
      state: 'a mixed unsent invoice',
      seeds: [SERVICE_FEE, AREA, CONTAMINATION, OFFICE_LEVY, PERCENT_LEVY, HAND_ADDED],
      expected: [false, false, true, true, true, true],
    },
    { state: 'its only line', seeds: [CONTAMINATION], expected: [false] },
    {
      state: 'a sent invoice',
      seeds: [SERVICE_FEE, CONTAMINATION, OFFICE_LEVY],
      status: 'sent' as const,
      expected: [false, false, false],
    },
    {
      state: 'a cancelled job',
      seeds: [SERVICE_FEE, CONTAMINATION, OFFICE_LEVY],
      jobStatus: 'cancelled',
      expected: [false, false, false],
    },
    {
      state: 'a line typed in by hand',
      seeds: [SERVICE_FEE, CONTAMINATION, OFFICE_LEVY],
      typedLine: true,
      expected: [false, false, false, false],
    },
  ])('$state', async ({ seeds, expected, status, jobStatus, typedLine }) => {
    if (!reachable) return;
    const jobId = await seedJob(jobStatus);
    const chargeIds: string[] = [];
    for (const seed of seeds) chargeIds.push(await seedCharge(jobId, seed));
    const invoiceId = await seedInvoice(jobId, chargeIds, { status, typedLine });

    const invoice = await invoiceService.get(invoiceId, OFFICE);
    const job = await jobService.get(jobId, OFFICE);
    const behind = new Map(
      (await InvoiceLineModel.find({ invoiceId: oid(invoiceId) }).lean()).map((line) => [
        line._id.toHexString(),
        line.sourceChargeId ? line.sourceChargeId.toHexString() : null,
      ]),
    );

    const onJobCard = invoice.lines.map((line) => {
      const chargeId = behind.get(line.id) ?? null;
      return chargeId === null
        ? false
        : (job.charges.find((charge) => charge.id === chargeId)?.changes.remove ?? false);
    });
    expect(invoice.lines.map((line) => line.removable)).toEqual(onJobCard);
    expect(onJobCard).toEqual(expected);
  });
});
