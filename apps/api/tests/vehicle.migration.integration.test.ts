import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { settleModelInit } from '../src/db/mongo.js';
import { USERS_COLLECTION } from '../src/domains/auth/auth.model.js';
import { RUNS_COLLECTION } from '../src/domains/dispatch/run.model.js';
import { runRepository } from '../src/domains/dispatch/run.repository.js';
import { migrateVehicleLinks } from '../src/domains/fleet/vehicle.migration.js';
import { VEHICLES_COLLECTION, VehicleChoiceModel } from '../src/domains/fleet/vehicle.model.js';
import { vehicleRepository } from '../src/domains/fleet/vehicle.repository.js';

/**
 * Trucks and runs link by id, not by name (5 Nov), on a real database: the
 * boot step that converts old pairings, and the reads that now use the ids.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_vehicle_migration_test';

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    await settleModelInit();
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
  for (const name of [USERS_COLLECTION, VEHICLES_COLLECTION, RUNS_COLLECTION, 'vehiclechoices']) {
    await db().collection(name).deleteMany({});
  }
});

const db = () => mongoose.connection.db!;

async function user(name: string, roles: string[] = ['driver']) {
  const { insertedId } = await db()
    .collection(USERS_COLLECTION)
    .insertOne({ name, role: roles[0], roles, status: 'active' });
  return insertedId;
}

async function truck(rego: string, extra: Record<string, unknown>) {
  const { insertedId } = await db()
    .collection(VEHICLES_COLLECTION)
    .insertOne({ rego, label: `Truck ${rego}`, type: 'crane-truck', active: true, ...extra });
  return insertedId;
}

describe('migrating truck pairings from names to ids', () => {
  it('pairs a name that matches exactly one driver, ignoring case and spaces', async ({ skip }) => {
    if (!reachable) skip();
    const troy = await user('Troy Holm');
    const vehicleId = await truck('BQ12AB', { assignedDriverName: '  troy   HOLM ' });

    const result = await migrateVehicleLinks();

    const stored = await db().collection(VEHICLES_COLLECTION).findOne({ _id: vehicleId });
    expect(stored?.assignedDriverId).toEqual(troy);
    expect(stored).not.toHaveProperty('assignedDriverName');
    expect(result).toMatchObject({ paired: 1, dropped: [] });
  });

  it('drops a pairing it cannot match to exactly one driver, and says which', async ({ skip }) => {
    if (!reachable) skip();
    await user('Sam Lee');
    await user('Sam Lee');
    // An office user with the name is not a driver, so it never counts.
    await user('Ana Ruiz', ['allocator']);
    const twoSams = await truck('AA11AA', { assignedDriverName: 'Sam Lee' });
    const nobody = await truck('BB22BB', { assignedDriverName: 'Ana Ruiz' });

    const result = await migrateVehicleLinks();

    for (const id of [twoSams, nobody]) {
      const stored = await db().collection(VEHICLES_COLLECTION).findOne({ _id: id });
      expect(stored?.assignedDriverId).toBeNull();
      expect(stored).not.toHaveProperty('assignedDriverName');
    }
    expect(result.dropped).toEqual([
      { rego: 'AA11AA', name: 'Sam Lee', reason: 'ambiguous' },
      { rego: 'BB22BB', name: 'Ana Ruiz', reason: 'no-driver' },
    ]);
  });

  it('keeps one truck per driver when two trucks named the same driver', async ({ skip }) => {
    if (!reachable) skip();
    const troy = await user('Troy Holm');
    const first = await truck('AA11AA', { assignedDriverName: 'Troy Holm' });
    const second = await truck('BB22BB', { assignedDriverName: 'Troy Holm' });

    await migrateVehicleLinks();

    const ids = await Promise.all(
      [first, second].map(async (id) =>
        (await db().collection(VEHICLES_COLLECTION).findOne({ _id: id }))?.assignedDriverId ?? null,
      ),
    );
    expect(ids.filter((id) => id !== null)).toEqual([troy]);
  });

  it('removes the typed truck label from runs, and is a no-op the second time', async ({ skip }) => {
    if (!reachable) skip();
    await db()
      .collection(RUNS_COLLECTION)
      .insertOne({ runNumber: 1, name: 'Sydney run 1', date: '2026-11-05', status: 'planning', vehicleLabel: 'Truck 2' });

    expect((await migrateVehicleLinks()).runs).toBe(1);
    expect(await db().collection(RUNS_COLLECTION).countDocuments({ vehicleLabel: { $exists: true } })).toBe(0);
    expect(await migrateVehicleLinks()).toEqual({ paired: 0, dropped: [], runs: 0 });
  });
});

describe('reading by id after the change', () => {
  it('shows the paired driver’s CURRENT name, and finds the truck by their name', async ({ skip }) => {
    if (!reachable) skip();
    const troy = await user('Troy Holm');
    const vehicleId = await truck('BQ12AB', {
      assignedDriverId: troy,
      registrationExpiresOn: '2027-03-31',
      registrationPeriodMonths: 12,
      odometerKm: 1,
      make: 'Isuzu',
      model: 'FVZ',
      notes: '',
    });
    await db().collection(USERS_COLLECTION).updateOne({ _id: troy }, { $set: { name: 'Troy Holmes' } });

    const vehicle = await vehicleRepository.findById(vehicleId.toHexString());
    expect(vehicle).toMatchObject({ assignedDriverId: troy.toHexString(), assignedDriverName: 'Troy Holmes' });

    const found = await vehicleRepository.list({ page: 1, pageSize: 20, q: 'holmes' });
    expect(found.data.map((row) => row.rego)).toEqual(['BQ12AB']);
  });

  it('labels a run with the truck its driver chose that day', async ({ skip }) => {
    if (!reachable) skip();
    const troy = await user('Troy Holm');
    const vehicleId = await truck('BQ12AB', { label: 'Truck 2 — Hino crane' });
    const { insertedId: runId } = await db().collection(RUNS_COLLECTION).insertOne({
      runNumber: 7,
      name: 'Sydney run 1',
      date: '2026-11-05',
      status: 'planning',
      driverId: troy,
      driverName: 'Troy Holm',
      sequenceForDay: 1,
    });

    expect((await runRepository.findById(runId.toHexString()))?.vehicleLabel).toBeNull();

    await VehicleChoiceModel.create({ date: '2026-11-05', vehicleId, driverId: troy, driverName: 'Troy Holm' });
    expect((await runRepository.findById(runId.toHexString()))?.vehicleLabel).toBe('Truck 2 — Hino crane');
    // The same choice on another day labels nothing here.
    expect((await runRepository.findByDate('2026-11-06'))).toEqual([]);
  });
});
