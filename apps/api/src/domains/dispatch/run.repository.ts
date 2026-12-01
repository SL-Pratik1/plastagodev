import {
  FINISHED_STOP_STATUSES,
  type JobStatus,
  type LocationSource,
  type Run,
  type RunStatus,
  type RunStopSummary,
  type RunTipOff,
  type UnallocatedJob,
} from '@plastago/shared';
import mongoose from 'mongoose';
import { UNKNOWN_ZONE_LABEL, zoneLabels } from '../settings/zone-lookup.js';
import { JobModel } from '../jobs/job.model.js';
import { freightItemRepository } from '../freight-items/freight-item.repository.js';
import { getStorage } from '../../integrations/storage.js';
import { VehicleChoiceModel, VehicleModel } from '../fleet/vehicle.model.js';
import { RunModel, RunTipOffModel } from './run.model.js';
import { isChargedPerKg } from '../driver/weight-readings.js';

/**
 * Repository layer — the ONLY file in this domain that touches Mongoose
 * (§6A.3 #5).
 *
 * ── Why there is no scope parameter here ──────────────────────────────────
 * Runs are internal. A customer never sees one — they see their own job's
 * status, not which truck it is on or who else is on that truck. So unlike
 * jobs and accounts there is no `RunScope`: the router refuses customer roles
 * outright, which is a boundary a missing filter cannot quietly widen.
 */

/** A run plus the stops hanging off it, ready to map. */
interface RawRun {
  _id: mongoose.Types.ObjectId;
  runNumber: number;
  name: string;
  date: string;
  status: RunStatus;
  driverId: mongoose.Types.ObjectId | null;
  driverName: string | null;
  sequenceForDay: number | null;
  optimisedAt: Date | null;
}

interface RawStop {
  _id: mongoose.Types.ObjectId;
  jobNumber: number;
  runSequence: number | null;
  status: RunStopSummary['status'];
  accountName: string;
  builderName: string;
  siteName: string;
  suburb: string;
  /*
   * ⚠️ What the JOB stores — an ObjectId, and no label. A run sheet shows the
   * zone's CURRENT name, so the label is joined on at read time rather than
   * denormalised onto the job. `appliedRate.zoneLabel` is the frozen one, and
   * it is frozen because it reaches an invoice.
   */
  zoneId: mongoose.Types.ObjectId;
  serviceLevel: RunStopSummary['serviceLevel'];
  readyDate: string;
  targetDate: string;
  expectedAreaM2: number | null;
  /**
   * ⚠️ Optional on the RAW row, required on the contract.
   *
   * A job written before the field existed simply does not have it, and
   * `.lean()` returns the stored document rather than the schema's default.
   * `toStop` coalesces to `suburb`, which is what such a job actually is:
   * booked before anything was geocoded.
   */
  locationSource?: LocationSource;
  bagCount: number;
  /** What is collected — joined to its name for the card (6 Nov). */
  freightItemId: mongoose.Types.ObjectId;
  /** Absent on a job boot has not reached yet — read as 1. */
  itemQuantity?: number;
  /** The kg a per-kg pickup was booked at (16 Nov). */
  expectedWeightKg?: number | null;
  /** How it was priced — `per-kg` makes it a kg job (16 Nov). */
  appliedRate?: { weightChargeKind?: string | null } | null;
}

/** Freight items by id: today's name, and whether counted (6 Nov). */
type ItemLabels = ReadonlyMap<string, { name: string; setPrice: boolean }>;

/**
 * "2 × Hook bin", plasterboard by m², or by kg — the same load fields on every
 * stop shape. The kg since 1 Dec, as the driver's card shows it.
 */
function loadOf(row: RawStop, items: ItemLabels) {
  const item = items.get(String(row.freightItemId));
  return {
    freightItemName: item?.name ?? 'Unknown freight item',
    itemQuantity: row.itemQuantity ?? 1,
    setPriceItem: item?.setPrice ?? false,
    expectedWeightKg: row.expectedWeightKg ?? null,
    chargedPerKg: isChargedPerKg(row),
  };
}

interface RawTipOff {
  runId: mongoose.Types.ObjectId;
  facility: string;
  docketNumber: string | null;
  netKg: number;
  tippedOffAt: Date;
  docketPhotoKey?: string | null;
  vehicleRego?: string | null;
}

export interface CreateRunInput {
  runNumber: number;
  name: string;
  date: string;
  driverId: string | null;
  driverName: string | null;
  sequenceForDay: number | null;
  status: RunStatus;
}

/** Statuses that are still in play — a stop the allocator can still move. */
const OPEN_JOB_STATUSES: JobStatus[] = ['booked', 'assigned', 'in-transit', 'arrived'];

export const runRepository = {
  async findById(runId: string): Promise<Run | null> {
    if (!mongoose.isValidObjectId(runId)) return null;

    const row = await RunModel.findById(runId).lean<RawRun>();
    if (!row) return null;

    const [stops, tipOff, vehicles] = await Promise.all([
      stopsOf([row._id]),
      tipOffOf(row._id),
      vehicleLabelsOf([row]),
    ]);

    return toRun(
      row,
      stops.get(row._id.toHexString()) ?? EMPTY_GROUP,
      tipOff,
      vehicleLabelOf(row, vehicles),
    );
  },

  /**
   * Every run for one date, with its stops.
   *
   * ⚠️ Two queries for the whole board, not two per run. The stops for every run
   * on the date are fetched in ONE query and grouped in memory — the N+1 here
   * would be a query per run on a screen that shows all of them.
   */
  async findByDate(date: string): Promise<Run[]> {
    const rows = await RunModel.find({ date })
      .sort({ sequenceForDay: 1, runNumber: 1 })
      .lean<RawRun[]>();

    if (rows.length === 0) return [];

    const ids = rows.map((row) => row._id);
    const [stops, tipOffs, vehicles] = await Promise.all([
      stopsOf(ids),
      tipOffsOf(ids),
      vehicleLabelsOf(rows),
    ]);

    return rows.map((row) =>
      toRun(
        row,
        stops.get(row._id.toHexString()) ?? EMPTY_GROUP,
        tipOffs.get(row._id.toHexString()) ?? null,
        vehicleLabelOf(row, vehicles),
      ),
    );
  },

  /**
   * The runs the board shows: every run not yet completed, whatever its planned
   * date, plus the runs planned for `date` (the run sheet still prints a
   * completed one). Ordered by planned date.
   *
   * Matt, 21 Oct: *"all the runs that exist, that are not yet completed, should
   * be visible."*
   *
   * ⚠️ Completion is read off the STOPS, not trusted from the stored status. A
   * run whose stops are all finished is reported `closed` here even if no
   * finishing path closed it yet, and its id comes back in `newlyFinished` so
   * the caller can persist that. One query for the runs, one for their stops.
   */
  async boardRuns(date: string): Promise<{ runs: Run[]; newlyFinished: string[] }> {
    const rows = await RunModel.find({ $or: [{ status: { $ne: 'closed' } }, { date }] })
      .sort({ date: 1, sequenceForDay: 1, runNumber: 1 })
      .lean<RawRun[]>();

    if (rows.length === 0) return { runs: [], newlyFinished: [] };

    const ids = rows.map((row) => row._id);
    const [stops, tipOffs, vehicles] = await Promise.all([
      stopsOf(ids),
      tipOffsOf(ids),
      vehicleLabelsOf(rows),
    ]);

    const newlyFinished: string[] = [];
    const runs: Run[] = [];

    for (const row of rows) {
      const key = row._id.toHexString();
      const group = stops.get(key) ?? EMPTY_GROUP;
      const finished = allFinished(group.stops);

      if (finished && row.status !== 'closed') newlyFinished.push(key);
      // A completed run planned for another day has left the board.
      if (finished && row.date !== date) continue;

      runs.push(
        toRun(
          finished ? { ...row, status: 'closed' } : row,
          group,
          tipOffs.get(key) ?? null,
          vehicleLabelOf(row, vehicles),
        ),
      );
    }

    return { runs, newlyFinished };
  },

  /** Marks runs completed. Only runs whose stops are all finished reach here. */
  async markClosed(runIds: readonly string[]): Promise<void> {
    const ids = runIds
      .filter((id) => mongoose.isValidObjectId(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    if (ids.length === 0) return;

    await RunModel.updateMany({ _id: { $in: ids }, status: { $ne: 'closed' } }, {
      $set: { status: 'closed' },
    });
  },

  /**
   * Completes a run once every stop on it is finished (21 Oct).
   *
   * Called after anything that finishes a stop or takes one off. A run with no
   * stops is NOT completed — it is a run still being built. Returns whether it
   * closed, so a caller can log it.
   */
  async closeIfFinished(runId: string): Promise<boolean> {
    if (!mongoose.isValidObjectId(runId)) return false;
    const _id = new mongoose.Types.ObjectId(runId);

    const [stopCount, openCount] = await Promise.all([
      JobModel.countDocuments({ runId: _id }),
      JobModel.countDocuments({ runId: _id, status: { $nin: [...FINISHED_STOP_STATUSES] } }),
    ]);
    if (stopCount === 0 || openCount > 0) return false;

    const result = await RunModel.updateOne(
      { _id, status: { $ne: 'closed' } },
      { $set: { status: 'closed' } },
    );
    return result.modifiedCount === 1;
  },

  /**
   * How many of a run's stops a driver has started — on the way, on site or
   * done. Reordering and moving the date are allowed only while this is zero.
   */
  async startedStopCount(runId: string): Promise<number> {
    if (!mongoose.isValidObjectId(runId)) return 0;
    return JobModel.countDocuments({
      runId: new mongoose.Types.ObjectId(runId),
      status: { $nin: ['booked', 'assigned'] },
    });
  },

  /** Moves a run to another planned date, with the driver's sequence for that day. */
  async setDate(runId: string, date: string, sequenceForDay: number | null): Promise<boolean> {
    if (!mongoose.isValidObjectId(runId)) return false;
    const result = await RunModel.updateOne(
      { _id: new mongoose.Types.ObjectId(runId), status: { $in: ['planning', 'assigned'] } },
      { $set: { date, sequenceForDay } },
    );
    return result.matchedCount === 1;
  },

  /** The status and staffing of one run, without loading its stops. */
  async findSummary(runId: string): Promise<{
    id: string;
    runNumber: number;
    name: string;
    date: string;
    status: RunStatus;
    driverId: string | null;
    stopCount: number;
  } | null> {
    if (!mongoose.isValidObjectId(runId)) return null;

    const row = await RunModel.findById(runId).lean<RawRun>();
    if (!row) return null;

    const stopCount = await JobModel.countDocuments({ runId: row._id });

    return {
      id: row._id.toHexString(),
      runNumber: row.runNumber,
      name: row.name,
      date: row.date,
      status: row.status,
      driverId: row.driverId ? row.driverId.toHexString() : null,
      stopCount,
    };
  },

  async create(input: CreateRunInput): Promise<string> {
    const created = await RunModel.create({
      runNumber: input.runNumber,
      name: input.name,
      date: input.date,
      status: input.status,
      driverId: input.driverId ? new mongoose.Types.ObjectId(input.driverId) : null,
      driverName: input.driverName,
      sequenceForDay: input.sequenceForDay,
    });

    return created._id.toHexString();
  },

  async rename(runId: string, name: string): Promise<boolean> {
    if (!mongoose.isValidObjectId(runId)) return false;
    const result = await RunModel.updateOne({ _id: runId }, { $set: { name } });
    return result.matchedCount === 1;
  },

  /**
   * Deletes a run and releases its stops.
   *
   * The jobs are NOT deleted — they go back to the unallocated column, which is
   * the only sane reading of "delete this run": the work still has to happen.
   */
  async remove(runId: string): Promise<void> {
    if (!mongoose.isValidObjectId(runId)) return;
    const _id = new mongoose.Types.ObjectId(runId);

    await releaseStops({ runId: _id });
    await Promise.all([RunModel.deleteOne({ _id }), RunTipOffModel.deleteMany({ runId: _id })]);
  },

  /**
   * Puts a job on the end of a run.
   *
   * The filter carries `runId: null`, so a job already on another run is not
   * silently stolen — the caller is told to remove it first. Returns false when
   * nothing matched.
   */
  async addStop(runId: string, jobId: string, sequence: number): Promise<boolean> {
    if (!mongoose.isValidObjectId(runId) || !mongoose.isValidObjectId(jobId)) return false;

    const run = await RunModel.findById(runId).lean<RawRun>();
    if (!run) return false;

    const result = await JobModel.updateOne(
      { _id: new mongoose.Types.ObjectId(jobId), runId: null },
      {
        $set: {
          runId: new mongoose.Types.ObjectId(runId),
          runSequence: sequence,
          // Staffing propagates to the stop: a driver takes whole runs, so a
          // stop added to an already-staffed run inherits its driver.
          driverId: run.driverId,
          driverName: run.driverName,
          ...(run.driverId ? { status: 'assigned' } : {}),
        },
      },
    );

    return result.matchedCount === 1;
  },

  /** What placing a job needs to know about it — or null when there is no such job. */
  async jobForPlacing(
    jobId: string,
  ): Promise<{ jobNumber: number; status: JobStatus; onRun: boolean } | null> {
    if (!mongoose.isValidObjectId(jobId)) return null;
    const row = await JobModel.findById(jobId, { jobNumber: 1, status: 1, runId: 1 }).lean<{
      jobNumber: number;
      status: JobStatus;
      runId?: mongoose.Types.ObjectId | null;
    }>();
    return row ? { jobNumber: row.jobNumber, status: row.status, onRun: Boolean(row.runId) } : null;
  },

  async removeStop(runId: string, jobId: string): Promise<boolean> {
    if (!mongoose.isValidObjectId(runId) || !mongoose.isValidObjectId(jobId)) return false;

    const result = await releaseStops({
      runId: new mongoose.Types.ObjectId(runId),
      _id: new mongoose.Types.ObjectId(jobId),
    });

    return result > 0;
  },

  /**
   * The stops of a run as POINTS, in the sequence they currently sit in (I3).
   *
   * Separate from `stopIds` rather than replacing it: a reorder only needs to
   * know which ids are on the run, and making it carry coordinates it never
   * reads would widen the query on the hottest path for nothing.
   *
   * `locationSource` rides along because the optimiser has to know whether it
   * is being handed real addresses or a list of suburb centres — see
   * `optimiseRun`.
   */
  async stopPoints(
    runId: string,
  ): Promise<{ id: string; latitude: number; longitude: number; locationSource: LocationSource }[]> {
    if (!mongoose.isValidObjectId(runId)) return [];

    const rows = await JobModel.find(
      { runId: new mongoose.Types.ObjectId(runId) },
      { _id: 1, latitude: 1, longitude: 1, locationSource: 1 },
    )
      .sort({ runSequence: 1 })
      .lean<
        {
          _id: mongoose.Types.ObjectId;
          latitude: number;
          longitude: number;
          locationSource?: LocationSource;
        }[]
      >();

    return rows.map((row) => ({
      id: row._id.toHexString(),
      latitude: row.latitude,
      longitude: row.longitude,
      // Absent on every job written before the field existed. Those jobs took
      // the suburb pin, so that is the truthful reading of a missing value.
      locationSource: row.locationSource ?? 'suburb',
    }));
  },

  /** The ids currently on a run, in sequence. Used to validate a reorder. */
  async stopIds(runId: string): Promise<string[]> {
    if (!mongoose.isValidObjectId(runId)) return [];

    const rows = await JobModel.find({ runId: new mongoose.Types.ObjectId(runId) }, { _id: 1 })
      .sort({ runSequence: 1 })
      .lean<Array<{ _id: mongoose.Types.ObjectId }>>();

    return rows.map((row) => row._id.toHexString());
  },

  /**
   * Rewrites the whole sequence.
   *
   * One `bulkWrite` rather than a loop of updates: a partially reordered run has
   * two stops claiming position 3, and the driver's sheet is then in an order
   * nobody chose.
   */
  async resequence(runId: string, jobIds: readonly string[], optimised: boolean): Promise<void> {
    if (jobIds.length === 0) return;

    await JobModel.bulkWrite(
      jobIds.map((jobId, index) => ({
        updateOne: {
          filter: {
            _id: new mongoose.Types.ObjectId(jobId),
            runId: new mongoose.Types.ObjectId(runId),
          },
          update: { $set: { runSequence: index + 1 } },
        },
      })),
    );

    await RunModel.updateOne(
      { _id: new mongoose.Types.ObjectId(runId) },
      { $set: { optimisedAt: optimised ? new Date() : null } },
    );
  },

  /**
   * Staffs a run and propagates the driver to every stop on it.
   *
   * The propagation is what lets the driver app ask "my jobs today" without
   * joining through runs, and what puts a driver's name on the jobs grid.
   *
   * ⚠️ The stamp and the status move are two different writes, over two
   * different sets of stops, and collapsing them back into one is a bug.
   *
   * The stamp has to reach EVERY open stop. A run is unassigned to be edited
   * and then re-assigned, and a stop that had already moved past `booked` by
   * then — someone marked it arrived from the office — came back with no
   * driver on it at all. The run sheet still listed it, because that query
   * goes by `runId`; but `findJobForDriver` filters by `driverId`, so the
   * driver could see the stop and not open it, and every status write against
   * it failed the same filter. A stop you can see and cannot touch is worse
   * than one that is missing.
   *
   * The status move stays gated on `booked` for the opposite reason: that one
   * must never walk a stop BACKWARDS. Sending `arrived` back to `assigned`
   * would discard the driver's own timestamped progress.
   */
  async assign(
    runId: string,
    driverId: string,
    driverName: string,
    sequenceForDay: number,
  ): Promise<boolean> {
    if (!mongoose.isValidObjectId(runId) || !mongoose.isValidObjectId(driverId)) return false;

    const _id = new mongoose.Types.ObjectId(runId);
    const driver = new mongoose.Types.ObjectId(driverId);

    const result = await RunModel.updateOne(
      { _id, status: 'planning' },
      { $set: { driverId: driver, driverName, sequenceForDay, status: 'assigned' } },
    );

    if (result.matchedCount !== 1) return false;

    await JobModel.updateMany(
      { runId: _id, status: { $in: OPEN_JOB_STATUSES } },
      { $set: { driverId: driver, driverName } },
    );

    await JobModel.updateMany({ runId: _id, status: 'booked' }, { $set: { status: 'assigned' } });

    return true;
  },

  /** Takes the driver off a run and its stops, returning it to planning. */
  async unassign(runId: string): Promise<boolean> {
    if (!mongoose.isValidObjectId(runId)) return false;
    const _id = new mongoose.Types.ObjectId(runId);

    const result = await RunModel.updateOne(
      { _id, status: { $in: ['assigned', 'planning'] } },
      { $set: { driverId: null, driverName: null, sequenceForDay: null, status: 'planning' } },
    );

    if (result.matchedCount !== 1) return false;

    await JobModel.updateMany(
      { runId: _id, status: 'assigned' },
      { $set: { driverId: null, driverName: null, status: 'booked' } },
    );

    return true;
  },

  /** Renumbers a driver's runs on one day 1, 2, 3… in their current order. */
  async renumberDriverDay(driverId: string, date: string): Promise<void> {
    if (!mongoose.isValidObjectId(driverId)) return;
    const rows = await RunModel.find(
      { driverId: new mongoose.Types.ObjectId(driverId), date },
      { _id: 1 },
    )
      .sort({ sequenceForDay: 1, runNumber: 1 })
      .lean<Array<{ _id: mongoose.Types.ObjectId }>>();
    if (rows.length === 0) return;

    await RunModel.bulkWrite(
      rows.map((row, index) => ({
        updateOne: { filter: { _id: row._id }, update: { $set: { sequenceForDay: index + 1 } } },
      })),
    );
  },

  /** How many runs this driver already has that day, for `sequenceForDay`. */
  async countDriverRuns(driverId: string, date: string): Promise<number> {
    if (!mongoose.isValidObjectId(driverId)) return 0;
    return RunModel.countDocuments({ driverId: new mongoose.Types.ObjectId(driverId), date });
  },

  /**
   * Jobs waiting to go on a run, for one date.
   *
   * ⚠️ `readyDate` is the filter, not `targetDate`. The allocator is asking
   * "what can I collect today", and a job is collectable once the plasterer has
   * finished — which is what ready means. Anything ready EARLIER is included
   * too, because an unallocated job from last week has not gone away; it is the
   * most urgent thing on the board.
   *
   * Ordered by ready date, oldest first — Matt, 21 Oct: *"rather than sorting
   * by suburb… sort by ready date with the oldest at the top."*
   */
  async unallocated(date: string): Promise<UnallocatedJob[]> {
    const rows = await JobModel.find({
      runId: null,
      status: { $in: OPEN_JOB_STATUSES },
      readyDate: { $lte: date },
    })
      .sort({ readyDate: 1, jobNumber: 1 })
      .lean<RawStop[]>();

    const [zones, items] = await Promise.all([
      zoneLabels(),
      freightItemRepository.labelsByIds(rows.map((row) => String(row.freightItemId))),
    ]);

    return rows.map((row) => ({
      id: row._id.toHexString(),
      jobNumber: row.jobNumber,
      accountName: row.accountName,
      builderName: row.builderName,
      siteName: row.siteName,
      suburb: row.suburb,
      zoneId: row.zoneId.toString(),
      zoneLabel: zones.get(row.zoneId.toString()) ?? UNKNOWN_ZONE_LABEL,
      serviceLevel: row.serviceLevel,
      readyDate: row.readyDate,
      targetDate: row.targetDate,
      expectedAreaM2: row.expectedAreaM2,
      ...loadOf(row, items),
      atRisk: isAtRisk(row.targetDate, row.status),
    }));
  },

  async recordTipOff(
    runId: string,
    input: { facility: string; docketNumber: string | null; netKg: number; tippedOffAt: Date },
  ): Promise<void> {
    const _id = new mongoose.Types.ObjectId(runId);

    // Upsert, so a driver correcting a mistyped docket weight replaces it
    // rather than creating a second docket for one run.
    await RunTipOffModel.updateOne({ runId: _id }, { $set: { ...input, runId: _id } }, { upsert: true });
    await RunModel.updateOne({ _id }, { $set: { status: 'tipped-off' } });
  },
};

/* ── Mapping ─────────────────────────────────────────────────────────────── */

/** A run's stops plus the totals that need the raw rows to compute. */
interface StopGroup {
  stops: RunStopSummary[];
  /** Bags are on the job but not on `RunStopSummary`, so they are summed here. */
  totalBags: number;
}

const EMPTY_GROUP: StopGroup = { stops: [], totalBags: 0 };

/**
 * The truck each run's driver chose for the run's day (5 Nov), keyed
 * `driverId|date`. Two queries for the whole board.
 *
 * ── Why it is looked up, not stored ────────────────────────────────────────
 * A run used to carry `vehicleLabel` as typed text, which nothing but the demo
 * seed ever wrote. Drivers choose their truck each morning (`vehiclechoices`,
 * by id), so the run's truck IS that choice — read here, never copied.
 */
async function vehicleLabelsOf(rows: readonly RawRun[]): Promise<Map<string, string>> {
  const staffed = rows.flatMap((row) =>
    row.driverId ? [{ driverId: row.driverId, date: row.date }] : [],
  );
  if (staffed.length === 0) return new Map();

  const choices = await VehicleChoiceModel.find({ $or: staffed })
    .select({ driverId: 1, date: 1, vehicleId: 1 })
    .lean<
      Array<{ driverId: mongoose.Types.ObjectId; date: string; vehicleId: mongoose.Types.ObjectId }>
    >();
  if (choices.length === 0) return new Map();

  const vehicles = await VehicleModel.find({ _id: { $in: choices.map((choice) => choice.vehicleId) } })
    .select({ label: 1 })
    .lean<Array<{ _id: mongoose.Types.ObjectId; label: string }>>();
  const labels = new Map(vehicles.map((vehicle) => [vehicle._id.toHexString(), vehicle.label]));

  return new Map(
    choices.flatMap((choice) => {
      const label = labels.get(choice.vehicleId.toHexString());
      return label ? [[`${choice.driverId.toHexString()}|${choice.date}`, label] as const] : [];
    }),
  );
}

function vehicleLabelOf(row: RawRun, labels: Map<string, string>): string | null {
  return row.driverId ? (labels.get(`${row.driverId.toHexString()}|${row.date}`) ?? null) : null;
}

function toRun(
  row: RawRun,
  group: StopGroup,
  tipOff: RunTipOff | null,
  vehicleLabel: string | null,
): Run {
  const stops = group.stops;
  const suburbs: string[] = [];
  for (const stop of stops) {
    // Distinct, but in STOP ORDER rather than alphabetical — the board reads
    // them as the shape of the drive.
    if (!suburbs.includes(stop.suburb)) suburbs.push(stop.suburb);
  }

  return {
    id: row._id.toHexString(),
    runNumber: row.runNumber,
    name: row.name,
    date: row.date,
    status: row.status,
    driverId: row.driverId ? row.driverId.toHexString() : null,
    driverName: row.driverName,
    vehicleLabel,
    sequenceForDay: row.sequenceForDay,
    suburbs,
    stops,
    // Stops with no area contribute nothing rather than being read as zero —
    // the fixed-price builder's PO carries no m² at all (Matt, 31:22).
    totalExpectedAreaM2: stops.reduce((sum, stop) => sum + (stop.expectedAreaM2 ?? 0), 0),
    totalBags: group.totalBags,
    optimisedAt: row.optimisedAt ? row.optimisedAt.toISOString() : null,
    tipOff,
  };
}

function toStop(
  row: RawStop,
  zones: ReadonlyMap<string, string>,
  items: ItemLabels,
): RunStopSummary {
  return {
    id: row._id.toHexString(),
    jobNumber: row.jobNumber,
    // A stop with no sequence is a data fault, not a rendering decision. 1 keeps
    // the contract satisfiable; the sort has already put it where it belongs.
    sequence: row.runSequence ?? 1,
    status: row.status,
    accountName: row.accountName,
    builderName: row.builderName,
    siteName: row.siteName,
    suburb: row.suburb,
    zoneId: row.zoneId.toString(),
    zoneLabel: zones.get(row.zoneId.toString()) ?? UNKNOWN_ZONE_LABEL,
    serviceLevel: row.serviceLevel,
    readyDate: row.readyDate,
    targetDate: row.targetDate,
    expectedAreaM2: row.expectedAreaM2,
    ...loadOf(row, items),
    // See the note on `RawStop.locationSource` for why this is coalesced.
    locationSource: row.locationSource ?? 'suburb',
    atRisk: isAtRisk(row.targetDate, row.status),
  };
}

/**
 * `docketPhotoUrl` is a URL, not the storage key.
 *
 * It used to hand back `docketPhotoKey` verbatim — `plastago/runs/…/dockets/x.jpg`
 * — under a field named "Url", so anything rendering it as an image or a link
 * would have fetched a path that does not exist. Presigned here, the way lead
 * attachments and PO documents already are.
 */
async function toTipOff(row: RawTipOff): Promise<RunTipOff> {
  return {
    facility: row.facility,
    docketNumber: row.docketNumber,
    netKg: row.netKg,
    tippedOffAt: row.tippedOffAt.toISOString(),
    docketPhotoUrl: row.docketPhotoKey
      ? await getStorage().presignDownload(row.docketPhotoKey)
      : null,
    vehicleRego: row.vehicleRego ?? null,
  };
}

/* ── Shared queries ──────────────────────────────────────────────────────── */

/** Stops for many runs at once, grouped by run. One query for a whole board. */
async function stopsOf(runIds: mongoose.Types.ObjectId[]): Promise<Map<string, StopGroup>> {
  const [rows, zones] = await Promise.all([
    JobModel.find({ runId: { $in: runIds } })
      .sort({ runSequence: 1 })
      .lean<Array<RawStop & { runId: mongoose.Types.ObjectId }>>(),
    zoneLabels(),
  ]);
  const items = await freightItemRepository.labelsByIds(
    rows.map((row) => String(row.freightItemId)),
  );

  const grouped = new Map<string, StopGroup>();
  for (const row of rows) {
    const key = row.runId.toHexString();
    const group = grouped.get(key) ?? { stops: [], totalBags: 0 };
    group.stops.push(toStop(row, zones, items));
    group.totalBags += row.bagCount;
    grouped.set(key, group);
  }

  return grouped;
}

async function tipOffOf(runId: mongoose.Types.ObjectId): Promise<RunTipOff | null> {
  const row = await RunTipOffModel.findOne({ runId }).lean<RawTipOff>();
  return row ? await toTipOff(row) : null;
}

async function tipOffsOf(
  runIds: mongoose.Types.ObjectId[],
): Promise<Map<string, RunTipOff>> {
  const rows = await RunTipOffModel.find({ runId: { $in: runIds } }).lean<RawTipOff[]>();

  const grouped = new Map<string, RunTipOff>();
  // Sequential rather than `Promise.all`: presigning is local work and a board
  // holds a handful of runs, so the parallelism would buy nothing measurable.
  for (const row of rows) grouped.set(row.runId.toHexString(), await toTipOff(row));
  return grouped;
}

/**
 * Takes stops off a run and returns them to the unallocated column.
 *
 * The driver comes off with the run: a job nobody is on is `booked`, and leaving
 * a stale driver name on it would put it on somebody's app for a run that no
 * longer contains it.
 */
async function releaseStops(filter: Record<string, unknown>): Promise<number> {
  /*
   * ⚠️ Status FIRST, then the release.
   *
   * The status update is selected by the same `runId` the release is about to
   * clear, so doing it second would match nothing and leave every released job
   * stuck at `assigned` with no driver — a job that looks allocated on the grid
   * and appears on nobody's app.
   */
  await JobModel.updateMany({ ...filter, status: 'assigned' }, { $set: { status: 'booked' } });

  // Only a job that had not started is reset above. One already in transit
  // keeps its status — the truck is out, whatever the board says.
  const result = await JobModel.updateMany(filter, {
    $set: {
      runId: null,
      runSequence: null,
      driverId: null,
      driverName: null,
    },
  });

  return result.modifiedCount;
}

/** A run with stops, every one of them finished — see `FINISHED_STOP_STATUSES`. */
function allFinished(stops: readonly RunStopSummary[]): boolean {
  const finished: readonly string[] = FINISHED_STOP_STATUSES;
  return stops.length > 0 && stops.every((stop) => finished.includes(stop.status));
}

/** M3.5 — an open job past its target date. The board highlights these. */
function isAtRisk(targetDate: string, status: JobStatus): boolean {
  if (!OPEN_JOB_STATUSES.includes(status)) return false;
  return targetDate < new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
}
