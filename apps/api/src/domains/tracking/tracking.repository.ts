import { runSharesLocation } from '@plastago/shared';
import mongoose from 'mongoose';
import { UserModel } from '../auth/auth.model.js';
import { RunModel } from '../dispatch/run.model.js';
import { VehicleChoiceModel, VehicleModel } from '../fleet/vehicle.model.js';
import { JobModel } from '../jobs/job.model.js';
import { DriverLocationModel, type LocationSource } from './tracking.model.js';

/**
 * Repository layer — the ONLY file in this domain that touches Mongoose.
 *
 * Reads other domains' collections (runs, jobs, users, vehicles) by reference,
 * the same way `driver.repository` does: a position is about a driver on a run
 * in a truck, and those facts already live in their own collections.
 */

/** A position as stored. */
export interface LocationRow {
  driverId: string;
  runId: string;
  latitude: number;
  longitude: number;
  accuracyMetres: number | null;
  recordedAt: Date;
  receivedAt: Date;
  /** A 30-second ping, or the position a job action carried. */
  source: LocationSource;
}

/** A driver the live map can name. */
export interface DriverRow {
  id: string;
  name: string;
  mobile: string | null;
}

/** The truck a driver is on for the day. */
export interface DayVehicleRow {
  label: string;
  rego: string;
}

/**
 * A safety cap on one read of the day's positions. Five drivers at one ping
 * every 30 seconds for twelve hours is 7,200 rows; this is ten times that, so a
 * runaway phone cannot make the live map unloadable.
 */
const MAX_POINTS_PER_READ = 72_000;

function objectId(id: string): mongoose.Types.ObjectId | null {
  return mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : null;
}

export const trackingRepository = {
  /**
   * The run this driver is working right now on `date`, or null.
   *
   * "Working" is `runSharesLocation` — at least one stop started, at least one
   * still to do. With two runs started (rare: a stop left open on the morning
   * run), the earlier one in the day wins; either is true.
   */
  async startedRunFor(
    driverId: string,
    date: string,
  ): Promise<{ id: string; name: string } | null> {
    const driver = objectId(driverId);
    if (!driver) return null;

    const runs = await RunModel.find({ driverId: driver, date })
      .select({ name: 1 })
      .sort({ sequenceForDay: 1, runNumber: 1 })
      .lean<Array<{ _id: mongoose.Types.ObjectId; name: string }>>();
    if (runs.length === 0) return null;

    const stops = await JobModel.find({ runId: { $in: runs.map((run) => run._id) } })
      .select({ runId: 1, status: 1 })
      .lean<Array<{ runId: mongoose.Types.ObjectId; status: string }>>();

    for (const run of runs) {
      const key = run._id.toHexString();
      const statuses = stops
        .filter((stop) => stop.runId.toHexString() === key)
        .map((stop) => stop.status);
      if (runSharesLocation(statuses)) return { id: key, name: run.name };
    }
    return null;
  },

  async record(input: LocationRow): Promise<void> {
    const driverId = objectId(input.driverId);
    const runId = objectId(input.runId);
    if (!driverId || !runId) return;

    await DriverLocationModel.create({
      driverId,
      runId,
      latitude: input.latitude,
      longitude: input.longitude,
      accuracyMetres: input.accuracyMetres,
      recordedAt: input.recordedAt,
      receivedAt: input.receivedAt,
      source: input.source,
    });
  },

  /**
   * Every position recorded since `since`, oldest first.
   *
   * ⚠️ Read NEWEST first and turned round. Over the cap, the oldest are the
   * ones left out — read oldest first, the cap cut off the newest, and every
   * driver's dot would have stopped where the cap fell.
   */
  async positionsSince(since: Date): Promise<LocationRow[]> {
    const rows = await DriverLocationModel.find({ recordedAt: { $gte: since } })
      .sort({ recordedAt: -1 })
      .limit(MAX_POINTS_PER_READ)
      .lean<
        Array<{
          driverId: mongoose.Types.ObjectId;
          runId: mongoose.Types.ObjectId;
          latitude: number;
          longitude: number;
          accuracyMetres: number | null;
          recordedAt: Date;
          receivedAt: Date;
          source?: LocationSource;
        }>
      >();

    return rows.reverse().map((row) => ({
      driverId: row.driverId.toHexString(),
      runId: row.runId.toHexString(),
      latitude: row.latitude,
      longitude: row.longitude,
      accuracyMetres: row.accuracyMetres,
      recordedAt: row.recordedAt,
      receivedAt: row.receivedAt,
      // Rows from before 7 Dec have no source: they were all pings.
      source: row.source ?? 'ping',
    }));
  },

  /**
   * The drivers the live map lists: every ACTIVE driver, plus anyone who sent a
   * position today and has since been switched off — their route is real.
   */
  async drivers(alsoIds: readonly string[]): Promise<DriverRow[]> {
    const extra = alsoIds.flatMap((id) => {
      const parsed = objectId(id);
      return parsed ? [parsed] : [];
    });

    const rows = await UserModel.find({
      roles: 'driver',
      $or: [{ status: 'active' }, { _id: { $in: extra } }],
    })
      .select({ name: 1, phoneNumber: 1 })
      .sort({ name: 1 })
      .lean<Array<{ _id: mongoose.Types.ObjectId; name: string; phoneNumber?: string | null }>>();

    return rows.map((row) => ({
      id: row._id.toHexString(),
      name: row.name,
      mobile: row.phoneNumber ?? null,
    }));
  },

  /**
   * Each driver's truck for the day: the one they chose, else the one paired
   * with them — unless another driver chose that one today. The same order the
   * driver's own run sheet resolves it in (`resolveVehicle`).
   */
  async vehiclesFor(
    driverIds: readonly string[],
    date: string,
  ): Promise<Map<string, DayVehicleRow>> {
    const ids = driverIds.flatMap((id) => {
      const parsed = objectId(id);
      return parsed ? [parsed] : [];
    });
    if (ids.length === 0) return new Map();

    const [choices, paired] = await Promise.all([
      VehicleChoiceModel.find({ date, driverId: { $in: ids } })
        .select({ driverId: 1, vehicleId: 1 })
        .lean<Array<{ driverId: mongoose.Types.ObjectId; vehicleId: mongoose.Types.ObjectId }>>(),
      VehicleModel.find({ assignedDriverId: { $in: ids } })
        .select({ assignedDriverId: 1, rego: 1, label: 1 })
        .lean<
          Array<{
            _id: mongoose.Types.ObjectId;
            assignedDriverId: mongoose.Types.ObjectId;
            rego: string;
            label: string;
          }>
        >(),
    ]);

    // Whoever chose a paired truck today has it, even if it is not theirs.
    const pairedIds = paired.map((vehicle) => vehicle._id);
    const takenToday = await VehicleChoiceModel.find({ date, vehicleId: { $in: pairedIds } })
      .select({ driverId: 1, vehicleId: 1 })
      .lean<Array<{ driverId: mongoose.Types.ObjectId; vehicleId: mongoose.Types.ObjectId }>>();
    const holderOf = new Map(
      takenToday.map((row) => [row.vehicleId.toHexString(), row.driverId.toHexString()]),
    );

    const chosenVehicles = await VehicleModel.find({
      _id: { $in: choices.map((choice) => choice.vehicleId) },
    })
      .select({ rego: 1, label: 1 })
      .lean<Array<{ _id: mongoose.Types.ObjectId; rego: string; label: string }>>();
    const byId = new Map(chosenVehicles.map((vehicle) => [vehicle._id.toHexString(), vehicle]));

    const result = new Map<string, DayVehicleRow>();
    for (const vehicle of paired) {
      const driverId = vehicle.assignedDriverId.toHexString();
      const holder = holderOf.get(vehicle._id.toHexString());
      if (holder && holder !== driverId) continue;
      result.set(driverId, { label: vehicle.label, rego: vehicle.rego });
    }
    // A choice for the day beats the pairing.
    for (const choice of choices) {
      const vehicle = byId.get(choice.vehicleId.toHexString());
      if (vehicle) {
        result.set(choice.driverId.toHexString(), { label: vehicle.label, rego: vehicle.rego });
      }
    }
    return result;
  },

  /** Run names by id. */
  async runNames(runIds: readonly string[]): Promise<Map<string, string>> {
    const ids = runIds.flatMap((id) => {
      const parsed = objectId(id);
      return parsed ? [parsed] : [];
    });
    if (ids.length === 0) return new Map();

    const rows = await RunModel.find({ _id: { $in: ids } })
      .select({ name: 1 })
      .lean<Array<{ _id: mongoose.Types.ObjectId; name: string }>>();
    return new Map(rows.map((row) => [row._id.toHexString(), row.name]));
  },
};
