import type { Role } from '@plastago/shared';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { InvoiceLineModel, InvoiceModel } from '../src/domains/invoices/invoice.model.js';
import { JobChargeModel, JobEventModel, JobModel } from '../src/domains/jobs/job.model.js';
import {
  AdditionalServiceModel,
  RateCardServicePriceModel,
} from '../src/domains/settings/settings.model.js';

/**
 * The office's own charge types (Matt, 27 Nov) against a real Mongo: a type
 * added in Settings reaches a job by its name, a rename never rewrites a
 * charge already raised, a switched-off type is refused, and its Xero codes
 * still reach the invoice line. Also: the records written before 27 Nov — no
 * `active` field — read as on, and the job charge accepts a code outside the
 * old fixed list.
 */

const { settingsService } = await import('../src/domains/settings/settings.service.js');
const { settingsRepository } = await import('../src/domains/settings/settings.repository.js');
const { jobService } = await import('../src/domains/jobs/job.service.js');
const { invoiceRepository } = await import('../src/domains/invoices/invoice.repository.js');

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
// `dbName` wins over any database in the URI: this never touches a real one.
const TEST_DB = 'plastago_charge_types_test';

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    await JobChargeModel.syncIndexes();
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

function caller(roles: Role[]) {
  return {
    userId: new mongoose.Types.ObjectId().toHexString(),
    name: 'Matthew Browne',
    roles,
    accountId: null,
  };
}
const ADMIN = caller(['super-admin']);
const OFFICE = caller(['office-staff']);

const ACCOUNT_ID = new mongoose.Types.ObjectId();
const D = (value: string) => mongoose.Types.Decimal128.fromString(value);

beforeEach(async () => {
  if (!reachable) return;
  await Promise.all([
    JobModel.deleteMany({}),
    JobChargeModel.deleteMany({}),
    JobEventModel.deleteMany({}),
    InvoiceModel.deleteMany({}),
    InvoiceLineModel.deleteMany({}),
    AdditionalServiceModel.deleteMany({}),
    RateCardServicePriceModel.deleteMany({}),
  ]);
  /*
   * Through the raw collection, as written before 27 Nov: no `active` field.
   * Contamination is stored with `requiresApproval: false` on purpose — the
   * driver's raise is pending whatever it says, and the read must say so.
   */
  const old = (code: string, label: string, value: string, requiresApproval = false) => ({
    code,
    label,
    kind: 'fixed',
    value: D(value),
    requiresApproval,
    driverRaisable: false,
    systemGenerated: false,
    xeroAccountCode: null,
    xeroItemCode: null,
  });
  await AdditionalServiceModel.collection.insertMany([
    old('recycling-bags', 'Recycling bags', '30.00'),
    { ...old('contamination', 'Contamination charge', '90.00'), driverRaisable: true },
    old('fuel-levy', 'Fuel levy', '15.00'),
    old('out-of-area', 'Out of area', '2.00'),
  ]);
});

async function seedJob(totalExGst = '600.00'): Promise<string> {
  const _id = new mongoose.Types.ObjectId();
  await JobModel.collection.insertOne({
    _id,
    jobNumber: 80_001,
    status: 'booked',
    invoiceStatus: 'not-invoiced',
    brandId: new mongoose.Types.ObjectId(),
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
    totalExGst: D(totalExGst),
    gst: D('60.00'),
    totalIncGst: D('660.00'),
  });
  return _id.toHexString();
}

const skipHire = {
  label: 'Skip hire',
  kind: 'fixed' as const,
  value: '45.00',
  requiresApproval: false,
  xeroAccountCode: '200',
  xeroItemCode: 'SKIP',
};

describe('charge types on a real database', () => {
  it('reads a record written before 27 Nov as switched on', async () => {
    if (!reachable) return;
    const settings = await settingsService.get(ADMIN);
    const fuel = settings.pricing.additionalServices.find((s) => s.code === 'fuel-levy');
    expect(fuel).toMatchObject({ active: true, addable: true, deletable: true });
  });

  it('reports a locked approval as on, whatever was stored', async () => {
    if (!reachable) return;
    const contamination = await settingsRepository.findAdditionalService('contamination');
    expect(contamination).toMatchObject({
      requiresApproval: true,
      approvalLocked: true,
      addable: false,
      canSwitchOff: false,
    });
  });

  it('puts a fixed custom type on a job, by its name, at its price × how many', async () => {
    if (!reachable) return;
    const type = await settingsService.createAdditionalService(skipHire, ADMIN);
    const jobId = await seedJob();

    const charge = await jobService.addCharge(jobId, { code: type.code, quantity: 2 }, OFFICE);

    expect(charge).toMatchObject({
      code: 'custom-skip-hire',
      description: 'Skip hire',
      quantity: 2,
      unitRate: '45.00',
      amount: '90.00',
      approvalState: 'not-required',
      source: 'office',
    });
    const stored = await JobChargeModel.findById(charge.id).lean();
    expect(stored?.code).toBe('custom-skip-hire');
  });

  it('puts a percentage custom type on a job, as a share of its price', async () => {
    if (!reachable) return;
    const type = await settingsService.createAdditionalService(
      { label: 'Admin fee', kind: 'percentage', value: '5', requiresApproval: false },
      ADMIN,
    );
    const jobId = await seedJob('600.00');

    const charge = await jobService.addCharge(jobId, { code: type.code, quantity: 1 }, OFFICE);

    expect(charge).toMatchObject({ description: 'Admin fee', quantity: 1, amount: '30.00' });
  });

  it('sends a type that needs approval to Approvals', async () => {
    if (!reachable) return;
    const type = await settingsService.createAdditionalService(
      { ...skipHire, label: 'Crane lift', requiresApproval: true },
      ADMIN,
    );
    const jobId = await seedJob();

    const charge = await jobService.addCharge(jobId, { code: type.code, quantity: 1 }, OFFICE);

    expect(charge.approvalState).toBe('pending');
  });

  it('renames for the next charge only — the one already raised keeps its words', async () => {
    if (!reachable) return;
    const type = await settingsService.createAdditionalService(skipHire, ADMIN);
    const jobId = await seedJob();
    const before = await jobService.addCharge(jobId, { code: type.code, quantity: 1 }, OFFICE);

    await settingsService.updateAdditionalService(
      type.code,
      { ...skipHire, label: 'Skip bin hire', value: '50.00' },
      ADMIN,
    );
    const after = await jobService.addCharge(jobId, { code: type.code, quantity: 1 }, OFFICE);

    expect(after).toMatchObject({ description: 'Skip bin hire', amount: '50.00' });
    const old = await JobChargeModel.findById(before.id).lean();
    expect(old?.description).toBe('Skip hire');
    expect(String(old?.amount)).toBe('45.00');

    // Charged now: switched off, never deleted.
    const listed = await settingsRepository.findAdditionalService(type.code);
    expect(listed).toMatchObject({ label: 'Skip bin hire', deletable: false });
    await expect(settingsService.deleteAdditionalService(type.code, ADMIN)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('refuses a switched-off type on a job, and leaves what was raised alone', async () => {
    if (!reachable) return;
    const type = await settingsService.createAdditionalService(skipHire, ADMIN);
    const jobId = await seedJob();
    const raised = await jobService.addCharge(jobId, { code: type.code, quantity: 1 }, OFFICE);

    await settingsService.setAdditionalServiceActive(type.code, { active: false }, ADMIN);

    await expect(
      jobService.addCharge(jobId, { code: type.code, quantity: 1 }, OFFICE),
    ).rejects.toMatchObject({
      status: 409,
      message:
        "Skip hire is switched off, so it can't be added. Switch it on in Settings → Pricing → Additional charges.",
    });
    const still = await JobChargeModel.findById(raised.id).lean();
    expect(still).toMatchObject({ description: 'Skip hire', approvalState: 'not-required' });
    expect(await JobChargeModel.countDocuments({ jobId: new mongoose.Types.ObjectId(jobId) })).toBe(
      1,
    );
  });

  it('refuses by hand what only the driver or the system raises, and what is not on the list', async () => {
    if (!reachable) return;
    const jobId = await seedJob();

    await expect(
      jobService.addCharge(jobId, { code: 'contamination', quantity: 1 }, OFFICE),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'code' }] });
    await expect(
      jobService.addCharge(jobId, { code: 'custom-not-there', quantity: 1 }, OFFICE),
    ).rejects.toMatchObject({
      status: 422,
      message: 'That charge is not on the list',
    });
    expect(await JobChargeModel.countDocuments({})).toBe(0);
  });

  it('gives the invoice line the custom type’s Xero codes — switched off or not', async () => {
    if (!reachable) return;
    const type = await settingsService.createAdditionalService(skipHire, ADMIN);
    const jobId = await seedJob();
    const charge = await jobService.addCharge(jobId, { code: type.code, quantity: 1 }, OFFICE);

    const invoiceId = new mongoose.Types.ObjectId();
    const lineId = new mongoose.Types.ObjectId();
    await InvoiceLineModel.collection.insertOne({
      _id: lineId,
      invoiceId,
      sourceChargeId: new mongoose.Types.ObjectId(charge.id),
      description: charge.description,
      quantity: 1,
      unitRate: D('45.00'),
      amount: D('45.00'),
    });

    const codes = await invoiceRepository.xeroCodesForLines(invoiceId.toHexString());
    expect(codes.get(lineId.toHexString())).toEqual({ accountCode: '200', itemCode: 'SKIP' });

    await settingsService.setAdditionalServiceActive(type.code, { active: false }, ADMIN);
    const again = await invoiceRepository.xeroCodesForLines(invoiceId.toHexString());
    expect(again.get(lineId.toHexString())).toEqual({ accountCode: '200', itemCode: 'SKIP' });
  });

  it('keeps a switched-off type’s own price on a card when the card is saved without it', async () => {
    if (!reachable) return;
    const card = new mongoose.Types.ObjectId().toHexString();
    const index = await settingsRepository.additionalServiceIndex();
    const fuel = index.get('fuel-levy')!;
    const bags = index.get('recycling-bags')!;
    await settingsRepository.setCardServicePrices(card, [
      { additionalServiceId: fuel.id, value: '12.00' },
      { additionalServiceId: bags.id, value: '25.00' },
    ]);

    // The Charges tab leaves Fuel levy out once it is off; the service keeps it.
    await settingsRepository.setCardServicePrices(
      card,
      [{ additionalServiceId: bags.id, value: '26.00' }],
      [fuel.id],
    );

    expect((await settingsRepository.findAdditionalServiceForCard('fuel-levy', card))?.value).toBe(
      '12.00',
    );
    expect(
      (await settingsRepository.findAdditionalServiceForCard('recycling-bags', card))?.value,
    ).toBe('26.00');
  });

  it('switches Out of area off and on — it stays on the list', async () => {
    if (!reachable) return;
    const off = await settingsService.setAdditionalServiceActive(
      'out-of-area',
      { active: false },
      ADMIN,
    );
    expect(off).toMatchObject({ active: false, deletable: false });
    const stored = await AdditionalServiceModel.findOne({ code: 'out-of-area' }).lean();
    expect(stored?.active).toBe(false);

    await settingsService.setAdditionalServiceActive('out-of-area', { active: true }, ADMIN);
    expect((await settingsRepository.findAdditionalService('out-of-area'))?.active).toBe(true);
  });
});
