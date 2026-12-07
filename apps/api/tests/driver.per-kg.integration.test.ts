import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccountModel } from '../src/domains/accounts/account.model.js';
import { RunModel } from '../src/domains/dispatch/run.model.js';
import { driverRepository } from '../src/domains/driver/driver.repository.js';
import { JobModel } from '../src/domains/jobs/job.model.js';

/**
 * 27 Nov — a job charged per kg, on a real database.
 *
 * Per kg is the RATE CARD's choice, not the account's, so an m²-only account
 * can book one. The phone must still ask for the crane readings: they are what
 * the customer is billed on. And a tip-off must never read a whole-load
 * weighbridge figure (actual, since 16 Nov) back as a crane reading.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_perkg_driver_test';

const DRIVER = new mongoose.Types.ObjectId();
const ZONE = new mongoose.Types.ObjectId();
const ITEM = new mongoose.Types.ObjectId();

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

async function insertAccount(captureMode: 'area-only' | 'area-and-weight') {
  const id = new mongoose.Types.ObjectId();
  // `code` is unique on the collection — one per account, as in real data.
  await AccountModel.collection.insertOne({ _id: id, code: `PK${id.toHexString()}`, captureMode });
  return id;
}

async function insertJob(fields: Record<string, unknown>): Promise<string> {
  const id = new mongoose.Types.ObjectId();
  await JobModel.collection.insertOne({
    _id: id,
    jobNumber: Math.floor(Math.random() * 1e6) + 1,
    status: 'assigned',
    driverId: DRIVER,
    zoneId: ZONE,
    freightItemId: ITEM,
    siteName: 'Lot 1',
    expectedAreaM2: null,
    bagCount: 0,
    recoveredWeightKg: null,
    recoveredWeightBasis: null,
    weightsRecordedAt: null,
    ...fields,
  });
  return id.toHexString();
}

const perKg = { weightChargeKind: 'per-kg' };
const perM2 = { weightChargeKind: 'per-m2' };

describe('asking the driver for kilograms', () => {
  it('asks on a per-kg job even where the account records m² only', async (context) => {
    if (!reachable) context.skip();
    const accountId = await insertAccount('area-only');
    const jobId = await insertJob({ accountId, appliedRate: perKg });

    const stop = await driverRepository.findJobForDriver(jobId, DRIVER.toHexString());
    expect(stop).toMatchObject({
      chargedPerKg: true,
      capturesWeight: true,
      accountRecordsWeight: false,
    });
  });

  it('carries the kg the job was booked at, for the weights screen (30 Nov)', async (context) => {
    if (!reachable) context.skip();
    const accountId = await insertAccount('area-only');
    const jobId = await insertJob({ accountId, appliedRate: perKg, expectedWeightKg: 300 });

    const stop = await driverRepository.findJobForDriver(jobId, DRIVER.toHexString());
    expect(stop).toMatchObject({ chargedPerKg: true, expectedWeightKg: 300 });
  });

  /*
   * 7 Dec — Matt: "Bag weights should be recorded on all jobs for our own
   * data." An m²-priced job on an m²-only account is weighed too; the account
   * setting now only decides what the customer is shown.
   */
  it('asks on an m²-priced job for an m²-only account too (7 Dec)', async (context) => {
    if (!reachable) context.skip();
    const accountId = await insertAccount('area-only');
    const jobId = await insertJob({ accountId, appliedRate: perM2 });

    const stop = await driverRepository.findJobForDriver(jobId, DRIVER.toHexString());
    expect(stop).toMatchObject({
      chargedPerKg: false,
      capturesWeight: true,
      accountRecordsWeight: false,
    });
  });

  it('reads a job priced before snapshots existed as not per kg', async (context) => {
    if (!reachable) context.skip();
    const accountId = await insertAccount('area-and-weight');
    const jobId = await insertJob({ accountId, appliedRate: null });

    const stop = await driverRepository.findJobForDriver(jobId, DRIVER.toHexString());
    expect(stop).toMatchObject({
      chargedPerKg: false,
      capturesWeight: true,
      accountRecordsWeight: true,
    });
  });
});

describe('what a tip-off counts as a crane reading', () => {
  it('re-weighs a whole load, keeps a crane reading, and flags a per-kg stop', async (context) => {
    if (!reachable) context.skip();
    const accountId = await insertAccount('area-only');
    const runId = new mongoose.Types.ObjectId();
    await RunModel.collection.insertOne({
      _id: runId,
      driverId: DRIVER,
      name: 'South Coast morning',
      date: '2026-11-27',
    });

    const done = { accountId, runId, status: 'completed' };
    // Weighed whole at the weighbridge on an earlier docket — never lifted.
    const weighbridge = await insertJob({
      ...done,
      runSequence: 1,
      loadType: 'bagged',
      recoveredWeightKg: 3600,
      recoveredWeightBasis: 'actual',
      weighingMethod: 'weighbridge',
    });
    const crane = await insertJob({
      ...done,
      runSequence: 2,
      loadType: 'bagged',
      recoveredWeightKg: 640,
      recoveredWeightBasis: 'actual',
      weighingMethod: 'crane-scale',
      appliedRate: perKg,
    });
    // Weighed before `weighingMethod` existed — then only ever the crane.
    const legacy = await insertJob({
      ...done,
      runSequence: 3,
      loadType: 'bagged',
      recoveredWeightKg: 410,
      recoveredWeightBasis: 'actual',
    });
    const estimated = await insertJob({
      ...done,
      runSequence: 4,
      loadType: 'hand-load',
      recoveredWeightKg: 900,
      recoveredWeightBasis: 'estimated',
      appliedRate: perKg,
    });

    const run = await driverRepository.stopsForReconciliation(
      runId.toHexString(),
      DRIVER.toHexString(),
    );
    const byId = new Map(run?.stops.map((stop) => [stop.jobId, stop]));

    expect(byId.get(weighbridge)).toMatchObject({ craneScaleKg: null, chargedPerKg: false });
    expect(byId.get(crane)).toMatchObject({ craneScaleKg: 640, chargedPerKg: true });
    expect(byId.get(legacy)).toMatchObject({ craneScaleKg: 410 });
    expect(byId.get(estimated)).toMatchObject({ craneScaleKg: null, chargedPerKg: true });
  });
});
