import type { Role } from '@plastago/shared';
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
 * A charge added on the JOB page goes onto the job's invoice (30 Nov live
 * check), against a real Mongo.
 *
 * The bug: `addCharge` only saved the charge. On a job whose invoice was
 * waiting for approval the job page showed the higher total, the invoice did
 * not have it, and the customer could be sent the invoice without it.
 *
 * Billing itself is a spy, as in `jobs.charge-change.integration.test.ts`:
 * rebuilding an invoice from a job's charges is the invoices domain's work and
 * is tested there. What is tested HERE is that an add asks for it only when it
 * should, believes only an invoice the charge actually landed on, says where
 * that was, and takes the charge off again when it landed nowhere.
 */

const billing = vi.hoisted(() => ({ billApprovedCharges: vi.fn() }));

vi.mock('../src/domains/invoices/invoice.service.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/domains/invoices/invoice.service.js')>();
  return { ...actual, invoiceService: { ...actual.invoiceService, ...billing } };
});

const { jobService } = await import('../src/domains/jobs/job.service.js');

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
// `dbName` wins over any database in the URI: this never touches a real one.
const TEST_DB = 'plastago_add_charge_billing_test';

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
const JOB_NUMBER = 70_101;

function caller(roles: Role[]) {
  return {
    userId: new mongoose.Types.ObjectId().toHexString(),
    name: 'Priya Raman',
    roles,
    accountId: null,
  };
}
const OFFICE = caller(['office-staff']);

const D = (value: string) => mongoose.Types.Decimal128.fromString(value);
const oid = (id: string) => new mongoose.Types.ObjectId(id);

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
      value: '25.00',
      requiresApproval: false,
    },
    {
      code: 'custom-site-clean',
      label: 'Site clean-up',
      kind: 'fixed',
      value: '45.00',
      requiresApproval: true,
    },
  ]);
});

/** A job — through the raw collection, as the other job integration tests do. */
async function seedJob(status = 'completed'): Promise<string> {
  const _id = new mongoose.Types.ObjectId();
  await JobModel.collection.insertOne({
    _id,
    jobNumber: JOB_NUMBER,
    status,
    invoiceStatus: status === 'completed' ? 'waiting-approval' : 'not-invoiced',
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
    readyDate: '2026-11-30',
    totalExGst: D('400.00'),
    gst: D('40.00'),
    totalIncGst: D('440.00'),
  });
  return _id.toHexString();
}

/** The job's booked line — what its invoice was built from. */
async function seedBookedCharge(jobId: string): Promise<string> {
  const created = await JobChargeModel.create({
    jobId: oid(jobId),
    code: 'service-fee',
    description: 'Service fee',
    quantity: 1,
    unitRate: D('400.00'),
    amount: D('400.00'),
    source: 'system',
    approvalState: 'not-required',
    raisedBy: null,
    raisedAt: new Date(),
    photoCount: 0,
    note: null,
    addedOnInvoiceKind: null,
  });
  return created._id.toHexString();
}

/** An invoice of the job. Lines name their charge, unless `typed` (an imported one). */
async function seedInvoice(
  jobId: string,
  chargeIds: string[],
  options: {
    kind?: 'base' | 'additional-charges';
    status?: string;
    number?: number;
    typed?: boolean;
  } = {},
): Promise<string> {
  const _id = new mongoose.Types.ObjectId();
  const sent = options.status === 'sent';
  await InvoiceModel.collection.insertOne({
    _id,
    invoiceNumber: options.number ?? 104_201,
    kind: options.kind ?? 'base',
    status: options.status ?? 'draft',
    accountId: ACCOUNT_ID,
    accountName: 'Clarendon Homes',
    brandId: BRAND_ID,
    jobId: oid(jobId),
    jobNumber: JOB_NUMBER,
    poNumber: null,
    sentAt: sent ? new Date('2026-11-30T01:00:00Z') : null,
    xeroInvoiceId: null,
    subtotalExGst: D('400.00'),
    gst: D('40.00'),
    totalIncGst: D('440.00'),
  });
  const charges = await JobChargeModel.find({ _id: { $in: chargeIds.map(oid) } }).lean();
  if (charges.length === 0) return _id.toHexString();
  await InvoiceLineModel.collection.insertMany(
    charges.map((charge, position) => ({
      invoiceId: _id,
      sourceChargeId: options.typed ? null : charge._id,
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

/**
 * What a rebuild does to the store: every billable charge on no invoice
 * becomes a line of `invoiceId` — the invoice the real billing would put it on.
 */
async function billOnto(invoiceId: string): Promise<void> {
  const lines = await InvoiceLineModel.find({}, { sourceChargeId: 1 }).lean();
  const billed = new Set(lines.map((line) => String(line.sourceChargeId)));
  const loose = (
    await JobChargeModel.find({ approvalState: { $in: ['not-required', 'approved'] } }).lean()
  ).filter((charge) => !billed.has(String(charge._id)));
  if (loose.length === 0) return;
  await InvoiceLineModel.collection.insertMany(
    loose.map((charge, index) => ({
      invoiceId: oid(invoiceId),
      sourceChargeId: charge._id,
      description: charge.description,
      quantity: charge.quantity,
      unitRate: charge.unitRate,
      amount: charge.amount,
      raisedBy: null,
      position: 10 + index,
    })),
  );
}

/** What billing answers. */
function billed(
  invoiceNumber: number,
  options: {
    kind?: 'base' | 'additional-charges';
    change?: 'created' | 'updated';
    status?: string;
  } = {},
) {
  return {
    invoices: [
      {
        invoiceNumber,
        jobNumber: JOB_NUMBER,
        kind: options.kind ?? 'base',
        status: options.status ?? 'draft',
        change: options.change ?? 'updated',
      },
    ],
    awaitingJobCompletion: [],
    notInvoiced: [],
  };
}

async function fuelLevyRows(jobId: string) {
  return JobChargeModel.find({ jobId: oid(jobId), code: 'fuel-levy' }).lean();
}

describe('a charge added on a finished job whose invoice is waiting', () => {
  it('goes straight onto that invoice, and says so', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const invoiceId = await seedInvoice(jobId, [await seedBookedCharge(jobId)]);
    billing.billApprovedCharges.mockImplementation(async () => {
      await billOnto(invoiceId);
      return billed(104_201);
    });

    const added = await jobService.addCharge(
      jobId,
      { code: 'fuel-levy', quantity: 2, note: 'Long drive out' },
      OFFICE,
    );

    expect(billing.billApprovedCharges).toHaveBeenCalledWith([jobId]);
    expect(added).toMatchObject({
      code: 'fuel-levy',
      quantity: 2,
      amount: '50.00',
      approvalState: 'not-required',
      billedOn: {
        id: invoiceId,
        label: 'PGE-104201',
        kind: 'base',
        created: false,
        awaitingPo: false,
      },
      onInvoice: { id: invoiceId, label: 'PGE-104201', sent: false },
    });
    // On the invoice itself — the line the customer is billed on.
    const line = await InvoiceLineModel.findOne({ sourceChargeId: oid(added.id) }).lean();
    expect(String(line?.invoiceId)).toBe(invoiceId);

    // And on the invoice's own trail, with the office's note as the reason.
    const trail = await InvoiceChangeModel.find({ invoiceId: oid(invoiceId) }).lean();
    expect(trail).toHaveLength(1);
    expect(trail[0]).toMatchObject({
      action: 'charge-added',
      description: 'Fuel levy',
      beforeQuantity: null,
      afterQuantity: 2,
      reason: 'Long drive out',
      by: 'Priya Raman',
    });
    expect(trail[0]?.afterAmount?.toString()).toBe('50.00');
  });

  it('names the job page as the reason when no note was given', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const invoiceId = await seedInvoice(jobId, [await seedBookedCharge(jobId)]);
    billing.billApprovedCharges.mockImplementation(async () => {
      await billOnto(invoiceId);
      return billed(104_201);
    });

    await jobService.addCharge(jobId, { code: 'fuel-levy', quantity: 1 }, OFFICE);

    const [entry] = await InvoiceChangeModel.find({ invoiceId: oid(invoiceId) }).lean();
    expect(entry?.reason).toBe('Added on the job page');
  });

  it('says when the invoice is waiting for a purchase order instead', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const invoiceId = await seedInvoice(jobId, [await seedBookedCharge(jobId)], {
      status: 'awaiting-po',
    });
    billing.billApprovedCharges.mockImplementation(async () => {
      await billOnto(invoiceId);
      return billed(104_201, { status: 'awaiting-po' });
    });

    const added = await jobService.addCharge(jobId, { code: 'fuel-levy', quantity: 1 }, OFFICE);

    expect(added.billedOn).toMatchObject({ label: 'PGE-104201', awaitingPo: true });
  });
});

describe('a charge that needs approval', () => {
  it('is not billed until it is approved — as before', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const invoiceId = await seedInvoice(jobId, [await seedBookedCharge(jobId)]);

    const added = await jobService.addCharge(
      jobId,
      { code: 'custom-site-clean', quantity: 1 },
      OFFICE,
    );

    expect(added).toMatchObject({ approvalState: 'pending', billedOn: null, onInvoice: null });
    expect(billing.billApprovedCharges).not.toHaveBeenCalled();
    expect(await InvoiceLineModel.countDocuments({ sourceChargeId: oid(added.id) })).toBe(0);
    expect(await InvoiceChangeModel.countDocuments({ invoiceId: oid(invoiceId) })).toBe(0);
  });
});

describe('a charge added after the invoice was sent', () => {
  it('goes on a new additional-charges invoice, and says so', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    await seedInvoice(jobId, [await seedBookedCharge(jobId)], { status: 'sent' });
    let extraId = '';
    billing.billApprovedCharges.mockImplementation(async () => {
      // `billJob`: the base invoice has gone out, so a new one carries the extra.
      extraId = await seedInvoice(jobId, [], {
        kind: 'additional-charges',
        number: 104_202,
      });
      await billOnto(extraId);
      return billed(104_202, { kind: 'additional-charges', change: 'created' });
    });

    const added = await jobService.addCharge(jobId, { code: 'fuel-levy', quantity: 1 }, OFFICE);

    expect(added.billedOn).toEqual({
      id: extraId,
      label: 'PGE-104202',
      kind: 'additional-charges',
      created: true,
      awaitingPo: false,
    });
    expect(await InvoiceChangeModel.countDocuments({ invoiceId: oid(extraId) })).toBe(1);
  });

  it('is refused, with nothing written, when every invoice of the job has gone out', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const booked = await seedBookedCharge(jobId);
    await seedInvoice(jobId, [booked], { status: 'sent' });
    await seedInvoice(jobId, [], { kind: 'additional-charges', status: 'sent', number: 104_202 });

    await expect(
      jobService.addCharge(jobId, { code: 'fuel-levy', quantity: 1 }, OFFICE),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(
        /^Job #70101’s invoices have all been sent, so there is no invoice left to put Fuel levy on — nothing was added/,
      ),
    });
    expect(await fuelLevyRows(jobId)).toHaveLength(0);
    expect(billing.billApprovedCharges).not.toHaveBeenCalled();
  });
});

describe('when the invoice cannot be brought up to date', () => {
  it('takes the charge off again, puts the invoice back, and says why', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    const invoiceId = await seedInvoice(jobId, [await seedBookedCharge(jobId)]);
    const refusal =
      'Job #70101 has no m², and this customer is charged per m². Set the m² on the job first.';
    billing.billApprovedCharges.mockResolvedValue({
      invoices: [],
      awaitingJobCompletion: [],
      notInvoiced: [{ jobNumber: JOB_NUMBER, reason: refusal }],
    });

    await expect(
      jobService.addCharge(jobId, { code: 'fuel-levy', quantity: 1 }, OFFICE),
    ).rejects.toMatchObject({
      status: 409,
      message: `Fuel levy was not added, so nothing was changed — ${refusal}`,
    });

    // Gone from the job: never a job saying one figure and its invoice another.
    expect(await fuelLevyRows(jobId)).toHaveLength(0);
    // Billed once to try, once more to put the invoice back as it was.
    expect(billing.billApprovedCharges).toHaveBeenCalledTimes(2);
    expect(await InvoiceChangeModel.countDocuments({ invoiceId: oid(invoiceId) })).toBe(0);
  });

  it('asks for a reload when billing gave no reason', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    await seedInvoice(jobId, [await seedBookedCharge(jobId)]);
    billing.billApprovedCharges.mockResolvedValue({
      invoices: [],
      awaitingJobCompletion: [],
      notInvoiced: [],
    });

    await expect(
      jobService.addCharge(jobId, { code: 'fuel-levy', quantity: 1 }, OFFICE),
    ).rejects.toMatchObject({
      status: 409,
      message:
        'Fuel levy was not added, so nothing was changed — job #70101’s invoice could not be brought up to date. Reload the job and try again.',
    });
    expect(await fuelLevyRows(jobId)).toHaveLength(0);
  });
});

describe('jobs that are not billed from the job page', () => {
  it('leaves a job still under way as before: saved, billed with the job', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob('assigned');

    const added = await jobService.addCharge(jobId, { code: 'fuel-levy', quantity: 1 }, OFFICE);

    expect(added).toMatchObject({ approvalState: 'not-required', billedOn: null });
    expect(billing.billApprovedCharges).not.toHaveBeenCalled();
    expect(await fuelLevyRows(jobId)).toHaveLength(1);
  });

  it('leaves a finished job with no invoice yet as before', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();

    const added = await jobService.addCharge(jobId, { code: 'fuel-levy', quantity: 1 }, OFFICE);

    expect(added.billedOn).toBeNull();
    expect(billing.billApprovedCharges).not.toHaveBeenCalled();
  });

  it('never rebuilds an invoice whose lines were typed in', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    await seedInvoice(jobId, [await seedBookedCharge(jobId)], { typed: true });

    const added = await jobService.addCharge(jobId, { code: 'fuel-levy', quantity: 1 }, OFFICE);

    expect(added.billedOn).toBeNull();
    expect(billing.billApprovedCharges).not.toHaveBeenCalled();
  });

  it('leaves a futile job as before — it bills its fee only', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob('futile');
    await seedInvoice(jobId, [await seedBookedCharge(jobId)]);

    const added = await jobService.addCharge(jobId, { code: 'fuel-levy', quantity: 1 }, OFFICE);

    expect(added.billedOn).toBeNull();
    expect(billing.billApprovedCharges).not.toHaveBeenCalled();
  });
});
