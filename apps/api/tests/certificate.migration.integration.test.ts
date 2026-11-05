import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNTS_COLLECTION } from '../src/domains/accounts/account.model.js';
import { JOBS_COLLECTION } from '../src/domains/jobs/job.model.js';
import { migrateCertificates } from '../src/domains/reports/certificate.migration.js';
import { CERTIFICATES_COLLECTION } from '../src/domains/reports/certificate.model.js';

/**
 * Certificates → kilograms and a brand of their own, on a real database (2 Nov).
 *
 * ⚠️ Runs on every boot, against production. The rows start in the shape
 * production holds today: tonnes rounded to 0.1, no brand, no customer
 * address, no PO and no collection time.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_certificate_migration_test';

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

beforeEach(async () => {
  if (!reachable) return;
  await mongoose.connection.dropDatabase();
});

const db = () => mongoose.connection.db!;
const certificates = () => db().collection(CERTIFICATES_COLLECTION);

const BRAND_ID = new mongoose.Types.ObjectId();
const ACCOUNT_ID = new mongoose.Types.ObjectId();
const JOB_ID = new mongoose.Types.ObjectId();
const COMPLETED_AT = new Date('2026-09-01T05:25:00.000Z');

/** A customer on the PlastaGo brand, with an address, and one completed job with a PO. */
async function seedCustomer(): Promise<void> {
  await db().collection(ACCOUNTS_COLLECTION).insertOne({
    _id: ACCOUNT_ID,
    name: 'PDemo Plastering Co Pty Ltd',
    brandId: BRAND_ID,
    addressLine: 'Level 2, 40 Darcy Road',
    suburb: 'Westmead',
    postcode: '2145',
  });
  await db().collection(JOBS_COLLECTION).insertOne({
    _id: JOB_ID,
    jobNumber: 61_338,
    poNumber: '79901234/56',
    completedAt: COMPLETED_AT,
  });
}

/** A certificate as one was stored before 2 Nov. */
function legacy(overrides: Record<string, unknown> = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    reference: `PG-CERT-2026-${String(Math.floor(Math.random() * 9000) + 1000)}`,
    scope: 'job',
    state: 'issued',
    accountId: ACCOUNT_ID,
    accountName: 'PDemo Plastering Co Pty Ltd',
    jobId: JOB_ID,
    jobNumber: 61_338,
    collectedOn: '2026-09-01',
    tonnesDiverted: 0.3,
    ...overrides,
  };
}

describe('migrating certificates written before 2 Nov', () => {
  it('turns tonnes into whole kilograms and drops the old field', async ({ skip }) => {
    if (!reachable) skip();
    await seedCustomer();
    const small = legacy({ tonnesDiverted: 0.3 });
    const large = legacy({ tonnesDiverted: 4.25 });
    await certificates().insertMany([small, large]);

    const result = await migrateCertificates();

    expect(result.converted).toBe(2);
    const [first, second] = await Promise.all([
      certificates().findOne({ _id: small._id }),
      certificates().findOne({ _id: large._id }),
    ]);
    // 0.3 t is what that certificate said — 300 kg, not a fresh measurement.
    expect(first).toMatchObject({ kgDiverted: 300 });
    expect(second).toMatchObject({ kgDiverted: 4250 });
    expect(first).not.toHaveProperty('tonnesDiverted');
  });

  it('gives each certificate its customer’s brand — the letterhead it printed on', async ({
    skip,
  }) => {
    if (!reachable) skip();
    await seedCustomer();
    const row = legacy();
    await certificates().insertOne(row);

    const result = await migrateCertificates();

    expect(result.branded).toBe(1);
    expect((await certificates().findOne({ _id: row._id }))?.brandId).toEqual(BRAND_ID);
  });

  it('fills a draft’s address, PO and collection time, and leaves an issued one as issued', async ({
    skip,
  }) => {
    if (!reachable) skip();
    await seedCustomer();
    const draft = legacy({ state: 'draft' });
    const issued = legacy({ state: 'issued', jobId: new mongoose.Types.ObjectId() });
    await certificates().insertMany([draft, issued]);

    const result = await migrateCertificates();

    expect(result.draftsFilled).toBe(1);
    expect(await certificates().findOne({ _id: draft._id })).toMatchObject({
      accountAddress: 'Level 2, 40 Darcy Road, Westmead 2145',
      poNumber: '79901234/56',
      collectedAt: COMPLETED_AT,
    });
    // Issued means frozen: it keeps exactly what it was issued with.
    const untouched = await certificates().findOne({ _id: issued._id });
    expect(untouched).not.toHaveProperty('accountAddress');
    expect(untouched).not.toHaveProperty('poNumber');
  });

  it('counts, and leaves, a certificate whose customer has no brand', async ({ skip }) => {
    if (!reachable) skip();
    const orphan = legacy({ accountId: new mongoose.Types.ObjectId() });
    await certificates().insertOne(orphan);

    const result = await migrateCertificates();

    expect(result.unbranded).toBe(1);
    expect(await certificates().findOne({ _id: orphan._id })).not.toHaveProperty('brandId');
  });

  it('does nothing the second time — it runs on every boot', async ({ skip }) => {
    if (!reachable) skip();
    await seedCustomer();
    await certificates().insertMany([legacy({ state: 'draft' }), legacy()]);

    await migrateCertificates();
    const before = await certificates().find().sort({ _id: 1 }).toArray();
    const again = await migrateCertificates();

    expect(again).toEqual({ converted: 0, branded: 0, draftsFilled: 0, unbranded: 0 });
    expect(await certificates().find().sort({ _id: 1 }).toArray()).toEqual(before);
  });
});
