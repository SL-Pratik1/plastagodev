import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { InvoiceLineModel, InvoiceModel } from '../src/domains/invoices/invoice.model.js';
import { invoiceRepository } from '../src/domains/invoices/invoice.repository.js';
import { JobChargeModel, JobModel } from '../src/domains/jobs/job.model.js';
import { jobRepository, type JobScope } from '../src/domains/jobs/job.repository.js';

/**
 * Matt's Sortd tickets (Dec) — the two fixes that ARE queries, against a real
 * Mongo. Skips without a local server.
 *
 *  • The jobs search finds a job by part of its PO, alongside the job number
 *    and the word search, with the typed term taken literally.
 *  • The Xero push finds each service-fee line's site through its charge.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
// `dbName` wins over any database in the URI: this never touches a real one.
const TEST_DB = 'plastago_sortd_fixes_2026_12_16_test';

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    reachable = true;
  } catch {
    reachable = false;
    return;
  }
  // The text index and the PO index the search's `$or` needs, built before any query.
  await JobModel.createIndexes();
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

const OFFICE_SCOPE = { accountId: null, bookedByUserId: null, driverId: null };
const CUSTOMER_SCOPE = {
  accountId: ACCOUNT_ID.toHexString(),
  bookedByUserId: null,
  driverId: null,
};

let nextJobNumber = 90_001;

async function seedJob(
  overrides: Record<string, unknown> = {},
): Promise<{ id: mongoose.Types.ObjectId; jobNumber: number }> {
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
    accountName: 'Dulwich Builders Pty Ltd',
    builderName: 'Dulwich Homes',
    siteName: 'Lot 111, 1 Dulwich Place',
    lotNumber: '111',
    addressLine: '1 Dulwich Place',
    suburb: 'Camberwell',
    postcode: '2330',
    zoneId: new mongoose.Types.ObjectId(),
    latitude: -32.47,
    longitude: 151.09,
    accessNotes: '',
    inductionRequired: false,
    craneAvailable: false,
    freightItemId: new mongoose.Types.ObjectId(),
    itemQuantity: 1,
    driverId: null,
    driverName: null,
    runId: null,
    bookedByUserId: null,
    bookedByName: 'Office',
    poNumber: null,
    readyDate: '2026-12-16',
    targetDate: '2026-12-23',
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
    createdAt: new Date('2026-12-10T00:00:00.000Z'),
    ...overrides,
  });
  return { id: _id, jobNumber };
}

/* ── The jobs search finds part of a PO ─────────────────────────────────── */

describe('the jobs search and the customer’s PO', () => {
  beforeEach(async () => {
    if (!reachable) return;
    await JobModel.deleteMany({});
  });

  async function numbers(q: string, scope: JobScope = OFFICE_SCOPE, page = 1, pageSize = 20) {
    const result = await jobRepository.list({ q, page, pageSize }, scope);
    return { numbers: result.data.map((job) => job.jobNumber).sort(), meta: result.meta };
  }

  it('finds a job by part of its PO, any case', async () => {
    if (!reachable) return;
    const po = await seedJob({ poNumber: 'PO-4500123' });
    await seedJob({ poNumber: 'PO-9999' });

    // Digits are never a word search, so this is the PO match alone.
    expect((await numbers('4500123')).numbers).toEqual([po.jobNumber]);
    // A term with letters is ALSO the word search, which (as before) matches
    // the word "PO" in other POs too — the job is found either way.
    expect((await numbers('po-45')).numbers).toContain(po.jobNumber);
    const whole = await jobRepository.list(
      { q: 'PO-4500123', page: 1, pageSize: 20 },
      OFFICE_SCOPE,
    );
    expect(whole.data[0]?.jobNumber).toBe(po.jobNumber);
  });

  it('did not find part of a PO before — the word search alone misses it', async () => {
    if (!reachable) return;
    await seedJob({ poNumber: 'PO-4500123' });

    // The word search matches whole words only: part of the PO finds nothing…
    expect(await JobModel.countDocuments({ $text: { $search: 'X45001' } })).toBe(0);
    await seedJob({ poNumber: 'X450019' });
    expect(await JobModel.countDocuments({ $text: { $search: 'X45001' } })).toBe(0);
    // …and the search box now does.
    expect((await numbers('x45001')).numbers).toHaveLength(1);
    expect((await numbers('45001')).numbers).toHaveLength(2);
  });

  it('still finds a job by its number, with or without the #', async () => {
    if (!reachable) return;
    const job = await seedJob();
    await seedJob();

    expect((await numbers(String(job.jobNumber))).numbers).toEqual([job.jobNumber]);
    expect((await numbers(`#${String(job.jobNumber)}`)).numbers).toEqual([job.jobNumber]);
  });

  it('finds the job numbered so AND a job whose PO holds those digits', async () => {
    if (!reachable) return;
    const job = await seedJob();
    const po = await seedJob({ poNumber: `WO${String(job.jobNumber)}-A` });
    await seedJob({ poNumber: 'WO-1' });

    expect((await numbers(String(job.jobNumber))).numbers).toEqual(
      [job.jobNumber, po.jobNumber].sort(),
    );
  });

  it('still finds jobs by a word of the site, account or suburb', async () => {
    if (!reachable) return;
    const church = await seedJob({ siteName: 'Lot 4, 45 Church Street', poNumber: 'ABC-1' });
    const other = await seedJob({
      siteName: 'Lot 9, 2 Main Road',
      accountName: 'Montana Homes',
      suburb: 'Oran Park',
    });

    expect((await numbers('Church')).numbers).toEqual([church.jobNumber]);
    expect((await numbers('Montana')).numbers).toEqual([other.jobNumber]);
    expect((await numbers('Oran')).numbers).toEqual([other.jobNumber]);
  });

  it('matches a word search and a PO search together, best match first', async () => {
    if (!reachable) return;
    const site = await seedJob({ siteName: 'Lot 3, 12 Gledswood Road' });
    const po = await seedJob({ poNumber: 'GLEDSWOOD-77' });
    await seedJob();

    const result = await jobRepository.list(
      { q: 'Gledswood', page: 1, pageSize: 20 },
      OFFICE_SCOPE,
    );

    expect(result.data.map((job) => job.jobNumber).sort()).toEqual(
      [site.jobNumber, po.jobNumber].sort(),
    );
    expect(result.meta.total).toBe(2);
  });

  it('takes the typed term literally — brackets, dots and slashes are characters', async () => {
    if (!reachable) return;
    const odd = await seedJob({ poNumber: 'WO/77-B (rev)' });
    await seedJob({ poNumber: 'WO77B rev' });

    // Found, and first: the word search also matches "rev" in the other PO.
    const exact = await jobRepository.list(
      { q: 'WO/77-B (rev)', page: 1, pageSize: 20 },
      OFFICE_SCOPE,
    );
    expect(exact.data[0]?.jobNumber).toBe(odd.jobNumber);
    // No word in common with the other PO, so the literal PO match alone.
    expect((await numbers('77-B (')).numbers).toEqual([odd.jobNumber]);
    // A bracket is a character: only the PO that has one.
    expect((await numbers('(')).numbers).toEqual([odd.jobNumber]);
    // As patterns these would match every PO (or throw); as text they match none.
    expect((await numbers('.*')).numbers).toEqual([]);
    expect((await numbers('[a-z]+')).numbers).toEqual([]);
    expect((await numbers('\\d')).numbers).toEqual([]);
    expect((await numbers(')(')).numbers).toEqual([]);
  });

  it('matches only the first 60 characters of a very long term', async () => {
    if (!reachable) return;
    const long = 'X'.repeat(60);
    const job = await seedJob({ poNumber: long });

    expect((await numbers(`${long}TAIL-THAT-IS-NOT-IN-THE-PO`)).numbers).toEqual([job.jobNumber]);
  });

  it('a lone "#" matches no PO at all', async () => {
    if (!reachable) return;
    await seedJob({ poNumber: 'PO-1' });

    expect((await numbers('#')).numbers).toEqual([]);
  });

  it('counts and pages what it finds', async () => {
    if (!reachable) return;
    for (let index = 0; index < 5; index += 1)
      await seedJob({ poNumber: `BATCH-${String(index)}` });
    await seedJob({ poNumber: 'OTHER-1' });

    const first = await numbers('batch', OFFICE_SCOPE, 1, 2);
    const third = await numbers('batch', OFFICE_SCOPE, 3, 2);

    expect(first.meta).toMatchObject({ total: 5, totalPages: 3 });
    expect(first.numbers).toHaveLength(2);
    expect(third.numbers).toHaveLength(1);
  });

  it('never reaches another account’s jobs from the customer’s side', async () => {
    if (!reachable) return;
    const mine = await seedJob({ poNumber: 'PO-4500123' });
    await seedJob({ poNumber: 'PO-4500123-B', accountId: OTHER_ACCOUNT_ID });

    const office = await numbers('4500123');
    const customer = await numbers('4500123', CUSTOMER_SCOPE);

    expect(office.numbers).toHaveLength(2);
    expect(customer.numbers).toEqual([mine.jobNumber]);
    expect(customer.meta.total).toBe(1);
  });
});

/* ── The service-fee line's site, for the Xero push ─────────────────────── */

describe('the service-fee line’s site', () => {
  beforeEach(async () => {
    if (!reachable) return;
    await Promise.all([
      JobModel.deleteMany({}),
      JobChargeModel.deleteMany({}),
      InvoiceModel.deleteMany({}),
      InvoiceLineModel.deleteMany({}),
    ]);
  });

  async function chargeOn(jobId: mongoose.Types.ObjectId, code: string) {
    const _id = new mongoose.Types.ObjectId();
    await JobChargeModel.collection.insertOne({
      _id,
      jobId,
      code,
      description: code,
      quantity: 1,
      unitRate: D('220.00'),
      amount: D('220.00'),
      source: 'system',
      approvalState: 'not-required',
      raisedAt: new Date(),
    });
    return _id;
  }

  async function lineFor(
    invoiceId: mongoose.Types.ObjectId,
    description: string,
    sourceChargeId: mongoose.Types.ObjectId | null,
  ) {
    const _id = new mongoose.Types.ObjectId();
    await InvoiceLineModel.collection.insertOne({
      _id,
      invoiceId,
      sourceChargeId,
      description,
      quantity: 1,
      unitRate: D('220.00'),
      amount: D('220.00'),
    });
    return _id.toHexString();
  }

  it('finds the site of the service-fee line only, through its charge', async () => {
    if (!reachable) return;
    const job = await seedJob();
    const invoiceId = new mongoose.Types.ObjectId();
    const fee = await lineFor(
      invoiceId,
      'Service fee — Sydney',
      await chargeOn(job.id, 'service-fee'),
    );
    const weight = await lineFor(
      invoiceId,
      'Weight charge — Sydney',
      await chargeOn(job.id, 'weight-charge'),
    );
    // Reads like a fee, but typed in by hand: no charge behind it.
    const typed = await lineFor(invoiceId, 'Service fee — Sydney', null);

    const sites = await invoiceRepository.serviceFeeSitesForLines(invoiceId.toHexString());

    expect([...sites.keys()]).toEqual([fee]);
    expect(sites.get(fee)).toEqual({
      lotNumber: '111',
      addressLine: '1 Dulwich Place',
      suburb: 'Camberwell',
    });
    expect(sites.has(weight)).toBe(false);
    expect(sites.has(typed)).toBe(false);
  });

  it('gives the line with no site when its job is gone', async () => {
    if (!reachable) return;
    const invoiceId = new mongoose.Types.ObjectId();
    const fee = await lineFor(
      invoiceId,
      'Service fee — Sydney',
      await chargeOn(new mongoose.Types.ObjectId(), 'service-fee'),
    );

    const sites = await invoiceRepository.serviceFeeSitesForLines(invoiceId.toHexString());

    expect(sites.get(fee)).toBeNull();
    expect(sites.has(fee)).toBe(true);
  });

  it('answers nothing for an id that is not one', async () => {
    if (!reachable) return;
    expect((await invoiceRepository.serviceFeeSitesForLines('nope')).size).toBe(0);
  });
});
