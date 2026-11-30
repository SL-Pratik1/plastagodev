import type { ChargeCode, Role } from '@plastago/shared';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrandModel } from '../src/domains/brands/brand.model.js';
import {
  InvoiceChangeModel,
  InvoiceLineModel,
  InvoiceModel,
} from '../src/domains/invoices/invoice.model.js';
import { JobChargeModel, JobEventModel, JobModel } from '../src/domains/jobs/job.model.js';
import { AdditionalServiceModel } from '../src/domains/settings/settings.model.js';

/**
 * Editing and removing a charge on the job card (Matt, 27 Nov), against a real
 * Mongo: the guarded writes, the timeline, the invoice's own trail, and the
 * charge put back when its unsent invoice cannot follow.
 *
 * Billing itself is a spy. Rebuilding an invoice from a job's charges is the
 * invoices domain's work and is tested there; what is tested HERE is that a
 * change asks for it, believes only a rebuilt invoice, and undoes itself when
 * the invoice did not move. The rebuild end to end is in the browser QA.
 */

const billing = vi.hoisted(() => ({ billApprovedCharges: vi.fn() }));

vi.mock('../src/domains/invoices/invoice.service.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/domains/invoices/invoice.service.js')>();
  return { ...actual, invoiceService: { ...actual.invoiceService, ...billing } };
});

const { jobService, reworkPercentageCharges } = await import('../src/domains/jobs/job.service.js');
const { jobRepository } = await import('../src/domains/jobs/job.repository.js');
const { portalRepository } = await import('../src/domains/portal/portal.repository.js');

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
// `dbName` wins over any database in the URI: this never touches a real one.
const TEST_DB = 'plastago_charge_change_test';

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

function caller(roles: Role[], accountId: string | null = null) {
  return {
    userId: new mongoose.Types.ObjectId().toHexString(),
    name: 'Priya Raman',
    roles,
    accountId,
  };
}
const OFFICE = caller(['office-staff']);

beforeEach(async () => {
  if (!reachable) return;
  billing.billApprovedCharges.mockReset();
  await Promise.all([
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
  await AdditionalServiceModel.create([
    {
      code: 'fuel-levy',
      label: 'Fuel levy',
      kind: 'fixed',
      value: '30.00',
      requiresApproval: false,
    },
    {
      code: 'fuel-levy-percent',
      label: 'Fuel levy (10%)',
      kind: 'percentage',
      value: '10',
      requiresApproval: false,
    },
  ]);
});

const D = (value: string) => mongoose.Types.Decimal128.fromString(value);

/**
 * A job — through the raw collection, as the other job integration tests do:
 * a `Job` has dozens of required paths and these tests assert on its charges.
 */
async function seedJob(
  options: { status?: string; totalExGst?: string; jobNumber?: number } = {},
): Promise<string> {
  const _id = new mongoose.Types.ObjectId();
  await JobModel.collection.insertOne({
    _id,
    jobNumber: options.jobNumber ?? 70_001,
    status: options.status ?? 'booked',
    invoiceStatus: 'not-invoiced',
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
    readyDate: '2026-11-27',
    totalExGst: D(options.totalExGst ?? '600.00'),
    gst: D('60.00'),
    totalIncGst: D('660.00'),
  });
  return _id.toHexString();
}

async function seedCharge(
  jobId: string,
  options: {
    code?: ChargeCode;
    description?: string;
    quantity?: number;
    unitRate?: string;
    amount?: string;
    source?: 'office' | 'driver' | 'system';
    approvalState?: 'not-required' | 'pending' | 'approved' | 'rejected';
    addedOnInvoiceKind?: 'base' | null;
  } = {},
): Promise<string> {
  const created = await JobChargeModel.create({
    jobId: new mongoose.Types.ObjectId(jobId),
    code: options.code ?? 'fuel-levy',
    description: options.description ?? 'Fuel levy',
    quantity: options.quantity ?? 2,
    unitRate: D(options.unitRate ?? '30.00'),
    amount: D(options.amount ?? '60.00'),
    source: options.source ?? 'office',
    approvalState: options.approvalState ?? 'not-required',
    raisedBy: 'Priya Raman',
    raisedAt: new Date(),
    photoCount: 0,
    note: null,
    addedOnInvoiceKind: options.addedOnInvoiceKind ?? null,
  });
  return created._id.toHexString();
}

/** An invoice carrying these charges as its lines. */
async function seedInvoice(
  jobId: string,
  chargeIds: string[],
  options: {
    status?: string;
    sentAt?: Date | null;
    xeroInvoiceId?: string | null;
    number?: number;
  } = {},
): Promise<string> {
  const _id = new mongoose.Types.ObjectId();
  await InvoiceModel.collection.insertOne({
    _id,
    invoiceNumber: options.number ?? 104_103,
    kind: 'base',
    status: options.status ?? 'draft',
    accountId: ACCOUNT_ID,
    accountName: 'Clarendon Homes',
    brandId: BRAND_ID,
    jobId: new mongoose.Types.ObjectId(jobId),
    jobNumber: 70_001,
    poNumber: null,
    sentAt: options.sentAt ?? null,
    xeroInvoiceId: options.xeroInvoiceId ?? null,
    subtotalExGst: D('0.00'),
    gst: D('0.00'),
    totalIncGst: D('0.00'),
  });
  const charges = await JobChargeModel.find({
    _id: { $in: chargeIds.map((id) => new mongoose.Types.ObjectId(id)) },
  }).lean();
  if (charges.length === 0) return _id.toHexString();
  await InvoiceLineModel.collection.insertMany(
    charges.map((charge, position) => ({
      invoiceId: _id,
      sourceChargeId: charge._id,
      description: charge.description,
      quantity: charge.quantity,
      unitRate: charge.unitRate,
      amount: charge.amount,
      raisedBy: null,
      position,
    })),
  );
  return _id.toHexString();
}

async function chargeRow(id: string) {
  return JobChargeModel.findById(id).lean();
}

async function events(jobId: string) {
  return JobEventModel.find({ jobId: new mongoose.Types.ObjectId(jobId) })
    .sort({ at: 1 })
    .lean();
}

/** What billing says when it rebuilt the invoice. */
function rebuilt(invoiceNumber = 104_103) {
  return {
    invoices: [
      { invoiceNumber, jobNumber: 70_001, kind: 'base', status: 'draft', change: 'updated' },
    ],
    awaitingJobCompletion: [],
    notInvoiced: [],
  };
}

const WAS = { quantity: 2, amount: '60.00' };

describe('changing a quantity on an open job', () => {
  it('re-prices at the charge’s own rate and says so on the timeline', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const chargeId = await seedCharge(jobId);

    const result = await jobService.changeCharge(
      jobId,
      chargeId,
      { quantity: 3, reason: 'Typed 2, meant 3', was: WAS },
      OFFICE,
    );

    expect(result).toEqual({
      jobNumber: 70_001,
      description: 'Fuel levy',
      before: { quantity: 2, unitRate: '30.00', amount: '60.00' },
      after: { quantity: 3, unitRate: '30.00', amount: '90.00' },
      invoiceLabel: null,
    });
    const stored = await chargeRow(chargeId);
    expect(stored?.quantity).toBe(3);
    expect(stored?.amount.toString()).toBe('90.00');
    expect(stored?.unitRate.toString()).toBe('30.00');

    const [entry] = await events(jobId);
    expect(entry?.label).toBe('Charge changed');
    expect(entry?.actor).toBe('Priya Raman');
    expect(entry?.detail).toBe(
      'Fuel levy: 2 × $30.00 = $60.00 → 3 × $30.00 = $90.00. Why: Typed 2, meant 3',
    );
    // Nothing invoiced, so nothing to rebuild.
    expect(billing.billApprovedCharges).not.toHaveBeenCalled();
  });

  it('keeps a rate’s four places', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const chargeId = await seedCharge(jobId, {
      code: 'out-of-area',
      description: 'Out of area — 12 km',
      source: 'system',
      quantity: 12,
      unitRate: '2.1625',
      amount: '25.95',
    });

    const result = await jobService.changeCharge(
      jobId,
      chargeId,
      { quantity: 12.5, reason: 'Google’s km were short', was: { quantity: 12, amount: '25.95' } },
      OFFICE,
    );
    // 2.1625 × 12.5 = 27.03125 → 27.03
    expect(result.after).toEqual({ quantity: 12.5, unitRate: '2.1625', amount: '27.03' });
  });

  it.each([
    [0, 'More than 0 — to take the charge off, use Delete'],
    [2.5, 'A whole number — this charge is counted'],
    [1000, 'That is too many — at most 999'],
    [2, 'It is already 2 — change the number, or cancel'],
  ])('refuses %s with the field named', async (quantity, message) => {
    if (!reachable) return;
    const jobId = await seedJob();
    const chargeId = await seedCharge(jobId);
    await expect(
      jobService.changeCharge(jobId, chargeId, { quantity, reason: 'Typed it', was: WAS }, OFFICE),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'quantity', message }] });
    expect((await chargeRow(chargeId))?.quantity).toBe(2);
    expect(await events(jobId)).toHaveLength(0);
  });

  it('refuses a km figure with three decimals', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const chargeId = await seedCharge(jobId, {
      code: 'out-of-area',
      source: 'system',
      quantity: 12,
    });
    await expect(
      jobService.changeCharge(
        jobId,
        chargeId,
        { quantity: 12.555, reason: 'Measured it', was: { quantity: 12, amount: '60.00' } },
        OFFICE,
      ),
    ).rejects.toMatchObject({ status: 422, message: 'At most two decimals' });
  });
});

describe('removing a charge', () => {
  it('takes it off the job and says so on the timeline', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const chargeId = await seedCharge(jobId);

    const result = await jobService.removeCharge(
      jobId,
      chargeId,
      { reason: 'Added to the wrong job', was: WAS },
      OFFICE,
    );

    expect(result.after).toBeNull();
    expect(await chargeRow(chargeId)).toBeNull();
    const [entry] = await events(jobId);
    expect(entry?.label).toBe('Charge removed');
    expect(entry?.detail).toBe(
      'Fuel levy (2 × $30.00 = $60.00) taken off. Why: Added to the wrong job',
    );
  });

  it('a second remove is told it has already gone', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const chargeId = await seedCharge(jobId);
    await jobService.removeCharge(jobId, chargeId, { reason: 'Duplicate', was: WAS }, OFFICE);

    await expect(
      jobService.removeCharge(jobId, chargeId, { reason: 'Duplicate', was: WAS }, OFFICE),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      jobService.changeCharge(jobId, chargeId, { quantity: 3, reason: 'Fix', was: WAS }, OFFICE),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe('a percentage charge', () => {
  it('is recalculated from the job’s price, not given a quantity', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob({ totalExGst: '600.00' });
    // Priced when the job was $500.
    const chargeId = await seedCharge(jobId, {
      code: 'fuel-levy-percent',
      description: 'Fuel levy (10%)',
      quantity: 1,
      unitRate: '50.00',
      amount: '50.00',
    });

    const result = await jobService.changeCharge(
      jobId,
      chargeId,
      { reason: 'Job was re-priced', was: { quantity: 1, amount: '50.00' } },
      OFFICE,
    );
    expect(result.after).toEqual({ quantity: 1, unitRate: '60.00', amount: '60.00' });

    // Again: nothing to do.
    await expect(
      jobService.changeCharge(
        jobId,
        chargeId,
        { reason: 'Again', was: { quantity: 1, amount: '60.00' } },
        OFFICE,
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: 'Already up to date — $60.00 on the job’s price of $600.00 ex GST',
    });
  });

  it('moves with the job when the job is re-priced (Set m² and friends)', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob({ totalExGst: '600.00' });
    const levy = await seedCharge(jobId, {
      code: 'fuel-levy-percent',
      description: 'Fuel levy (10%)',
      quantity: 1,
      unitRate: '60.00',
      amount: '60.00',
    });
    const rejected = await seedCharge(jobId, {
      code: 'fuel-levy-percent',
      description: 'Fuel levy (10%)',
      quantity: 1,
      unitRate: '60.00',
      amount: '60.00',
      approvalState: 'rejected',
    });
    const fixed = await seedCharge(jobId);

    await reworkPercentageCharges(jobId, '800.00', 'Priya Raman');

    expect((await chargeRow(levy))?.amount.toString()).toBe('80.00');
    // A rejected one stays a record, and a fixed one has nothing to do with the price.
    expect((await chargeRow(rejected))?.amount.toString()).toBe('60.00');
    expect((await chargeRow(fixed))?.amount.toString()).toBe('60.00');
    const [entry] = await events(jobId);
    expect(entry?.label).toBe('Charge recalculated');
    expect(entry?.detail).toBe(
      'Fuel levy (10%): $60.00 → $80.00 — re-worked on the job’s new price of $800.00 ex GST',
    );
  });
});

describe('a charge on an unsent invoice', () => {
  it('changes, and the invoice is rebuilt and records why', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob({ status: 'completed' });
    const chargeId = await seedCharge(jobId);
    const other = await seedCharge(jobId, { code: 'out-of-area', source: 'system' });
    const invoiceId = await seedInvoice(jobId, [chargeId, other]);
    billing.billApprovedCharges.mockResolvedValue(rebuilt());

    const result = await jobService.changeCharge(
      jobId,
      chargeId,
      { quantity: 3, reason: 'Typed 2, meant 3', was: WAS },
      OFFICE,
    );

    expect(result.invoiceLabel).toBe('PGE-104103');
    expect(billing.billApprovedCharges).toHaveBeenCalledWith([jobId]);
    const [change] = await InvoiceChangeModel.find({
      invoiceId: new mongoose.Types.ObjectId(invoiceId),
    }).lean();
    expect(change).toMatchObject({
      action: 'line-changed',
      description: 'Fuel levy',
      beforeQuantity: 2,
      afterQuantity: 3,
      reason: 'Typed 2, meant 3',
      by: 'Priya Raman',
    });
    expect(change?.afterAmount?.toString()).toBe('90.00');
    const [entry] = await events(jobId);
    expect(entry?.detail).toContain('Invoice PGE-104103 updated to match.');
  });

  it('an awaiting-PO invoice is unsent too', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob({ status: 'completed' });
    const chargeId = await seedCharge(jobId);
    const other = await seedCharge(jobId, { code: 'out-of-area', source: 'system' });
    await seedInvoice(jobId, [chargeId, other], { status: 'awaiting-po' });
    billing.billApprovedCharges.mockResolvedValue(rebuilt());

    await expect(
      jobService.removeCharge(jobId, chargeId, { reason: 'Not ordered', was: WAS }, OFFICE),
    ).resolves.toMatchObject({ invoiceLabel: 'PGE-104103', after: null });
    expect(await chargeRow(chargeId)).toBeNull();
  });

  it('puts the charge back when the invoice could not follow', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob({ status: 'completed' });
    const chargeId = await seedCharge(jobId);
    const other = await seedCharge(jobId, { code: 'out-of-area', source: 'system' });
    const invoiceId = await seedInvoice(jobId, [chargeId, other]);
    billing.billApprovedCharges.mockResolvedValue({
      invoices: [],
      awaitingJobCompletion: [],
      notInvoiced: [{ jobNumber: 70_001, reason: 'The account behind this job no longer exists' }],
    });

    await expect(
      jobService.changeCharge(jobId, chargeId, { quantity: 3, reason: 'Fix', was: WAS }, OFFICE),
    ).rejects.toMatchObject({
      status: 409,
      message:
        'Invoice PGE-104103 could not be brought up to date, so nothing was changed — The account behind this job no longer exists. Reload the job and try again.',
    });

    const stored = await chargeRow(chargeId);
    expect(stored?.quantity).toBe(2);
    expect(stored?.amount.toString()).toBe('60.00');
    // Rebuild, then the re-sync after putting it back.
    expect(billing.billApprovedCharges).toHaveBeenCalledTimes(2);
    expect(await InvoiceChangeModel.countDocuments({ invoiceId })).toBe(0);
    expect(await events(jobId)).toHaveLength(0);
  });

  it('puts a removed charge back exactly — same id, same approval record', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob({ status: 'completed' });
    const chargeId = await seedCharge(jobId, {
      code: 'extra-bags',
      description: 'Extra bags',
      source: 'driver',
      approvalState: 'approved',
    });
    await JobChargeModel.updateOne(
      { _id: chargeId },
      { $set: { decidedBy: 'Matt Browne', decisionNote: 'Photos show 2 extra' } },
    );
    const other = await seedCharge(jobId, { code: 'out-of-area', source: 'system' });
    const invoiceId = await seedInvoice(jobId, [chargeId, other]);
    // Sent in the moment between the read and the rebuild.
    billing.billApprovedCharges.mockImplementation(async () => {
      await InvoiceModel.updateOne({ _id: invoiceId }, { $set: { status: 'sent' } });
      return { invoices: [], awaitingJobCompletion: [], notInvoiced: [] };
    });

    await expect(
      jobService.removeCharge(jobId, chargeId, { reason: 'Not ordered', was: WAS }, OFFICE),
    ).rejects.toMatchObject({
      status: 409,
      message:
        'Invoice PGE-104103 was sent while you were changing it, so nothing was changed. Reload the job.',
    });

    const back = await chargeRow(chargeId);
    expect(back).toMatchObject({
      code: 'extra-bags',
      approvalState: 'approved',
      decidedBy: 'Matt Browne',
      decisionNote: 'Photos show 2 extra',
    });
  });

  it('an invoice with a typed-in line is not rebuilt — the typed line would be lost', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const jobId = await seedJob({ status: 'completed' });
    const chargeId = await seedCharge(jobId);
    const invoiceId = await seedInvoice(jobId, [chargeId]);
    await InvoiceLineModel.collection.insertOne({
      invoiceId: new mongoose.Types.ObjectId(invoiceId),
      sourceChargeId: null,
      description: 'Imported from TransVirtual',
      quantity: 1,
      unitRate: D('100.00'),
      amount: D('100.00'),
      raisedBy: null,
      position: 9,
    });

    await expect(
      jobService.changeCharge(jobId, chargeId, { quantity: 3, reason: 'Fix', was: WAS }, OFFICE),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('has lines typed in by hand') as unknown,
    });
    expect(billing.billApprovedCharges).not.toHaveBeenCalled();
    expect((await chargeRow(chargeId))?.quantity).toBe(2);
  });

  it('on no invoice, but the job’s sent invoice was typed in: locked, and the read says so', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const jobId = await seedJob({ status: 'completed' });
    const chargeId = await seedCharge(jobId);
    // An imported / demo invoice: its line names no charge.
    const invoiceId = await seedInvoice(jobId, [], { status: 'sent', sentAt: new Date() });
    await InvoiceLineModel.collection.insertOne({
      invoiceId: new mongoose.Types.ObjectId(invoiceId),
      sourceChargeId: null,
      description: 'Collection service fee',
      quantity: 1,
      unitRate: D('60.00'),
      amount: D('60.00'),
      raisedBy: null,
      position: 0,
    });

    await expect(
      jobService.removeCharge(jobId, chargeId, { reason: 'Fix', was: WAS }, OFFICE),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining(
        'was typed in by hand, not built from its charges',
      ) as unknown,
    });
    expect(await chargeRow(chargeId)).not.toBeNull();
  });

  it('the only line on it may change, but not come off', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob({ status: 'completed' });
    const chargeId = await seedCharge(jobId);
    await seedInvoice(jobId, [chargeId]);

    await expect(
      jobService.removeCharge(jobId, chargeId, { reason: 'Wrong', was: WAS }, OFFICE),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('only line on invoice PGE-104103') as unknown,
    });
    expect(await chargeRow(chargeId)).not.toBeNull();
    expect(billing.billApprovedCharges).not.toHaveBeenCalled();
  });
});

describe('a charge on a SENT invoice', () => {
  it('refuses both, naming the invoice and what to do instead', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob({ status: 'completed' });
    const chargeId = await seedCharge(jobId);
    const other = await seedCharge(jobId, { code: 'out-of-area', source: 'system' });
    await seedInvoice(jobId, [chargeId, other], {
      status: 'sent',
      sentAt: new Date('2026-11-26T02:00:00Z'),
    });

    const expected =
      'On invoice PGE-104103, which has been sent (26 Nov 2026), so it can’t change. ' +
      'Correct it in Xero with a credit note, or add a new charge for anything still owed.';
    await expect(
      jobService.changeCharge(jobId, chargeId, { quantity: 3, reason: 'Fix', was: WAS }, OFFICE),
    ).rejects.toMatchObject({ status: 409, message: expected });
    await expect(
      jobService.removeCharge(jobId, chargeId, { reason: 'Fix', was: WAS }, OFFICE),
    ).rejects.toMatchObject({ status: 409, message: expected });

    const stored = await chargeRow(chargeId);
    expect(stored?.quantity).toBe(2);
    expect(billing.billApprovedCharges).not.toHaveBeenCalled();
    expect(await events(jobId)).toHaveLength(0);
  });

  it('an unsent invoice already in Xero counts as sent', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob({ status: 'completed' });
    const chargeId = await seedCharge(jobId);
    const other = await seedCharge(jobId, { code: 'out-of-area', source: 'system' });
    await seedInvoice(jobId, [chargeId, other], { xeroInvoiceId: 'xero-123' });

    await expect(
      jobService.changeCharge(jobId, chargeId, { quantity: 3, reason: 'Fix', was: WAS }, OFFICE),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('which is already in Xero') as unknown,
    });
  });
});

describe('charges that are changed somewhere else', () => {
  it.each([
    ['a rate-card line', { code: 'area-charge' as const, source: 'system' as const }, 'Set m²'],
    [
      'a driver charge waiting for approval',
      {
        code: 'contamination' as const,
        source: 'driver' as const,
        approvalState: 'pending' as const,
      },
      'Approvals',
    ],
    ['a rejected charge', { approvalState: 'rejected' as const }, 'Rejected'],
  ])('%s is refused with a pointer', async (_label, options, pointer) => {
    if (!reachable) return;
    const jobId = await seedJob();
    const chargeId = await seedCharge(jobId, options);
    await expect(
      jobService.changeCharge(jobId, chargeId, { quantity: 3, reason: 'Fix', was: WAS }, OFFICE),
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining(pointer) as unknown });
    await expect(
      jobService.removeCharge(jobId, chargeId, { reason: 'Fix', was: WAS }, OFFICE),
    ).rejects.toMatchObject({ status: 409 });
    expect(await chargeRow(chargeId)).not.toBeNull();
  });

  it('a pending charge the office added may be corrected', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const chargeId = await seedCharge(jobId, { approvalState: 'pending' });
    const result = await jobService.changeCharge(
      jobId,
      chargeId,
      { quantity: 3, reason: 'Fix', was: WAS },
      OFFICE,
    );
    expect(result.after?.amount).toBe('90.00');
    expect((await chargeRow(chargeId))?.approvalState).toBe('pending');
  });

  it('an approved driver charge may be corrected', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const chargeId = await seedCharge(jobId, {
      code: 'extra-bags',
      source: 'driver',
      approvalState: 'approved',
    });
    await expect(
      jobService.changeCharge(
        jobId,
        chargeId,
        { quantity: 1, reason: 'Only 1 extra', was: WAS },
        OFFICE,
      ),
    ).resolves.toMatchObject({ after: { quantity: 1, amount: '30.00' } });
  });

  it('nothing on a cancelled job', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob({ status: 'cancelled' });
    const chargeId = await seedCharge(jobId);
    await expect(
      jobService.changeCharge(jobId, chargeId, { quantity: 3, reason: 'Fix', was: WAS }, OFFICE),
    ).rejects.toMatchObject({
      status: 409,
      message: 'The job was cancelled, so nothing on it is billed',
    });
  });

  it('a charge of ANOTHER job is not found through this one', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const otherJob = await seedJob({ jobNumber: 70_002 });
    const chargeId = await seedCharge(otherJob);
    await expect(
      jobService.changeCharge(jobId, chargeId, { quantity: 3, reason: 'Fix', was: WAS }, OFFICE),
    ).rejects.toMatchObject({ status: 404 });
    expect((await chargeRow(chargeId))?.quantity).toBe(2);
  });
});

describe('two people at once', () => {
  it('the second, working from the old figures, is told what it is now', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const chargeId = await seedCharge(jobId);

    // Both opened the dialog on "2 × $30". The first saves 3.
    await jobService.changeCharge(
      jobId,
      chargeId,
      { quantity: 3, reason: 'Meant 3', was: WAS },
      OFFICE,
    );

    await expect(
      jobService.changeCharge(
        jobId,
        chargeId,
        { quantity: 4, reason: 'Meant 4', was: WAS },
        caller(['operations']),
      ),
    ).rejects.toMatchObject({
      status: 409,
      message:
        'Somebody changed this charge a moment ago — it is now 3 × $30.00 = $90.00. Reload the job and check it before changing it.',
    });
    await expect(
      jobService.removeCharge(
        jobId,
        chargeId,
        { reason: 'Gone', was: WAS },
        caller(['operations']),
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect((await chargeRow(chargeId))?.quantity).toBe(3);
  });

  it('the guarded write matches nothing once the figures moved underneath', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const chargeId = await seedCharge(jobId);
    const seen = { quantity: 2, amount: '60.00', approvalState: 'not-required' as const };
    const figures = { quantity: 3, unitRate: '30.00', amount: '90.00' };

    expect(await jobRepository.repriceChargeIf(jobId, chargeId, seen, figures)).toBe(true);
    // The same "seen" again — the race the second writer loses.
    expect(await jobRepository.repriceChargeIf(jobId, chargeId, seen, figures)).toBe(false);
    expect(await jobRepository.deleteChargeIf(jobId, chargeId, seen)).toBeNull();
    // Approved in the meantime: the approval state is part of the guard too.
    expect(
      await jobRepository.deleteChargeIf(jobId, chargeId, {
        ...seen,
        quantity: 3,
        amount: '90.00',
        approvalState: 'pending',
      }),
    ).toBeNull();
    expect(await chargeRow(chargeId)).not.toBeNull();
  });
});

describe('who may', () => {
  it.each([
    ['an allocator', caller(['allocator'])],
    ['a customer administrator', caller(['customer-administrator'], ACCOUNT_ID.toHexString())],
    ['a driver', caller(['driver'])],
  ])('%s may not', async (_label, who) => {
    if (!reachable) return;
    const jobId = await seedJob();
    const chargeId = await seedCharge(jobId);
    await expect(
      jobService.changeCharge(jobId, chargeId, { quantity: 3, reason: 'Fix', was: WAS }, who),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      jobService.removeCharge(jobId, chargeId, { reason: 'Fix', was: WAS }, who),
    ).rejects.toMatchObject({ status: 403 });
    expect((await chargeRow(chargeId))?.quantity).toBe(2);
  });
});

describe('what the customer sees', () => {
  it('the cost is what the charges add up to, with the corrections hidden', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob({ totalExGst: '600.00' });
    await seedCharge(jobId, {
      code: 'area-charge',
      source: 'system',
      quantity: 1,
      unitRate: '600.00',
      amount: '600.00',
    });
    const levy = await seedCharge(jobId);
    // Pending — not money yet, so not in the cost.
    await seedCharge(jobId, { code: 'contamination', source: 'driver', approvalState: 'pending' });

    const scope = { accountId: ACCOUNT_ID.toHexString(), bookedByUserId: null };
    const before = await portalRepository.listJobs({ page: 1, pageSize: 10 }, scope, true);
    // (600 + 60) × 1.1
    expect(before.data[0]?.totalIncGst).toBe('726.00');

    await jobService.changeCharge(
      jobId,
      levy,
      { quantity: 3, reason: 'Meant 3', was: WAS },
      OFFICE,
    );

    const after = await portalRepository.findJob(jobId, scope, true, 'viewer');
    // (600 + 90) × 1.1
    expect(after?.totalIncGst).toBe('759.00');
    expect(after?.steps.map((step) => step.label)).not.toContain('Charge changed');

    // A site supervisor still gets no figure at all.
    const supervisor = await portalRepository.findJob(jobId, scope, false, 'viewer');
    expect(supervisor?.totalIncGst).toBeNull();
  });

  /*
   * 30 Nov — the portal said "Expected plasterboard —" on a per-kg pickup,
   * which has a kg and usually no m².
   */
  it('a per-kg pickup carries its booked kg; an m² one says it is not per kg', async ({ skip }) => {
    if (!reachable) skip();
    const perKg = await seedJob({ jobNumber: 70_101 });
    await JobModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(perKg) },
      { $set: { appliedRate: { weightChargeKind: 'per-kg' }, expectedWeightKg: 300, expectedAreaM2: null } },
    );
    const perM2 = await seedJob({ jobNumber: 70_102 });
    const scope = { accountId: ACCOUNT_ID.toHexString(), bookedByUserId: null };

    expect(await portalRepository.findJob(perKg, scope, true, 'viewer')).toMatchObject({
      weightPriced: true,
      expectedWeightKg: 300,
    });
    expect(await portalRepository.findJob(perM2, scope, true, 'viewer')).toMatchObject({
      weightPriced: false,
      expectedWeightKg: null,
    });
  });

  it('a job with no charge lines keeps its booked price', async ({ skip }) => {
    if (!reachable) skip();
    await seedJob({ totalExGst: '600.00' });
    const scope = { accountId: ACCOUNT_ID.toHexString(), bookedByUserId: null };
    const page = await portalRepository.listJobs({ page: 1, pageSize: 10 }, scope, true);
    expect(page.data[0]?.totalIncGst).toBe('660.00');
  });
});
