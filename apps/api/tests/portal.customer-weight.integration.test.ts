import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AccountModel } from '../src/domains/accounts/account.model.js';
import { JobModel } from '../src/domains/jobs/job.model.js';
import { portalRepository } from '../src/domains/portal/portal.repository.js';

/**
 * 7 Dec — the kg a customer's portal receives.
 *
 * Matt: *"Bag weights should be recorded on all jobs for our own data. If the
 * customer does not need the data, then they won't receive it."* Every bagged
 * job is weighed now, and a hand load always took a share of the tip-off. A
 * customer shown square metres only must not RECEIVE those kg — nulled by the
 * server, not hidden by the page — except on a job charged per kg, whose kg is
 * what the invoice bills. The same for an administrator and a site supervisor.
 *
 * Real Mongo, because the rule is applied where the job is read. Skips without
 * a local server.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_portal_customer_weight_test';

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    await mongoose.connection.dropDatabase();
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
  await JobModel.collection.deleteMany({});
  await AccountModel.collection.deleteMany({});
});

const SUPERVISOR = new mongoose.Types.ObjectId();
let jobNumber = 64_000;

async function account(captureMode: 'area-only' | 'area-and-weight') {
  const id = new mongoose.Types.ObjectId();
  await AccountModel.collection.insertOne({ _id: id, code: `CW${id.toHexString()}`, captureMode });
  return id;
}

/** A completed, crane-weighed pickup as the jobs collection stores one. */
async function job(
  accountId: mongoose.Types.ObjectId,
  weightChargeKind: 'per-m2' | 'per-kg',
): Promise<string> {
  jobNumber += 1;
  const id = new mongoose.Types.ObjectId();
  await JobModel.collection.insertOne({
    _id: id,
    jobNumber,
    status: 'completed',
    accountId,
    builderName: 'GJ Gardner',
    siteName: `Lot ${String(jobNumber)}`,
    suburb: 'Kellyville',
    zoneId: new mongoose.Types.ObjectId(),
    poNumber: null,
    bookedByName: 'Sam Site',
    bookedByUserId: SUPERVISOR,
    readyDate: '2026-12-01',
    targetDate: '2026-12-08',
    serviceLevel: 'standard',
    expectedAreaM2: 400,
    expectedWeightKg: weightChargeKind === 'per-kg' ? 250 : null,
    appliedRate: { weightChargeKind },
    recoveredWeightKg: 615,
    recoveredWeightBasis: 'actual',
    bagCount: 3,
    freightItemId: new mongoose.Types.ObjectId(),
    itemQuantity: 1,
    totalIncGst: mongoose.Types.Decimal128.fromString('330.00'),
    completedAt: new Date('2026-12-03T02:00:00.000Z'),
    arrivedAt: null,
    driverName: 'Dan Driver',
    notes: '',
    runId: null,
  });
  return id.toHexString();
}

const PAGE = { page: 1, pageSize: 20 };

/** What an administrator, and a site supervisor, are sent for one account. */
async function bothViews(accountId: mongoose.Types.ObjectId, jobId: string) {
  const admin = { accountId: accountId.toHexString(), bookedByUserId: null };
  const supervisor = {
    accountId: accountId.toHexString(),
    bookedByUserId: SUPERVISOR.toHexString(),
  };

  const [adminList, adminJob, supervisorList, supervisorJob] = await Promise.all([
    portalRepository.listJobs(PAGE, admin, true),
    portalRepository.findJob(jobId, admin, true, 'viewer'),
    portalRepository.listJobs(PAGE, supervisor, false),
    portalRepository.findJob(jobId, supervisor, false, 'viewer'),
  ]);

  return [
    adminList.data[0]?.recoveredWeightKg,
    adminJob?.recoveredWeightKg,
    supervisorList.data[0]?.recoveredWeightKg,
    supervisorJob?.recoveredWeightKg,
  ];
}

describe('the kg a customer’s portal receives (7 Dec)', () => {
  it('sends none for a customer shown square metres only', async ({ skip }) => {
    if (!reachable) skip();
    const accountId = await account('area-only');
    const jobId = await job(accountId, 'per-m2');

    expect(await bothViews(accountId, jobId)).toEqual([null, null, null, null]);
  });

  it('sends the kg on a job charged per kg, whatever the account shows', async ({ skip }) => {
    if (!reachable) skip();
    const accountId = await account('area-only');
    const jobId = await job(accountId, 'per-kg');

    expect(await bothViews(accountId, jobId)).toEqual([615, 615, 615, 615]);
  });

  it('sends every kg for a customer shown m² and kg', async ({ skip }) => {
    if (!reachable) skip();
    const accountId = await account('area-and-weight');
    const jobId = await job(accountId, 'per-m2');

    expect(await bothViews(accountId, jobId)).toEqual([615, 615, 615, 615]);
  });

  it('still sends the kg the customer booked a per-kg pickup at', async ({ skip }) => {
    if (!reachable) skip();
    const accountId = await account('area-only');
    const jobId = await job(accountId, 'per-kg');

    const found = await portalRepository.findJob(
      jobId,
      { accountId: accountId.toHexString(), bookedByUserId: null },
      true,
      'viewer',
    );
    expect(found?.expectedWeightKg).toBe(250);
  });
});
