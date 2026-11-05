import mongoose from 'mongoose';
import { logger } from '../../lib/logger.js';
import { USERS_COLLECTION } from '../auth/auth.model.js';
import { RUNS_COLLECTION } from '../dispatch/run.model.js';
import { VEHICLES_COLLECTION } from './vehicle.model.js';

const log = logger.child({ module: 'vehicle-migration' });

/**
 * Trucks and runs link by id, not by name (5 Nov).
 *
 * ── What it does ────────────────────────────────────────────────────────────
 *  1. Each truck's `assignedDriverName` becomes `assignedDriverId` — but only
 *     when exactly ONE driver has that name (ignoring case and spaces). Two
 *     drivers with the name, or none, and the pairing is dropped rather than
 *     guessed: it is only the fallback for old app builds, and a wrong pairing
 *     files a pre-start against the wrong truck. Dropped ones are logged.
 *  2. Drops the old `assigned_driver` index, which was on the name.
 *  3. Removes `runs.vehicleLabel` — typed text only the demo seed wrote; a
 *     run's truck is now read from its driver's daily choice.
 *
 * ── Why it is safe to run on every boot ────────────────────────────────────
 * Each step only touches documents still in the old shape, so on a migrated
 * database it matches nothing. ⚠️ Raw collections: the models describe the
 * NEW shape and would strip the old field before this could read it.
 */

export interface VehicleMigrationResult {
  /** Trucks now paired by id. */
  paired: number;
  /** Old pairings that could not be matched to exactly one driver, and were dropped. */
  dropped: Array<{ rego: string; name: string; reason: 'no-driver' | 'ambiguous' }>;
  /** Runs that lost their typed truck label. */
  runs: number;
}

export async function migrateVehicleLinks(): Promise<VehicleMigrationResult> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('migrateVehicleLinks needs a connected database');

  const vehicles = db.collection(VEHICLES_COLLECTION);
  const users = db.collection(USERS_COLLECTION);
  const runs = db.collection(RUNS_COLLECTION);

  const result: VehicleMigrationResult = { paired: 0, dropped: [], runs: 0 };

  const old = await vehicles
    .find({ assignedDriverName: { $exists: true } })
    .project<{ _id: mongoose.Types.ObjectId; rego: string; assignedDriverName: unknown }>({
      rego: 1,
      assignedDriverName: 1,
    })
    .toArray();

  if (old.length > 0) {
    const drivers = await users
      .find({ roles: 'driver' })
      .project<{ _id: mongoose.Types.ObjectId; name: string }>({ name: 1 })
      .toArray();
    const byName = new Map<string, mongoose.Types.ObjectId[]>();
    for (const driver of drivers) {
      const key = normalisedName(driver.name);
      byName.set(key, [...(byName.get(key) ?? []), driver._id]);
    }

    for (const vehicle of old) {
      const name = typeof vehicle.assignedDriverName === 'string' ? vehicle.assignedDriverName : '';
      const matches = name.trim() === '' ? [] : (byName.get(normalisedName(name)) ?? []);
      const driverId = matches.length === 1 ? matches[0] : null;

      if (name.trim() !== '' && !driverId) {
        result.dropped.push({
          rego: vehicle.rego,
          name,
          reason: matches.length === 0 ? 'no-driver' : 'ambiguous',
        });
      }

      // One truck per driver, as the pairing always was: the first claim wins.
      const taken = driverId
        ? await vehicles.findOne({ assignedDriverId: driverId, _id: { $ne: vehicle._id } })
        : null;

      await vehicles.updateOne(
        { _id: vehicle._id },
        {
          $set: { assignedDriverId: driverId && !taken ? driverId : null },
          $unset: { assignedDriverName: '' },
        },
      );
      if (driverId && !taken) result.paired += 1;
    }
  }

  await dropIndexIfThere(vehicles, 'assigned_driver');

  const cleared = await runs.updateMany(
    { vehicleLabel: { $exists: true } },
    { $unset: { vehicleLabel: '' } },
  );
  result.runs = cleared.modifiedCount;

  if (result.paired > 0 || result.dropped.length > 0 || result.runs > 0) {
    log.info(result, 'trucks and runs now link by id');
  }
  for (const dropped of result.dropped) {
    log.warn(dropped, 'a truck’s old driver pairing could not be matched to one driver — dropped');
  }
  return result;
}

function normalisedName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

async function dropIndexIfThere(
  collection: mongoose.mongo.Collection,
  name: string,
): Promise<void> {
  try {
    await collection.dropIndex(name);
    log.info({ index: name }, 'old index dropped');
  } catch (error) {
    // 27 = IndexNotFound; 26 = NamespaceNotFound (no collection yet). Both mean "already gone".
    const code = (error as { code?: number }).code;
    if (code !== 27 && code !== 26) throw error;
  }
}
