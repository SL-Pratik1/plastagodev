import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { driverRepository } from '../src/domains/driver/driver.repository.js';
import { JobModel } from '../src/domains/jobs/job.model.js';

/**
 * Matt, 16 Nov: "Weighbridge (for jobs weighed by weighbridge only)" — on a
 * real database. A truck that tipped off carrying one job has weighed that
 * job: ACTUAL, by weighbridge, and so certifiable. A share of a mixed load is
 * ESTIMATED, with no weighing method.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_weighbridge_test';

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

async function insertJob(): Promise<string> {
  const id = new mongoose.Types.ObjectId();
  await JobModel.collection.insertOne({ _id: id, jobNumber: Math.floor(Math.random() * 1e6) + 1 });
  return id.toHexString();
}

describe('writing the tip-off weights', () => {
  it('records a whole load as weighed at the weighbridge, and a share as an estimate', async (context) => {
    if (!reachable) context.skip();
    const alone = await insertJob();
    const shared = await insertJob();

    await driverRepository.applyImputedWeights([
      { jobId: alone, imputedKg: 3600, wholeLoad: true },
      { jobId: shared, imputedKg: 900, wholeLoad: false },
    ]);

    const [a, s] = await Promise.all([
      JobModel.collection.findOne({ _id: new mongoose.Types.ObjectId(alone) }),
      JobModel.collection.findOne({ _id: new mongoose.Types.ObjectId(shared) }),
    ]);
    expect(a).toMatchObject({
      recoveredWeightKg: 3600,
      recoveredWeightBasis: 'actual',
      weighingMethod: 'weighbridge',
    });
    expect(s).toMatchObject({
      recoveredWeightKg: 900,
      recoveredWeightBasis: 'estimated',
      weighingMethod: null,
    });
  });
});
