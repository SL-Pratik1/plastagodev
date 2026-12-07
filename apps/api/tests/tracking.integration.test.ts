import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RunModel } from '../src/domains/dispatch/run.model.js';
import { VehicleChoiceModel, VehicleModel } from '../src/domains/fleet/vehicle.model.js';
import { JobModel } from '../src/domains/jobs/job.model.js';
import { DriverLocationModel } from '../src/domains/tracking/tracking.model.js';
import { trackingRepository } from '../src/domains/tracking/tracking.repository.js';
import { trackingService } from '../src/domains/tracking/tracking.service.js';

/**
 * The live driver map (25 Nov) against a real Mongo — skips where there is none.
 *
 * What a fake repository cannot show: which run the FILTERS find started, and
 * that the collection really deletes positions after 7 days.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_tracking_test';

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    reachable = true;
    await DriverLocationModel.createIndexes();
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
  await Promise.all([
    RunModel.deleteMany({}),
    JobModel.deleteMany({}),
    DriverLocationModel.deleteMany({}),
    VehicleModel.deleteMany({}),
    VehicleChoiceModel.deleteMany({}),
  ]);
});

const DATE = '2026-11-25';
const DRIVER = new mongoose.Types.ObjectId();
const OTHER_DRIVER = new mongoose.Types.ObjectId();

/** A run for `driverId` on `date` with one stop per status asked for. */
async function runWithStops(
  statuses: string[],
  options: { driverId?: mongoose.Types.ObjectId; date?: string; sequenceForDay?: number } = {},
): Promise<string> {
  const run = await RunModel.create({
    runNumber: Math.floor(Math.random() * 1_000_000) + 1,
    name: `Run ${String(options.sequenceForDay ?? 1)}`,
    date: options.date ?? DATE,
    status: 'assigned',
    driverId: options.driverId ?? DRIVER,
    driverName: 'Test Driver',
    sequenceForDay: options.sequenceForDay ?? 1,
  });

  // Raw inserts: only `runId` and `status` matter to the rule under test.
  await JobModel.collection.insertMany(
    statuses.map((status, index) => ({
      jobNumber: 70_000 + Math.floor(Math.random() * 10_000) + index,
      runId: run._id,
      runSequence: index + 1,
      status,
      driverId: options.driverId ?? DRIVER,
    })),
  );

  return run._id.toHexString();
}

describe('tracking repository', () => {
  it('finds no started run before the first stop is started', async ({ skip }) => {
    if (!reachable) skip();
    await runWithStops(['assigned', 'assigned']);

    expect(await trackingRepository.startedRunFor(DRIVER.toHexString(), DATE)).toBeNull();
  });

  it('finds the run once a stop is on the way', async ({ skip }) => {
    if (!reachable) skip();
    const runId = await runWithStops(['in-transit', 'assigned']);

    expect(await trackingRepository.startedRunFor(DRIVER.toHexString(), DATE)).toEqual({
      id: runId,
      name: 'Run 1',
    });
  });

  it('lets go when the last stop is done', async ({ skip }) => {
    if (!reachable) skip();
    await runWithStops(['completed', 'futile']);

    expect(await trackingRepository.startedRunFor(DRIVER.toHexString(), DATE)).toBeNull();
  });

  it('finds the afternoon run once the morning one is finished', async ({ skip }) => {
    if (!reachable) skip();
    await runWithStops(['completed', 'completed'], { sequenceForDay: 1 });
    const afternoon = await runWithStops(['completed', 'assigned'], { sequenceForDay: 2 });

    expect(await trackingRepository.startedRunFor(DRIVER.toHexString(), DATE)).toMatchObject({
      id: afternoon,
    });
  });

  it("ignores another day's run and another driver's run", async ({ skip }) => {
    if (!reachable) skip();
    await runWithStops(['in-transit', 'assigned'], { date: '2026-11-24' });
    await runWithStops(['in-transit', 'assigned'], { driverId: OTHER_DRIVER });

    expect(await trackingRepository.startedRunFor(DRIVER.toHexString(), DATE)).toBeNull();
  });

  it('refuses an id that is not one', async ({ skip }) => {
    if (!reachable) skip();
    expect(await trackingRepository.startedRunFor('not-an-id', DATE)).toBeNull();
  });

  it('deletes positions 7 days after they were recorded (TTL index)', async ({ skip }) => {
    if (!reachable) skip();
    const indexes = await DriverLocationModel.collection.indexes();
    const ttl = indexes.find((index) => index.name === 'expire_after_retention');

    expect(ttl?.key).toEqual({ recordedAt: 1 });
    expect(ttl?.expireAfterSeconds).toBe(7 * 24 * 60 * 60);
  });

  it('records and reads back positions oldest first, from a given instant', async ({ skip }) => {
    if (!reachable) skip();
    const runId = await runWithStops(['in-transit']);
    const base = new Date('2026-11-25T00:00:00.000Z');
    const at = (minutes: number) => new Date(base.getTime() + minutes * 60_000);

    for (const minutes of [5, -30, 1]) {
      await trackingRepository.record({
        driverId: DRIVER.toHexString(),
        runId,
        latitude: -33.9,
        longitude: 150.7 + minutes / 1000,
        accuracyMetres: null,
        recordedAt: at(minutes),
        receivedAt: at(minutes),
        source: minutes === 5 ? 'action' : 'ping',
      });
    }

    const rows = await trackingRepository.positionsSince(at(0));
    expect(rows.map((row) => row.recordedAt.toISOString())).toEqual([
      at(1).toISOString(),
      at(5).toISOString(),
    ]);
    expect(rows[0]).toMatchObject({
      driverId: DRIVER.toHexString(),
      runId,
      accuracyMetres: null,
      source: 'ping',
    });
    expect(rows[1]?.source).toBe('action');
  });

  it('reads a row from before 7 Dec (no source) as a ping', async ({ skip }) => {
    if (!reachable) skip();
    const runId = await runWithStops(['in-transit']);
    const at = new Date('2026-11-25T01:00:00.000Z');
    await DriverLocationModel.collection.insertOne({
      driverId: DRIVER,
      runId: new mongoose.Types.ObjectId(runId),
      latitude: -33.9,
      longitude: 150.7,
      accuracyMetres: 9,
      recordedAt: at,
      receivedAt: at,
    });

    const [only] = await trackingRepository.positionsSince(new Date('2026-11-25T00:00:00.000Z'));
    expect(only?.source).toBe('ping');
  });

  it('puts an action position on the map once the action has started the run', async ({ skip }) => {
    if (!reachable) skip();
    // 10:00 in Sydney on 25 Nov — the DATE the runs are made for.
    const now = new Date('2026-11-24T23:00:00.000Z');
    const action = {
      driverId: DRIVER.toHexString(),
      occurredAt: now.toISOString(),
      position: { latitude: -33.95, longitude: 150.75, accuracyMetres: 6 },
    };

    // Before "Start driving" is written: nothing.
    const runId = await runWithStops(['assigned', 'assigned']);
    await trackingService.recordActionPosition(action, now);
    expect(await DriverLocationModel.countDocuments()).toBe(0);

    // "Start driving" written, then the call: the run it started is found.
    await JobModel.collection.updateOne(
      { runId: new mongoose.Types.ObjectId(runId), runSequence: 1 },
      { $set: { status: 'in-transit' } },
    );
    await trackingService.recordActionPosition(action, now);

    const stored = await DriverLocationModel.find().lean();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ latitude: -33.95, longitude: 150.75, source: 'action' });
    expect(stored[0]?.runId.toHexString()).toBe(runId);
  });

  it('keeps the NEWEST positions when a read hits the cap', async ({ skip }) => {
    if (!reachable) skip();
    const runId = new mongoose.Types.ObjectId();
    const base = new Date('2026-11-25T00:00:00.000Z');
    const second = (n: number) => new Date(base.getTime() + n * 1000);

    // One over the cap: the oldest is the one left out, never the newest.
    const total = 72_001;
    const docs = Array.from({ length: total }, (_, index) => ({
      driverId: DRIVER,
      runId,
      latitude: -33.9,
      longitude: 150.7,
      accuracyMetres: null,
      recordedAt: second(index),
      receivedAt: second(index),
      source: 'ping',
    }));
    await DriverLocationModel.collection.insertMany(docs, { ordered: false });

    const rows = await trackingRepository.positionsSince(base);
    expect(rows).toHaveLength(72_000);
    expect(rows[0]?.recordedAt.toISOString()).toBe(second(1).toISOString());
    expect(rows.at(-1)?.recordedAt.toISOString()).toBe(second(total - 1).toISOString());
  }, 60_000);

  it('gives the truck chosen today over the paired one, and not a paired truck someone else took', async ({
    skip,
  }) => {
    if (!reachable) skip();
    await VehicleModel.collection.insertOne({
      rego: 'PAIRED1',
      label: 'Paired Hino',
      assignedDriverId: DRIVER,
    });
    const chosen = await VehicleModel.collection.insertOne({
      rego: 'CHOSEN1',
      label: 'Chosen Isuzu',
    });
    const othersPaired = await VehicleModel.collection.insertOne({
      rego: 'OTHER1',
      label: 'Other Fuso',
      assignedDriverId: OTHER_DRIVER,
    });

    // Without a choice: the paired truck.
    let vehicles = await trackingRepository.vehiclesFor([DRIVER.toHexString()], DATE);
    expect(vehicles.get(DRIVER.toHexString())).toEqual({ label: 'Paired Hino', rego: 'PAIRED1' });

    // Chosen today: that one.
    await VehicleChoiceModel.collection.insertOne({
      date: DATE,
      driverId: DRIVER,
      driverName: 'Test Driver',
      vehicleId: chosen.insertedId,
    });
    // Somebody else chose OTHER_DRIVER's paired truck today, so it is not his.
    await VehicleChoiceModel.collection.insertOne({
      date: DATE,
      driverId: new mongoose.Types.ObjectId(),
      driverName: 'Someone Else',
      vehicleId: othersPaired.insertedId,
    });

    vehicles = await trackingRepository.vehiclesFor(
      [DRIVER.toHexString(), OTHER_DRIVER.toHexString()],
      DATE,
    );
    expect(vehicles.get(DRIVER.toHexString())).toEqual({ label: 'Chosen Isuzu', rego: 'CHOSEN1' });
    expect(vehicles.has(OTHER_DRIVER.toHexString())).toBe(false);
  });
});
