import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrandModel } from '../src/domains/brands/brand.model.js';
import { JobEventModel, JobModel } from '../src/domains/jobs/job.model.js';

/**
 * 7 Dec QA: "Suburb added automatically" is the office's own housekeeping —
 * it tells staff to check a suburb the system added from a booking — so the
 * customer's timeline leaves it out. The "Out of area" step stays: it is what
 * explains the charge on their job.
 */

const { jobRepository } = await import('../src/domains/jobs/job.repository.js');
const { portalRepository } = await import('../src/domains/portal/portal.repository.js');

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
// `dbName` wins over any database in the URI: this never touches a real one.
const TEST_DB = 'plastago_portal_housekeeping_test';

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
const D = (value: string) => mongoose.Types.Decimal128.fromString(value);

beforeEach(async () => {
  if (!reachable) return;
  await Promise.all([
    JobModel.deleteMany({}),
    JobEventModel.deleteMany({}),
    BrandModel.deleteMany({}),
  ]);
  await BrandModel.collection.insertOne({
    _id: BRAND_ID,
    name: 'PlastaGo',
    invoicePrefix: 'PGE',
    active: true,
  });
});

async function seedJob(): Promise<string> {
  const _id = new mongoose.Types.ObjectId();
  await JobModel.collection.insertOne({
    _id,
    jobNumber: 70_101,
    status: 'booked',
    invoiceStatus: 'not-invoiced',
    brandId: BRAND_ID,
    accountId: ACCOUNT_ID,
    accountName: 'Clarendon Homes',
    builderName: 'Clarendon Homes',
    siteName: '15 Kelly Street',
    suburb: 'Scone',
    zoneId: new mongoose.Types.ObjectId(),
    freightItemId: new mongoose.Types.ObjectId(),
    driverId: null,
    runId: null,
    bookedByUserId: null,
    readyDate: '2026-12-08',
    totalExGst: D('600.00'),
    gst: D('60.00'),
    totalIncGst: D('660.00'),
  });
  return _id.toHexString();
}

describe('the customer timeline of a job in an automatically added suburb', () => {
  it('leaves out "Suburb added automatically" and keeps "Out of area"', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    for (const label of ['Job created', 'Suburb added automatically', 'Out of area']) {
      await jobRepository.appendEvent({
        jobId,
        label,
        actor: 'System',
        status: null,
        detail: null,
      });
    }

    const scope = { accountId: ACCOUNT_ID.toHexString(), bookedByUserId: null };
    for (const canSeePricing of [true, false]) {
      const job = await portalRepository.findJob(jobId, scope, canSeePricing, 'viewer');
      const labels = job?.steps.map((step) => step.label) ?? [];
      expect(labels).not.toContain('Suburb added automatically');
      expect(labels).toContain('Out of area');
    }
  });
});
