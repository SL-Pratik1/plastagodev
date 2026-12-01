import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountModel } from '../src/domains/accounts/account.model.js';
import { accountRepository } from '../src/domains/accounts/account.repository.js';
import { BrandModel } from '../src/domains/brands/brand.model.js';
import { runRepository } from '../src/domains/dispatch/run.repository.js';
import { driverRepository } from '../src/domains/driver/driver.repository.js';
import { VehicleExpenseModel, VehicleModel } from '../src/domains/fleet/vehicle.model.js';
import { vehicleRepository } from '../src/domains/fleet/vehicle.repository.js';
import { InvoiceModel } from '../src/domains/invoices/invoice.model.js';
import { invoiceRepository } from '../src/domains/invoices/invoice.repository.js';
import {
  JobChargeModel,
  JobEventModel,
  JobModel,
  JobPreStartModel,
} from '../src/domains/jobs/job.model.js';
import { jobRepository } from '../src/domains/jobs/job.repository.js';
import { listInvoices, portalRepository } from '../src/domains/portal/portal.repository.js';
import { reportRepository } from '../src/domains/reports/report.repository.js';

/**
 * The 1 Dec 2026 A-to-Z live QA — the repository-level fixes, against a real
 * Mongo, because each fix IS a query. Skips without a local server.
 *
 * 1  the office jobs grid shows what the job's charges come to
 * 2  the customers grid counts open jobs and knows the last one
 * 3  "This month" and the reports start at Sydney midnight
 * 4  a cancelled pickup shows no cost in the portal
 * 5  a pre-start moves the odometer, and late receipts are still accepted
 * 7  the portal's Status, Suburb and Urgency filters filter
 * 8  the portal search finds a pickup by its number
 * 10 part of an invoice number finds the invoice
 * 13 the portal pickup carries its invoices
 * 21 the dispatch board knows a per-kg pickup's kg
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
// `dbName` wins over any database in the URI: this never touches a real one.
const TEST_DB = 'plastago_live_qa_2026_12_01_test';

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
const OTHER_ACCOUNT_ID = new mongoose.Types.ObjectId();
const BRAND_ID = new mongoose.Types.ObjectId();
const D = (value: string) => mongoose.Types.Decimal128.fromString(value);

beforeEach(async () => {
  if (!reachable) return;
  await Promise.all([
    JobModel.deleteMany({}),
    JobChargeModel.deleteMany({}),
    JobEventModel.deleteMany({}),
    JobPreStartModel.deleteMany({}),
    InvoiceModel.deleteMany({}),
    AccountModel.deleteMany({}),
    BrandModel.deleteMany({}),
    VehicleModel.deleteMany({}),
    VehicleExpenseModel.deleteMany({}),
  ]);
  await BrandModel.collection.insertOne({
    _id: BRAND_ID,
    name: 'PlastaGo',
    invoicePrefix: 'PGE',
    active: true,
  });
});

afterEach(() => {
  vi.useRealTimers();
});

let nextJobNumber = 80_001;

/** A job through the raw collection, with every field the list mappings read. */
async function seedJob(overrides: Record<string, unknown> = {}): Promise<mongoose.Types.ObjectId> {
  const _id = new mongoose.Types.ObjectId();
  const jobNumber = nextJobNumber;
  nextJobNumber += 1;
  await JobModel.collection.insertOne({
    _id,
    jobNumber,
    status: 'booked',
    invoiceStatus: 'not-invoiced',
    brandId: BRAND_ID,
    accountId: ACCOUNT_ID,
    accountName: '30Test Builders Pty Ltd',
    builderName: '30Test Homes',
    siteName: `Lot ${String(jobNumber)}, 45 Church Street`,
    lotNumber: null,
    addressLine: '45 Church Street',
    suburb: 'Parramatta',
    postcode: '2150',
    zoneId: new mongoose.Types.ObjectId(),
    latitude: -33.81,
    longitude: 151.0,
    accessNotes: '',
    inductionRequired: false,
    craneAvailable: false,
    freightItemId: new mongoose.Types.ObjectId(),
    itemQuantity: 1,
    driverId: null,
    driverName: null,
    runId: null,
    bookedByUserId: null,
    bookedByName: '30Test Customer Admin',
    poNumber: null,
    readyDate: '2026-12-01',
    targetDate: '2026-12-08',
    serviceLevel: 'standard',
    expectedAreaM2: 40,
    expectedWeightKg: null,
    recoveredWeightKg: null,
    recoveredWeightBasis: null,
    bagCount: 2,
    notes: '',
    totalExGst: D('286.40'),
    gst: D('28.64'),
    totalIncGst: D('315.04'),
    completedAt: null,
    arrivedAt: null,
    createdAt: new Date('2026-11-20T00:00:00.000Z'),
    ...overrides,
  });
  return _id;
}

async function charge(
  jobId: mongoose.Types.ObjectId,
  code: string,
  amount: string,
  approvalState = 'not-required',
): Promise<void> {
  await JobChargeModel.collection.insertOne({
    jobId,
    code,
    description: code,
    quantity: 1,
    unitRate: D(amount),
    amount: D(amount),
    source: 'system',
    approvalState,
    raisedAt: new Date(),
  });
}

const OFFICE_SCOPE = { accountId: null, bookedByUserId: null, driverId: null };
const PORTAL_SCOPE = { accountId: ACCOUNT_ID.toHexString(), bookedByUserId: null };

describe('1 — the jobs grid total is what the charges come to', () => {
  it('counts charges added or changed after booking, not the booked quote', async () => {
    if (!reachable) return;
    // #61497 on live: booked at $286.40, invoiced at $312.40.
    const job = await seedJob({ status: 'completed' });
    await charge(job, 'service-fee', '210.00'); // edited from $220
    await charge(job, 'weight', '6.40');
    await charge(job, 'bags', '60.00');
    await charge(job, 'extra-bags', '30.00'); // added after the run
    await charge(job, 'out-of-area', '6.00'); // added on the invoice
    await charge(job, 'contamination', '90.00', 'pending'); // not yet approved
    await charge(job, 'fuel-levy', '15.00', 'rejected');

    const { data } = await jobRepository.list({ page: 1, pageSize: 20 }, OFFICE_SCOPE);

    expect(data[0]?.totalExGst).toBe('312.40');
  });

  it('keeps the booked price on a job with no charge lines', async () => {
    if (!reachable) return;
    await seedJob({ totalExGst: D('250.00') });

    const { data } = await jobRepository.list({ page: 1, pageSize: 20 }, OFFICE_SCOPE);

    expect(data[0]?.totalExGst).toBe('250.00');
  });

  it('counts only the fee on a futile job', async () => {
    if (!reachable) return;
    const job = await seedJob({ status: 'futile' });
    await charge(job, 'service-fee', '220.00');
    await charge(job, 'futile-pickup', '120.00');

    const { data } = await jobRepository.list({ page: 1, pageSize: 20 }, OFFICE_SCOPE);

    expect(data[0]?.totalExGst).toBe('120.00');
  });
});

describe('2 — the customers grid counts open jobs', () => {
  async function account(_id: mongoose.Types.ObjectId, name: string, code: string) {
    await AccountModel.collection.insertOne({
      _id,
      code,
      name,
      brandId: BRAND_ID,
      rateCardId: new mongoose.Types.ObjectId(),
      accountType: 'builder',
      poPolicy: 'not-required',
      captureMode: 'area-and-weight',
      status: 'active',
      abn: '51824753556',
      paymentTermsDays: 7,
      primaryZoneId: new mongoose.Types.ObjectId(),
      createdAt: new Date('2026-11-01T00:00:00.000Z'),
    });
  }

  beforeEach(async () => {
    if (!reachable) return;
    await account(ACCOUNT_ID, '30Test Builders Pty Ltd', 'TST030');
    await account(OTHER_ACCOUNT_ID, 'Aardvark Homes', 'AAR001');
    await seedJob({ status: 'booked', createdAt: new Date('2026-11-28T00:00:00.000Z') });
    await seedJob({ status: 'arrived', createdAt: new Date('2026-11-30T00:00:00.000Z') });
    await seedJob({ status: 'completed', createdAt: new Date('2026-11-29T00:00:00.000Z') });
  });

  it('gives each row its open jobs and its latest booking', async () => {
    if (!reachable) return;
    const { data } = await accountRepository.list({ page: 1, pageSize: 20 } as never, {
      accountId: null,
    });
    const mine = data.find((row) => row.code === 'TST030');
    const other = data.find((row) => row.code === 'AAR001');

    expect(mine).toMatchObject({ openJobCount: 2, lastJobAt: '2026-11-30T00:00:00.000Z' });
    expect(other).toMatchObject({ openJobCount: 0, lastJobAt: null });
  });

  it('sorts by open jobs, which used to be ignored', async () => {
    if (!reachable) return;
    const down = await accountRepository.list(
      { page: 1, pageSize: 20, sort: '-openJobCount' } as never,
      { accountId: null },
    );
    const up = await accountRepository.list(
      { page: 1, pageSize: 20, sort: 'openJobCount' } as never,
      { accountId: null },
    );

    expect(down.data.map((row) => row.code)).toEqual(['TST030', 'AAR001']);
    expect(up.data.map((row) => row.code)).toEqual(['AAR001', 'TST030']);
    expect(down.meta.total).toBe(2);
  });

  it('gives the customer page its open jobs too', async () => {
    if (!reachable) return;
    const found = await accountRepository.findById(ACCOUNT_ID.toHexString(), { accountId: null });

    expect(found?.openJobCount).toBe(2);
  });
});

describe('3 — "This month" and the reports start at Sydney midnight', () => {
  it('counts a job finished at 1am Sydney on the 1st', async () => {
    if (!reachable) return;
    // 1 Dec, 2pm in Sydney.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T03:00:00.000Z'));
    // 1 Dec 01:00 Sydney (AEDT, UTC+11) — inside the month, before UTC's.
    await seedJob({ status: 'completed', completedAt: new Date('2026-11-30T14:00:00.000Z') });
    // 30 Nov 23:00 Sydney — last month.
    await seedJob({ status: 'completed', completedAt: new Date('2026-11-30T12:00:00.000Z') });

    const counts = await portalRepository.dashboardCounts(PORTAL_SCOPE);

    expect(counts.completedThisMonth).toBe(1);
  });

  it('reports a Sydney day from its own midnight to the next', async () => {
    if (!reachable) return;
    await seedJob({ status: 'completed', completedAt: new Date('2026-11-30T14:00:00.000Z') }); // 1 Dec 1am
    await seedJob({ status: 'completed', completedAt: new Date('2026-12-01T12:30:00.000Z') }); // 1 Dec 11:30pm
    await seedJob({ status: 'completed', completedAt: new Date('2026-12-01T13:30:00.000Z') }); // 2 Dec 0:30am

    const rows = await reportRepository.volume({
      from: '2026-12-01',
      to: '2026-12-01',
      accountId: null,
      suburb: null,
    } as never);

    expect(rows.reduce((sum, row) => sum + row.jobs, 0)).toBe(2);
  });
});

describe('4 — a cancelled pickup shows no cost in the portal', () => {
  it('nulls the cost of a cancelled pickup that was never billed', async () => {
    if (!reachable) return;
    const job = await seedJob({ status: 'cancelled' });
    await charge(job, 'service-fee', '358.50');

    const { data } = await portalRepository.listJobs({ page: 1, pageSize: 20 }, PORTAL_SCOPE, true);

    expect(data[0]?.totalIncGst).toBeNull();
  });

  it('keeps the futile fee — a real cost', async () => {
    if (!reachable) return;
    const job = await seedJob({ status: 'futile' });
    await charge(job, 'service-fee', '220.00');
    await charge(job, 'futile-pickup', '120.00');

    const { data } = await portalRepository.listJobs({ page: 1, pageSize: 20 }, PORTAL_SCOPE, true);

    expect(data[0]?.totalIncGst).toBe('132.00');
  });

  it('still shows the cost of a cancelled pickup that was invoiced', async () => {
    if (!reachable) return;
    const job = await seedJob({ status: 'cancelled', invoiceStatus: 'invoiced' });
    await charge(job, 'service-fee', '100.00');

    const found = await portalRepository.findJob(job.toHexString(), PORTAL_SCOPE, true, 'nobody');

    expect(found?.totalIncGst).toBe('110.00');
  });
});

describe('5 — a pre-start moves the odometer', () => {
  async function vehicle(odometerKm: number): Promise<string> {
    const created = await VehicleModel.create({
      rego: 'QA1201',
      label: 'QA truck',
      type: 'crane-truck',
      odometerKm,
      registrationExpiresOn: '2027-12-01',
    });
    return created._id.toHexString();
  }

  async function preStart(vehicleId: string, date: string, odometerKm: number) {
    await driverRepository.savePreStart({
      jobId: new mongoose.Types.ObjectId().toHexString(),
      date,
      driverId: new mongoose.Types.ObjectId().toHexString(),
      driverName: 'Test Driver',
      completedAt: new Date(`${date}T21:00:00.000Z`),
      vehicleId,
      vehicleRego: 'QA1201',
      odometerKm,
      failedItems: [],
      items: [],
      itemsChecked: 0,
    });
  }

  it('forward, never back', async () => {
    if (!reachable) return;
    const id = await vehicle(0);

    await preStart(id, '2026-11-30', 20);
    expect((await VehicleModel.findById(id).lean())?.odometerKm).toBe(20);

    await preStart(id, '2026-12-01', 15);
    expect((await VehicleModel.findById(id).lean())?.odometerKm).toBe(20);
  });

  it('spreads the costs over the km driven since logging began', async () => {
    if (!reachable) return;
    const id = await vehicle(1_000);
    const expense = (incurredOn: string, odometerKm: number, amountExGst: string) =>
      vehicleRepository.addExpense({
        vehicleId: id,
        incurredOn,
        odometerKm,
        kind: 'other',
        description: 'Fuel',
        amountExGst,
        supplier: null,
        recordedBy: 'QA',
      } as never);
    await expense('2026-11-01', 1_000, '100.00');
    await expense('2026-11-10', 1_100, '100.00');
    await preStart(id, '2026-11-20', 1_200);

    const found = await vehicleRepository.findById(id);

    // $200 over 1,000 → 1,200 km, not 1,000 → 1,100.
    expect(found?.costPerKm).toBe('1.00');
    expect(found?.odometerKm).toBe(1_200);
  });

  it('measures a late receipt against what was logged by its date', async () => {
    if (!reachable) return;
    const id = await vehicle(1_000);
    await vehicleRepository.addExpense({
      vehicleId: id,
      incurredOn: '2026-11-01',
      odometerKm: 1_050,
      kind: 'other',
      description: 'Fuel',
      amountExGst: '50.00',
      supplier: null,
      recordedBy: 'QA',
    } as never);
    await preStart(id, '2026-11-20', 1_300);

    // Logged after 10 Nov, so the odometer (1,300) is not what it read then.
    expect(await vehicleRepository.readingFloorOn(id, '2026-11-10', 1_300)).toBe(1_050);
    // Nothing logged after 25 Nov: the odometer still applies.
    expect(await vehicleRepository.readingFloorOn(id, '2026-11-25', 1_300)).toBe(1_300);
  });
});

describe('7 and 8 — the portal Pickups filters and search', () => {
  beforeEach(async () => {
    if (!reachable) return;
    await seedJob({ jobNumber: 81_001, serviceLevel: 'urgent', poNumber: '30TEST-PO-9' });
    await seedJob({ jobNumber: 81_002, status: 'completed', suburb: 'Westmead' });
    await seedJob({ jobNumber: 81_003, status: 'cancelled' });
  });

  const numbers = async (query: Record<string, unknown>) =>
    (
      await portalRepository.listJobs(
        { page: 1, pageSize: 20, ...query } as never,
        PORTAL_SCOPE,
        true,
      )
    ).data
      .map((row) => row.jobNumber)
      .sort();

  it('filters by Status', async () => {
    if (!reachable) return;
    expect(await numbers({ state: 'open' })).toEqual([81_001]);
    expect(await numbers({ state: 'completed' })).toEqual([81_002]);
    expect(await numbers({ state: 'cancelled' })).toEqual([81_003]);
  });

  it('filters by Suburb and Urgency', async () => {
    if (!reachable) return;
    expect(await numbers({ suburb: 'Westmead' })).toEqual([81_002]);
    expect(await numbers({ urgent: 'urgent' })).toEqual([81_001]);
    expect(await numbers({ urgent: 'standard' })).toEqual([81_002, 81_003]);
  });

  it('combines Status with Ready confirmed rather than one overwriting the other', async () => {
    if (!reachable) return;
    expect(await numbers({ state: 'completed', readiness: 'pending' })).toEqual([]);
  });

  it('finds a pickup by its number, with or without the #', async () => {
    if (!reachable) return;
    expect(await numbers({ q: '81002' })).toEqual([81_002]);
    expect(await numbers({ q: '#81003' })).toEqual([81_003]);
  });

  it('finds by part of the reference or the site', async () => {
    if (!reachable) return;
    expect(await numbers({ q: 'po-9' })).toEqual([81_001]);
    expect(await numbers({ q: 'church' })).toEqual([81_001, 81_002, 81_003]);
  });
});

describe('10 — part of an invoice number finds the invoice', () => {
  async function invoice(invoiceNumber: number, accountName: string) {
    await InvoiceModel.collection.insertOne({
      invoiceNumber,
      kind: 'base',
      status: 'sent',
      accountId: ACCOUNT_ID,
      accountName,
      brandId: BRAND_ID,
      jobId: null,
      jobNumber: null,
      poNumber: null,
      issuedOn: '2026-12-01',
      dueOn: '2099-12-08',
      subtotalExGst: D('100.00'),
      gst: D('10.00'),
      totalIncGst: D('110.00'),
      xeroState: 'not-synced',
      paidAt: null,
      createdAt: new Date(),
    });
  }

  beforeEach(async () => {
    if (!reachable) return;
    await invoice(104_108, '30Test Builders Pty Ltd');
    await invoice(104_130, 'Aardvark Homes');
  });

  const office = async (q: string) =>
    (await invoiceRepository.list({ page: 1, pageSize: 20, q } as never, { accountId: null })).data
      .map((row) => row.invoiceNumber)
      .sort();

  it('finds it by the last digits, the whole number, or as printed', async () => {
    if (!reachable) return;
    expect(await office('4108')).toEqual([104_108]);
    expect(await office('104108')).toEqual([104_108]);
    expect(await office('PGE-104108')).toEqual([104_108]);
  });

  it('does not read a name with digits in it as a number', async () => {
    if (!reachable) return;
    // "30Test" must not also bring back 104130 for holding "30".
    expect(await office('30Test')).toEqual([104_108]);
  });

  it('works the same in the portal', async () => {
    if (!reachable) return;
    const { data } = await listInvoices(ACCOUNT_ID.toHexString(), {
      page: 1,
      pageSize: 20,
      q: '4108',
    });
    expect(data.map((row) => row.invoiceNumber)).toEqual([104_108]);
  });
});

describe('13 — the portal pickup carries its invoices', () => {
  it('lists the sent ones with their prefix, never a draft, never to a supervisor', async () => {
    if (!reachable) return;
    const job = await seedJob({ status: 'completed', invoiceStatus: 'invoiced' });
    const base = {
      accountId: ACCOUNT_ID,
      accountName: '30Test Builders Pty Ltd',
      brandId: BRAND_ID,
      jobId: job,
      poNumber: null,
      issuedOn: '2026-12-01',
      dueOn: '2099-12-08',
      subtotalExGst: D('100.00'),
      gst: D('10.00'),
      totalIncGst: D('110.00'),
      paidAt: null,
    };
    await InvoiceModel.collection.insertMany([
      { ...base, invoiceNumber: 104_108, kind: 'base', status: 'sent' },
      { ...base, invoiceNumber: 104_111, kind: 'additional-charges', status: 'draft' },
    ]);

    const admin = await portalRepository.findJob(job.toHexString(), PORTAL_SCOPE, true, 'x');
    const supervisor = await portalRepository.findJob(job.toHexString(), PORTAL_SCOPE, false, 'x');

    expect(admin?.invoices).toEqual([
      expect.objectContaining({
        invoiceNumber: 104_108,
        invoiceNumberPrefix: 'PGE',
        kind: 'base',
        status: 'sent',
      }),
    ]);
    expect(supervisor?.invoices).toEqual([]);
  });
});

describe('21 — the dispatch board knows a per-kg pickup’s kg', () => {
  it('sends the booked kg and that it is charged per kg', async () => {
    if (!reachable) return;
    await seedJob({
      expectedAreaM2: null,
      expectedWeightKg: 250,
      appliedRate: { weightChargeKind: 'per-kg' },
    });
    await seedJob({ expectedAreaM2: 40 });

    const rows = await runRepository.unallocated('2026-12-01');
    const perKg = rows.find((row) => row.expectedAreaM2 === null);
    const perM2 = rows.find((row) => row.expectedAreaM2 === 40);

    expect(perKg).toMatchObject({ expectedWeightKg: 250, chargedPerKg: true });
    expect(perM2).toMatchObject({ expectedWeightKg: null, chargedPerKg: false });
  });
});

describe('19 — the rate chart’s week starts on its Monday', () => {
  it('turns the earliest completion into that week’s Monday', async () => {
    const { mondayOf } = await import('../src/domains/dashboard/dashboard.repository.js');
    expect(mondayOf('2026-11-06')).toBe('2026-11-02'); // Friday
    expect(mondayOf('2026-10-20')).toBe('2026-10-19'); // Tuesday
    expect(mondayOf('2026-11-30')).toBe('2026-11-30'); // already Monday
    expect(mondayOf('2026-11-29')).toBe('2026-11-23'); // Sunday ends the ISO week
    expect(mondayOf('2027-01-01')).toBe('2026-12-28'); // across a year
  });
});

describe('B — the customer’s PDF names who raised a line only for a driver’s charge', () => {
  it('picks out the lines billed from a driver’s charge, not the office’s or the system’s', async () => {
    if (!reachable) return;
    const { InvoiceLineModel } = await import('../src/domains/invoices/invoice.model.js');
    const job = await seedJob({ status: 'completed' });
    const invoiceId = new mongoose.Types.ObjectId();
    const raise = async (source: string, raisedBy: string | null) => {
      const { insertedId } = await JobChargeModel.collection.insertOne({
        jobId: job,
        code: `${source}-charge`,
        description: `${source} charge`,
        quantity: 1,
        unitRate: D('30.00'),
        amount: D('30.00'),
        source,
        approvalState: 'approved',
        raisedBy,
        raisedAt: new Date(),
      });
      return insertedId;
    };
    const line = async (sourceChargeId: mongoose.Types.ObjectId | null, position: number) => {
      const { insertedId } = await InvoiceLineModel.collection.insertOne({
        invoiceId,
        description: 'line',
        quantity: 1,
        unitRate: D('30.00'),
        amount: D('30.00'),
        raisedBy: sourceChargeId ? 'Somebody' : null,
        sourceChargeId,
        position,
      });
      return insertedId.toHexString();
    };

    const driverLine = await line(await raise('driver', 'Test Driver'), 0);
    await line(await raise('office', 'Test SuperAdmin'), 1);
    await line(await raise('system', 'System'), 2);
    await line(null, 3);

    const ids = await invoiceRepository.driverRaisedLineIds(invoiceId.toHexString());

    expect([...ids]).toEqual([driverLine]);
    await InvoiceLineModel.deleteMany({ invoiceId });
  });

  it('answers an empty set for an invoice with no lines or a bad id', async () => {
    if (!reachable) return;
    expect((await invoiceRepository.driverRaisedLineIds(new mongoose.Types.ObjectId().toHexString())).size).toBe(0);
    expect((await invoiceRepository.driverRaisedLineIds('not-an-id')).size).toBe(0);
  });
});
