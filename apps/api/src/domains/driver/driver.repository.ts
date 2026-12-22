import {
  EVIDENCE_PHOTO_SLOTS,
  photoPurpose,
  type ChargeCode,
  type ContaminationExtent,
  type ContaminationType,
  type DefectSeverity,
  type DriverRun,
  type JobStatus,
  type LoadType,
  type PhotoPurpose,
  type RunStop,
  type VehicleType,
  type WeighingMethod,
  type WeightBasis,
} from '@plastago/shared';
import mongoose from 'mongoose';
import { UNKNOWN_ZONE_LABEL, zoneLabels } from '../settings/zone-lookup.js';
import { AccountModel } from '../accounts/account.model.js';
import {
  JobChargeModel,
  JobCommentModel,
  JobEventModel,
  JobModel,
  JobPhotoModel,
  JobPreStartModel,
  JobRiskAssessmentModel,
} from '../jobs/job.model.js';
import { RunModel, RunTipOffModel } from '../dispatch/run.model.js';
import { toDecimal128 } from '../../lib/money.js';
import { VehicleChoiceModel, VehicleModel } from '../fleet/vehicle.model.js';
import { freightItemRepository } from '../freight-items/freight-item.repository.js';
import { parseContaminationNote } from './contamination-note.js';
import { ContaminationReportModel } from './contamination-report.model.js';
import { VehicleDefectModel } from './defect.model.js';
import type { ReconciliationStop } from './tipoff.js';
import { craneReadingOf, isChargedPerKg } from './weight-readings.js';

/**
 * A real ObjectId, written as one. Stricter than `isValidObjectId`, which also
 * accepts any 12-character string — and the phone's `photoIds` are plain strings.
 */
const OBJECT_ID_HEX = /^[0-9a-f]{24}$/i;

/** Collected, so its load is in the truck and on the docket. */
const COLLECTED_STATUSES: ReadonlySet<JobStatus> = new Set<JobStatus>([
  'completed',
  'admin-complete',
]);

/** Still to be collected on this run — not on this docket. */
const OPEN_STATUSES: ReadonlySet<JobStatus> = new Set<JobStatus>([
  'assigned',
  'in-transit',
  'arrived',
]);

/**
 * Repository layer — the ONLY file in this domain that touches Mongoose
 * (§6A.3 #5).
 *
 * ── Everything here is scoped to ONE driver ───────────────────────────────
 * Every read and write takes a `driverId` and folds it into the filter. A
 * driver's phone is the least controlled surface in the product: it is offline
 * half the day, it replays queued actions, and it belongs to somebody who does
 * not work in the office. So the boundary is enforced in the query — a job that
 * is not on this driver's run is never loaded, and therefore cannot be
 * completed, photographed or charged against by mistake or otherwise.
 */

interface RawJobForDriver {
  _id: mongoose.Types.ObjectId;
  jobNumber: number;
  status: JobStatus;
  accountId: mongoose.Types.ObjectId;
  accountName: string;
  builderName: string;
  siteName: string;
  lotNumber: string | null;
  addressLine: string;
  suburb: string;
  postcode: string;
  /*
   * ⚠️ What the JOB stores — an ObjectId, and no name. The zone's name is
   * joined on in `decorate` below, with everything else the driver's screen
   * needs that does not live on the job.
   */
  zoneId: mongoose.Types.ObjectId;
  latitude: number;
  longitude: number;
  locationSource: RunStop['locationSource'];
  accessNotes: string;
  gateHours: string | null;
  inductionRequired: boolean;
  craneAvailable: boolean;
  /** What was booked — the driver's load-type default is bagged or hand load from it. */
  freightItemId: mongoose.Types.ObjectId;
  /** How many of it (6 Nov). Absent on a job boot has not reached yet — read as 1. */
  itemQuantity?: number;
  siteContactName: string | null;
  siteContactMobile: string | null;
  poNumber: string | null;
  notes: string;
  expectedAreaM2: number | null;
  /** The kg it was booked at — a per-kg job's billing figure until a better one (30 Nov). */
  expectedWeightKg?: number | null;
  /** What the ORDER allowed for. Frozen at booking — never the driver's count. */
  bagCount: number;
  /** What the driver found. Null until the weights screen is saved. */
  collectedBagCount: number | null;
  serviceLevel: 'standard' | 'urgent';
  readyDate: string;
  riskAssessmentRequired: boolean;
  recoveredWeightKg: number | null;
  recoveredWeightBasis: WeightBasis | null;
  /** Which scale measured an actual weight (16 Nov). Absent on older jobs. */
  weighingMethod?: WeighingMethod | null;
  /** The frozen price — only its kind is read, to tell a per-kg job (27 Nov). */
  appliedRate?: { weightChargeKind?: string | null } | null;
  /** Per-bag crane readings behind `recoveredWeightKg`. Empty on a hand load. */
  bagWeights?: number[];
  /** When the driver saved the weights screen. Null until they do. */
  weightsRecordedAt: Date | null;
  /** The driver's own bagged/hand-load answer. Null until they save the weights screen. */
  loadType?: LoadType | null;
  runId: mongoose.Types.ObjectId | null;
  runSequence: number | null;
  driverId: mongoose.Types.ObjectId | null;
  arrivedAt: Date | null;
  completedAt: Date | null;
}

/** A job's contamination report, as the service needs it. See `findContaminationReport`. */
export interface ContaminationReportRow {
  reportedAt: Date;
  /** Null only on a report older than the record, whose charge note did not parse. */
  type: ContaminationType | null;
  extent: ContaminationExtent | null;
  note: string | null;
  latitude: number | null;
  longitude: number | null;
  timelineRecordedAt: Date | null;
  /** True when read back from the charge of a report made before the record existed. */
  legacy: boolean;
}

export interface DriverStopRow extends Omit<
  RawJobForDriver,
  'zoneId' | 'loadType' | 'itemQuantity'
> {
  zoneId: RunStop['zoneId'];
  zoneLabel: RunStop['zoneLabel'];
  /** What was booked, by today's name (6 Nov). */
  freightItemName: string;
  /** Counted, not measured — a hook bin (6 Nov). */
  setPriceItem: boolean;
  itemQuantity: number;
  /**
   * Whether the driver is asked for kilograms — on every job since 7 Dec. Matt:
   * *"Bag weights should be recorded on all jobs for our own data."* Kept, and
   * always true, because phones already in the field read it.
   */
  capturesWeight: boolean;
  /**
   * The account's own setting (`captureMode` 'area-and-weight'). It no longer
   * decides what the driver is asked, but it still decides what the server
   * insists on: where weight was always required, an empty list is still
   * refused — see `resolveWeights`. Internal; never sent to the phone.
   */
  accountRecordsWeight: boolean;
  /** Priced per kg (27 Nov) — a bagged one must have every bag weighed. */
  chargedPerKg: boolean;
  loadType: LoadType;
  photoCount: number;
  riskAssessmentDoneAt: Date | null;
}

export const driverRepository = {
  /**
   * Every run allocated to this driver on one date, with their stops.
   *
   * ⚠️ Four queries for the whole day, not one per stop. A driver on a building
   * site is on 4G with two bars, and a run sheet that costs twenty round trips
   * is one that never finishes loading.
   */
  async runSheet(
    driverId: string,
    date: string,
  ): Promise<{
    runs: Array<{
      runId: string;
      runName: string;
      sequenceForDay: number;
      suburbs: string[];
      tipOffRecordedAt: Date | null;
      tipOffKg: number | null;
    }>;
    stops: DriverStopRow[];
  }> {
    if (!mongoose.isValidObjectId(driverId)) return { runs: [], stops: [] };
    const driver = new mongoose.Types.ObjectId(driverId);

    const runs = await RunModel.find({ driverId: driver, date })
      .sort({ sequenceForDay: 1, runNumber: 1 })
      .lean<
        Array<{
          _id: mongoose.Types.ObjectId;
          name: string;
          sequenceForDay: number | null;
          suburbs?: string[];
        }>
      >();

    const runIds = runs.map((run) => run._id);
    if (runIds.length === 0) return { runs: [], stops: [] };

    const [jobs, tipOffs] = await Promise.all([
      JobModel.find({ runId: { $in: runIds } })
        .sort({ runSequence: 1 })
        .lean<RawJobForDriver[]>(),
      // `netKg` is the schema's name for the weighbridge figure — see recordTipOff.
      RunTipOffModel.find({ runId: { $in: runIds } }).lean<
        Array<{ runId: mongoose.Types.ObjectId; netKg: number; tippedOffAt: Date }>
      >(),
    ]);

    const stops = await decorate(jobs);

    const tipOffByRun = new Map(tipOffs.map((row) => [row.runId.toHexString(), row]));

    return {
      runs: runs.map((run) => {
        const tipOff = tipOffByRun.get(run._id.toHexString());
        const runStops = stops.filter(
          (stop) => stop.runId?.toHexString() === run._id.toHexString(),
        );

        return {
          runId: run._id.toHexString(),
          runName: run.name,
          // A run with no driver has no position in anybody's day; one that
          // reached this query has a driver, so 1 is the honest floor.
          sequenceForDay: run.sequenceForDay ?? 1,
          // Recomputed from the stops in order rather than trusted from the run
          // document, so the heading always matches the list underneath it.
          suburbs: [...new Set(runStops.map((stop) => stop.suburb))],
          tipOffRecordedAt: tipOff?.tippedOffAt ?? null,
          tipOffKg: tipOff?.netKg ?? null,
        };
      }),
      stops,
    };
  },

  /**
   * One job, but only if it is on a run this driver is holding.
   *
   * Null when it does not exist OR belongs to someone else — the service turns
   * both into the same 404, because a 403 would confirm the job exists.
   */
  async findJobForDriver(jobId: string, driverId: string): Promise<DriverStopRow | null> {
    if (!mongoose.isValidObjectId(jobId) || !mongoose.isValidObjectId(driverId)) return null;

    const job = await JobModel.findOne({
      _id: new mongoose.Types.ObjectId(jobId),
      // The scope, in the query. See the note at the top of this file.
      driverId: new mongoose.Types.ObjectId(driverId),
    }).lean<RawJobForDriver>();

    if (!job) return null;

    const [decorated] = await decorate([job]);
    return decorated ?? null;
  },

  /**
   * Moves a job's status, but only from the states that make the move sensible.
   *
   * ⚠️ `fromStatuses` is part of the FILTER. A phone replaying a queued action
   * after coming back into signal must not walk a completed job backwards, and
   * two taps on a flaky connection must not both count. Returns false when
   * nothing matched, which the service reads as "already done".
   */
  async transition(input: {
    jobId: string;
    driverId: string;
    to: JobStatus;
    fromStatuses: JobStatus[];
    occurredAt: Date;
    arrivedAt?: Date | null;
    completedAt?: Date | null;
    onSiteMinutes?: number | null;
  }): Promise<boolean> {
    if (!mongoose.isValidObjectId(input.jobId)) return false;

    const set: Record<string, unknown> = { status: input.to };
    if (input.arrivedAt !== undefined) set.arrivedAt = input.arrivedAt;
    if (input.completedAt !== undefined) set.completedAt = input.completedAt;
    if (input.onSiteMinutes !== undefined) set.onSiteMinutes = input.onSiteMinutes;

    const result = await JobModel.updateOne(
      {
        _id: new mongoose.Types.ObjectId(input.jobId),
        driverId: new mongoose.Types.ObjectId(input.driverId),
        status: { $in: input.fromStatuses },
      },
      { $set: set },
    );

    return result.matchedCount === 1;
  },

  /** M4.3 — what the driver captured at the kerb. */
  async recordWeights(input: {
    jobId: string;
    driverId: string;
    /** What the driver counted on site — stored as `collectedBagCount`. */
    bagCount: number;
    loadType: LoadType;
    /** Per-bag readings. Empty on a hand load or an m²-only account. */
    bagWeights: number[];
    craneScaleKg: number | null;
    /** When the driver saved the screen — the phone's clock, so it survives a queued replay. */
    recordedAt: Date;
  }): Promise<boolean> {
    const result = await JobModel.updateOne(
      {
        _id: new mongoose.Types.ObjectId(input.jobId),
        driverId: new mongoose.Types.ObjectId(input.driverId),
      },
      {
        $set: {
          /*
           * ⚠️ `collectedBagCount`, NOT `bagCount`. The allowance copied off
           * the purchase order is what the base invoice is priced on, and
           * overwriting it here is what previously made an overage invisible.
           */
          collectedBagCount: input.bagCount,
          loadType: input.loadType,
          bagWeights: input.bagWeights,
          /*
           * ⚠️ Stamped HERE, when the driver saves — not when the job
           * completes. Completion is blocked until weights are recorded, so
           * deriving this from `completedAt` made the two wait on each other
           * and no job could be finished on the phone at all.
           *
           * Set for a hand load as well, which carries no kilograms: the
           * question is whether the driver answered, not whether a scale was
           * used.
           */
          weightsRecordedAt: input.recordedAt,
          recoveredWeightKg: input.craneScaleKg,
          /*
           * Matt, 56:11 — a crane-weighed load is ACTUAL; anything else is
           * worked out from the weighbridge later and is ESTIMATED. Carried as a
           * field rather than inferred at read time so a certificate issued
           * today still says what it was based on.
           */
          recoveredWeightBasis: input.craneScaleKg === null ? null : 'actual',
          // Matt, 16 Nov — which scale: the crane, here.
          weighingMethod: input.craneScaleKg === null ? null : 'crane-scale',
        },
      },
    );

    return result.matchedCount === 1;
  },

  /**
   * Writes the kilograms the reconciliation worked out (M4.4). A share of the
   * load is ESTIMATED; a whole load — the truck carried only that job (16 Nov)
   * — is ACTUAL, weighed at the weighbridge, and can carry a certificate.
   */
  async applyImputedWeights(
    lines: ReadonlyArray<{ jobId: string; imputedKg: number; wholeLoad?: boolean }>,
  ): Promise<void> {
    if (lines.length === 0) return;

    await JobModel.bulkWrite(
      lines.map((line) => ({
        updateOne: {
          filter: { _id: new mongoose.Types.ObjectId(line.jobId) },
          update: {
            $set: line.wholeLoad
              ? {
                  recoveredWeightKg: line.imputedKg,
                  recoveredWeightBasis: 'actual',
                  weighingMethod: 'weighbridge',
                }
              : {
                  recoveredWeightKg: line.imputedKg,
                  recoveredWeightBasis: 'estimated',
                  weighingMethod: null,
                },
          },
        },
      })),
    );
  },

  /**
   * M4.4 — the driver's docket, written against `runtipoffs`.
   *
   * ⚠️ The field names here are the SCHEMA's, not the driver contract's, and the
   * two differ. `run.model.ts` calls them `netKg`, `docketNumber` and
   * `docketPhotoKey`; the wire calls them `totalKg`, `docketReference` and
   * `docketPhotoId`. Mongoose runs strict by default, so `$set`-ing the wire
   * names silently DROPPED them — the write acknowledged, and the weighbridge
   * figure was never stored. The office path (`run.repository.ts`) always used
   * the schema names, which is why only the driver's tip-off lost its weight.
   *
   * Translate once, here, where the boundary is.
   *
   * `facility` is not asked for on the driver's screen — there is no picker on
   * the Tip-off form, and inventing one would be a UI change nobody asked for.
   * It stays null on this path and the office fills it in; see the note on the
   * schema.
   */
  async recordTipOff(input: {
    runId: string;
    driverId: string;
    date: string;
    totalKg: number;
    docketReference: string;
    docketPhotoKey: string | null;
    tippedOffAt: Date;
    vehicleId: string | null;
    vehicleRego: string | null;
  }): Promise<boolean> {
    // One docket per run (Matt, 43:50). An upsert rather than an insert so a
    // phone replaying a queued action does not create a second one.
    const result = await RunTipOffModel.updateOne(
      { runId: new mongoose.Types.ObjectId(input.runId) },
      {
        $set: {
          runId: new mongoose.Types.ObjectId(input.runId),
          netKg: input.totalKg,
          docketNumber: input.docketReference || null,
          docketPhotoKey: input.docketPhotoKey,
          tippedOffAt: input.tippedOffAt,
          vehicleId: input.vehicleId ? new mongoose.Types.ObjectId(input.vehicleId) : null,
          vehicleRego: input.vehicleRego,
        },
      },
      { upsert: true },
    );

    return result.acknowledged;
  },

  /** The run another docket with this number was recorded on, if any. */
  async docketUsedOnOtherRun(
    docketNumber: string,
    runId: string,
  ): Promise<{ runName: string; date: string } | null> {
    const filter: Record<string, unknown> = { docketNumber };
    if (mongoose.isValidObjectId(runId)) {
      filter.runId = { $ne: new mongoose.Types.ObjectId(runId) };
    }
    const docket = await RunTipOffModel.findOne(filter)
      .select({ runId: 1 })
      .lean<{ runId: mongoose.Types.ObjectId }>();
    if (!docket) return null;

    const run = await RunModel.findById(docket.runId)
      .select({ name: 1, date: 1 })
      .lean<{ name: string; date: string }>();
    return { runName: run?.name ?? 'another run', date: run?.date ?? 'an earlier day' };
  },

  /**
   * The stops on one run, in the shape the reconciliation needs.
   *
   * ⚠️ `stops` is only what was COLLECTED. A tip-off splits the docket across
   * the load actually in the truck; it used to take every job on the run, so a
   * driver tipping off mid-run put weight on stops not yet visited — and on one
   * later marked futile, which collected nothing. `openStops` are the ones still
   * to do, returned so the driver is told this docket leaves them out.
   */
  async stopsForReconciliation(
    runId: string,
    driverId: string,
  ): Promise<{
    runName: string;
    date: string;
    stops: ReconciliationStop[];
    openStops: Array<{ jobId: string; jobNumber: number; siteName: string }>;
  } | null> {
    if (!mongoose.isValidObjectId(runId)) return null;

    const run = await RunModel.findOne({
      _id: new mongoose.Types.ObjectId(runId),
      driverId: new mongoose.Types.ObjectId(driverId),
    }).lean<{ name: string; date: string }>();

    if (!run) return null;

    const onRun = await JobModel.find({ runId: new mongoose.Types.ObjectId(runId) })
      .sort({ runSequence: 1 })
      .lean<
        Array<{
          _id: mongoose.Types.ObjectId;
          jobNumber: number;
          siteName: string;
          status: JobStatus;
          loadType?: LoadType;
          expectedAreaM2: number | null;
          recoveredWeightKg: number | null;
          recoveredWeightBasis: WeightBasis | null;
          weighingMethod?: WeighingMethod | null;
          appliedRate?: { weightChargeKind?: string | null } | null;
        }>
      >();
    const jobs = onRun.filter((job) => COLLECTED_STATUSES.has(job.status));

    return {
      runName: run.name,
      date: run.date,
      openStops: onRun
        .filter((job) => OPEN_STATUSES.has(job.status))
        .map((job) => ({
          jobId: job._id.toHexString(),
          jobNumber: job.jobNumber,
          siteName: job.siteName,
        })),
      stops: jobs.map((job) => ({
        jobId: job._id.toHexString(),
        jobNumber: job.jobNumber,
        siteName: job.siteName,
        loadType: job.loadType ?? 'hand-load',
        expectedAreaM2: job.expectedAreaM2,
        /*
         * Only a CRANE reading counts as measured. An estimated figure is the
         * output of a previous reconciliation, and feeding it back in would
         * compound the estimate every time the driver re-previewed — and so,
         * since 16 Nov, would a whole-load WEIGHBRIDGE figure, which is actual
         * too: re-recording the docket must weigh that job afresh.
         */
        craneScaleKg: craneReadingOf(job),
        chargedPerKg: isChargedPerKg(job),
      })),
    };
  },

  /**
   * Registers a photo and returns its id.
   *
   * The BYTES are not here — they go straight to object storage from the phone
   * (§6A.10 #9). This is the record that says one exists and where.
   */
  /**
   * ⚠️ `slot` is not optional decoration — it is what the shot IS.
   *
   * It used to be absent from this signature while the client faithfully sent
   * it and the schema faithfully validated it, so every photo was stored under
   * the model's `null` default. Nothing errored. The five-shot checklist simply
   * never ticked off: "4 still needed" stayed at four while the driver took
   * photo after photo, each one filed as an anonymous extra.
   */
  async addPhoto(input: {
    jobId: string;
    slot: string | null;
    caption: string;
    takenAt: Date;
    takenBy: string;
    latitude: number | null;
    longitude: number | null;
    storageKey: string;
  }): Promise<string> {
    const created = await JobPhotoModel.create({
      jobId: new mongoose.Types.ObjectId(input.jobId),
      slot: input.slot,
      caption: input.caption,
      takenAt: input.takenAt,
      takenBy: input.takenBy,
      latitude: input.latitude,
      longitude: input.longitude,
      storageKey: input.storageKey,
    });

    return created._id.toHexString();
  },

  /**
   * M4.5 — the phone telling us its PUT landed.
   *
   * Idempotent on purpose: the confirmation is a separate request from the PUT,
   * so it can be retried after a timeout that actually succeeded. The first
   * `uploadedAt` wins, because it is the closest thing we have to when the
   * bytes arrived and a later retry would drift it forward for no reason.
   */
  async markPhotoUploaded(photoId: string, jobId: string, at: Date): Promise<boolean> {
    if (!mongoose.isValidObjectId(photoId)) return false;

    const result = await JobPhotoModel.updateOne(
      {
        _id: new mongoose.Types.ObjectId(photoId),
        jobId: new mongoose.Types.ObjectId(jobId),
        uploadedAt: null,
      },
      { $set: { uploadedAt: at } },
    );

    return result.matchedCount > 0;
  },

  async findPhoto(
    photoId: string,
    jobId: string,
  ): Promise<{ id: string; storageKey: string | null } | null> {
    if (!mongoose.isValidObjectId(photoId)) return null;

    const photo = await JobPhotoModel.findOne({
      _id: new mongoose.Types.ObjectId(photoId),
      jobId: new mongoose.Types.ObjectId(jobId),
    }).lean<{ _id: mongoose.Types.ObjectId; storageKey: string | null }>();

    return photo ? { id: photo._id.toHexString(), storageKey: photo.storageKey ?? null } : null;
  },

  async removePhoto(photoId: string, jobId: string): Promise<boolean> {
    if (!mongoose.isValidObjectId(photoId)) return false;

    const result = await JobPhotoModel.deleteOne({
      _id: new mongoose.Types.ObjectId(photoId),
      jobId: new mongoose.Types.ObjectId(jobId),
    });

    return result.deletedCount === 1;
  },

  async countPhotos(jobId: string): Promise<number> {
    return JobPhotoModel.countDocuments({ jobId: new mongoose.Types.ObjectId(jobId) });
  },

  /**
   * Files the photos a report names as that report's evidence.
   *
   * ── Why ───────────────────────────────────────────────────────────────────
   * The driver web app takes its evidence under the report's own slot. A phone
   * that registers the shot as a plain photo — no slot, its own caption — and
   * then lists it in the report's `photoIds` left nothing on the photo saying
   * what it was. The office picks a charge's evidence by that slot (see
   * `photoPurpose`), so the approval screen said "No photos attached" for a
   * charge the driver HAD photographed, and the job card showed the shot as an
   * ordinary site photo (Matthew, 16 Dec).
   *
   * Only this job's slot-less photos are filed. A checklist shot keeps its slot,
   * because the five-shot checklist is what completing the job rests on.
   * Idempotent, so a replayed report files nothing twice.
   */
  async fileEvidencePhotos(
    jobId: string,
    photoIds: readonly string[],
    purpose: Exclude<PhotoPurpose, 'job'>,
  ): Promise<number> {
    if (!OBJECT_ID_HEX.test(jobId)) return 0;

    const ids = photoIds
      .filter((id) => OBJECT_ID_HEX.test(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    if (ids.length === 0) return 0;

    const result = await JobPhotoModel.updateMany(
      // `slot: null` also matches a row older than the field.
      { jobId: new mongoose.Types.ObjectId(jobId), _id: { $in: ids }, slot: null },
      { $set: { slot: EVIDENCE_PHOTO_SLOTS[purpose] } },
    );

    return result.modifiedCount;
  },

  /**
   * M2.7 — a charge the driver raised, into the approval queue.
   *
   * ⚠️ Always `pending`. A driver reports what they saw; the office decides
   * whether it reaches an invoice, by looking at the photo.
   */
  async raiseCharge(input: {
    jobId: string;
    code: ChargeCode;
    description: string;
    quantity: number;
    unitRate: string;
    amount: string;
    raisedBy: string;
    raisedAt: Date;
    photoCount: number;
    note: string | null;
    /** M4.2 — where the driver was standing. Null for an office-raised charge. */
    latitude: number | null;
    longitude: number | null;
  }): Promise<string> {
    const created = await JobChargeModel.create({
      jobId: new mongoose.Types.ObjectId(input.jobId),
      code: input.code,
      description: input.description,
      quantity: input.quantity,
      unitRate: toDecimal128(input.unitRate),
      amount: toDecimal128(input.amount),
      source: 'driver',
      approvalState: 'pending',
      raisedBy: input.raisedBy,
      raisedAt: input.raisedAt,
      photoCount: input.photoCount,
      note: input.note,
      latitude: input.latitude,
      longitude: input.longitude,
    });

    return created._id.toHexString();
  },

  /**
   * Bring a pending charge into line with a figure the driver has just revised.
   *
   * ── Why this is not `raiseChargeOnce` ────────────────────────────────────
   * A contamination charge is a yes/no event, so raising it at most once is
   * exactly right. An overage is a QUANTITY: a driver who saves four bags and
   * then corrects it to six must not leave a charge for two extras behind, and
   * must not gain a second charge either.
   *
   * ⚠️ An already-decided charge is left alone. Once the office has approved or
   * rejected it a person has acted on that number, and rewriting it underneath
   * them would change an approved amount with no trace. Those cases return
   * `'locked'` so the caller can say so on the timeline instead.
   */
  async syncPendingCharge(input: {
    jobId: string;
    code: ChargeCode;
    description: string;
    quantity: number;
    unitRate: string;
    amount: string;
    raisedBy: string;
    raisedAt: Date;
    note: string | null;
  }): Promise<'created' | 'updated' | 'unchanged' | 'locked'> {
    const jobId = new mongoose.Types.ObjectId(input.jobId);

    const decided = await JobChargeModel.countDocuments({
      jobId,
      code: input.code,
      approvalState: { $in: ['approved', 'rejected'] },
    });
    if (decided > 0) return 'locked';

    const existing = await JobChargeModel.findOne({
      jobId,
      code: input.code,
      approvalState: 'pending',
    }).lean<{ _id: mongoose.Types.ObjectId; quantity: number }>();

    if (!existing) {
      await JobChargeModel.create({
        jobId,
        code: input.code,
        description: input.description,
        quantity: input.quantity,
        unitRate: toDecimal128(input.unitRate),
        amount: toDecimal128(input.amount),
        /*
         * `driver` because it came off the phone, and because that is the
         * source invoicing splits on — this is precisely a charge that needs
         * its own purchase order (M7.3).
         */
        source: 'driver',
        approvalState: 'pending',
        raisedBy: input.raisedBy,
        raisedAt: input.raisedAt,
        photoCount: 0,
        note: input.note,
      });
      return 'created';
    }

    if (existing.quantity === input.quantity) return 'unchanged';

    await JobChargeModel.updateOne(
      { _id: existing._id, approvalState: 'pending' },
      {
        $set: {
          description: input.description,
          quantity: input.quantity,
          unitRate: toDecimal128(input.unitRate),
          amount: toDecimal128(input.amount),
          raisedBy: input.raisedBy,
          raisedAt: input.raisedAt,
          note: input.note,
        },
      },
    );
    return 'updated';
  },

  /**
   * Drops a pending charge that no longer applies — the driver corrected six
   * bags back down to the two the order allowed for.
   *
   * Only ever removes a PENDING row, for the same reason `syncPendingCharge`
   * refuses to rewrite a decided one.
   */
  async removePendingCharge(jobId: string, code: ChargeCode): Promise<boolean> {
    const result = await JobChargeModel.deleteOne({
      jobId: new mongoose.Types.ObjectId(jobId),
      code,
      approvalState: 'pending',
    });
    return result.deletedCount === 1;
  },

  async hasCharge(jobId: string, code: ChargeCode): Promise<boolean> {
    const count = await JobChargeModel.countDocuments({
      jobId: new mongoose.Types.ObjectId(jobId),
      code,
    });
    return count > 0;
  },

  async appendEvent(input: {
    jobId: string;
    at: Date;
    label: string;
    actor: string;
    status: JobStatus | null;
    detail: string | null;
    latitude: number | null;
    longitude: number | null;
  }): Promise<void> {
    await JobEventModel.create({
      jobId: new mongoose.Types.ObjectId(input.jobId),
      at: input.at,
      label: input.label,
      actor: input.actor,
      status: input.status,
      detail: input.detail,
      latitude: input.latitude,
      longitude: input.longitude,
    });
  },

  /**
   * Whether the job's timeline already records it moving INTO `status`.
   *
   * The replay guard for a status event whose write can fail AFTER the status
   * itself changed — see `markFutile`. Keyed on the event's `status`, which is
   * structured, rather than its label, which is copy somebody may reword.
   */
  /**
   * Has this driver already unarrived this job? An unarrive takes the job off
   * their run, so a replay of it can no longer find the job on their sheet —
   * and must still read as the success it was.
   */
  async wasUnarrivedBy(jobId: string, driverName: string): Promise<boolean> {
    if (!mongoose.isValidObjectId(jobId)) return false;

    const found = await JobEventModel.exists({
      jobId: new mongoose.Types.ObjectId(jobId),
      label: 'Unarrived',
      actor: driverName,
    });
    return found !== null;
  },

  async hasStatusEvent(jobId: string, status: JobStatus): Promise<boolean> {
    if (!mongoose.isValidObjectId(jobId)) return false;

    const found = await JobEventModel.exists({
      jobId: new mongoose.Types.ObjectId(jobId),
      status,
    });
    return found !== null;
  },

  /**
   * How many of a job's photos are evidence of one report (see `photoPurpose`).
   *
   * Counted from the photos themselves rather than trusted from the phone,
   * which is what a replay has to do: it no longer has the capture screen's
   * list in hand.
   */
  async countEvidencePhotos(jobId: string, purpose: PhotoPurpose): Promise<number> {
    if (!mongoose.isValidObjectId(jobId)) return 0;

    const rows = await JobPhotoModel.find(
      // Only photos whose bytes arrived: a failed upload is not evidence.
      { jobId: new mongoose.Types.ObjectId(jobId), uploadedAt: { $ne: null } },
      { slot: 1, caption: 1 },
    ).lean<Array<{ slot?: string | null; caption: string }>>();

    return rows.filter((photo) => photoPurpose(photo) === purpose).length;
  },

  /* ── M4.7 · the contamination report ───────────────────────────────────── */

  /**
   * The report on a job, or null when there is none.
   *
   * ── Reports made before the record existed ────────────────────────────────
   * Those left a driver-raised contamination CHARGE and no report row. Reading
   * that charge as the report is what stops a job reported last week offering
   * the form again the day this ships — the charge is only ever raised by a
   * report, so its existence is the fact, and its note (written as
   * "type · extent — note") is the detail where it still parses.
   */
  async findContaminationReport(jobId: string): Promise<ContaminationReportRow | null> {
    if (!mongoose.isValidObjectId(jobId)) return null;
    const _id = new mongoose.Types.ObjectId(jobId);

    const report = await ContaminationReportModel.findOne({ jobId: _id }).lean<{
      type: ContaminationType;
      extent: ContaminationExtent;
      note?: string | null;
      reportedAt: Date;
      latitude?: number | null;
      longitude?: number | null;
      timelineRecordedAt?: Date | null;
    }>();

    if (report) {
      return {
        reportedAt: report.reportedAt,
        type: report.type,
        extent: report.extent,
        note: report.note ?? null,
        latitude: report.latitude ?? null,
        longitude: report.longitude ?? null,
        timelineRecordedAt: report.timelineRecordedAt ?? null,
        legacy: false,
      };
    }

    const charge = await JobChargeModel.findOne({
      jobId: _id,
      code: 'contamination',
      source: 'driver',
    })
      .sort({ raisedAt: 1 })
      .lean<{
        raisedAt: Date;
        note?: string | null;
        latitude?: number | null;
        longitude?: number | null;
      }>();

    if (!charge) return null;

    const parsed = parseContaminationNote(charge.note ?? null);

    return {
      reportedAt: charge.raisedAt,
      type: parsed.type,
      extent: parsed.extent,
      note: parsed.note,
      latitude: charge.latitude ?? null,
      longitude: charge.longitude ?? null,
      // The old path wrote its timeline line straight after the charge, and
      // there is nothing to go back and finish on a report that old.
      timelineRecordedAt: charge.raisedAt,
      legacy: true,
    };
  },

  /**
   * Stores the report — once. Returns whether THIS call created it.
   *
   * ⚠️ `$setOnInsert` against the unique `jobId`, so two replays of one queued
   * report landing together cannot both win: the loser matches the row the
   * winner wrote and inserts nothing. A duplicate-key error from the same race
   * on an older server means exactly that too, and is answered the same way.
   */
  async recordContaminationReport(input: {
    jobId: string;
    type: ContaminationType;
    extent: ContaminationExtent;
    note: string | null;
    reportedAt: Date;
    reportedByUserId: string;
    reportedByName: string;
    latitude: number | null;
    longitude: number | null;
  }): Promise<boolean> {
    const jobId = new mongoose.Types.ObjectId(input.jobId);

    try {
      const result = await ContaminationReportModel.updateOne(
        { jobId },
        {
          $setOnInsert: {
            jobId,
            type: input.type,
            extent: input.extent,
            note: input.note,
            reportedAt: input.reportedAt,
            reportedByUserId: new mongoose.Types.ObjectId(input.reportedByUserId),
            reportedByName: input.reportedByName,
            latitude: input.latitude,
            longitude: input.longitude,
            timelineRecordedAt: null,
          },
        },
        { upsert: true },
      );
      return result.upsertedCount === 1;
    } catch (error) {
      if (error instanceof mongoose.mongo.MongoServerError && error.code === 11000) return false;
      throw error;
    }
  },

  /** Records that the job's timeline has the report — see `timelineRecordedAt`. */
  async markContaminationOnTimeline(jobId: string, at: Date): Promise<void> {
    await ContaminationReportModel.updateOne(
      { jobId: new mongoose.Types.ObjectId(jobId), timelineRecordedAt: null },
      { $set: { timelineRecordedAt: at } },
    );
  },

  /* ── The driver's truck ────────────────────────────────────────────────── */

  /**
   * M4.8a · M4.9 — the vehicle this driver is paired with.
   *
   * Matched by the driver's user id (`vehicles.assignedDriverId`). Until 5 Nov
   * this matched by NAME, so two drivers called the same thing shared a truck
   * and a renamed driver lost theirs.
   *
   * ── Why this is the only source of the rego ──────────────────────────────
   * A pre-start and a defect are records about a TRUCK, and the office finds
   * them again through the vehicle they link to. The phone cannot be trusted to
   * supply it: a run sheet cached before the pairing existed carries a blank,
   * and a blank files the record against no truck at all — it survives in the
   * collection but never appears on any vehicle screen, which is worse than
   * refusing to save it.
   *
   * A truck taken off the road has its driver cleared (`vehicle.service.ts`),
   * so an assignment found here is always a usable one.
   *
   * ⚠️ Now only the fallback for app builds without the vehicle picker — the
   * daily choice below comes first (Matt, 21 Oct).
   */
  async findAssignedVehicle(
    driverId: string,
  ): Promise<{ id: string; rego: string; label: string } | null> {
    if (!mongoose.isValidObjectId(driverId)) return null;

    const vehicle = await VehicleModel.findOne({
      assignedDriverId: new mongoose.Types.ObjectId(driverId),
    })
      .select({ rego: 1, label: 1 })
      .lean<{ _id: mongoose.Types.ObjectId; rego: string; label: string }>();

    return vehicle
      ? { id: vehicle._id.toHexString(), rego: vehicle.rego, label: vehicle.label }
      : null;
  },

  /** The vehicle this driver chose for the day, or null. */
  async findVehicleChoice(
    driverId: string,
    date: string,
  ): Promise<{ id: string; rego: string; label: string } | null> {
    if (!mongoose.isValidObjectId(driverId)) return null;

    const choice = await VehicleChoiceModel.findOne({
      date,
      driverId: new mongoose.Types.ObjectId(driverId),
    }).lean<{ vehicleId: mongoose.Types.ObjectId }>();
    if (!choice) return null;

    const vehicle = await VehicleModel.findById(choice.vehicleId)
      .select({ rego: 1, label: 1 })
      .lean<{ _id: mongoose.Types.ObjectId; rego: string; label: string }>();

    return vehicle
      ? { id: vehicle._id.toHexString(), rego: vehicle.rego, label: vehicle.label }
      : null;
  },

  /** Who chose this vehicle for the day, or null when nobody has. */
  async vehicleChosenBy(
    vehicleId: string,
    date: string,
  ): Promise<{ driverId: string; driverName: string } | null> {
    if (!mongoose.isValidObjectId(vehicleId)) return null;

    const choice = await VehicleChoiceModel.findOne({
      date,
      vehicleId: new mongoose.Types.ObjectId(vehicleId),
    }).lean<{ driverId: mongoose.Types.ObjectId; driverName: string }>();

    return choice
      ? { driverId: choice.driverId.toHexString(), driverName: choice.driverName }
      : null;
  },

  /** The fleet vehicle with this plate, or null. */
  async findVehicleByRego(
    rego: string,
  ): Promise<{ id: string; rego: string; label: string } | null> {
    const plate = rego.trim().toUpperCase();
    if (plate.length === 0) return null;

    const vehicle = await VehicleModel.findOne({ rego: plate })
      .select({ rego: 1, label: 1 })
      .lean<{ _id: mongoose.Types.ObjectId; rego: string; label: string }>();

    return vehicle
      ? { id: vehicle._id.toHexString(), rego: vehicle.rego, label: vehicle.label }
      : null;
  },

  async findVehicle(
    id: string,
  ): Promise<{ id: string; rego: string; label: string; active: boolean } | null> {
    if (!mongoose.isValidObjectId(id)) return null;

    const vehicle = await VehicleModel.findById(id)
      .select({ rego: 1, label: 1, active: 1 })
      .lean<{ _id: mongoose.Types.ObjectId; rego: string; label: string; active: boolean }>();

    return vehicle
      ? {
          id: vehicle._id.toHexString(),
          rego: vehicle.rego,
          label: vehicle.label,
          active: vehicle.active,
        }
      : null;
  },

  /** The in-service fleet with who has each vehicle that day — the picker's list. */
  async vehicleOptions(date: string): Promise<
    Array<{
      id: string;
      rego: string;
      label: string;
      type: VehicleType;
      chosenById: string | null;
      chosenByName: string | null;
    }>
  > {
    const [vehicles, choices] = await Promise.all([
      VehicleModel.find({ active: true })
        .select({ rego: 1, label: 1, type: 1 })
        .sort({ rego: 1 })
        .lean<
          Array<{ _id: mongoose.Types.ObjectId; rego: string; label: string; type: VehicleType }>
        >(),
      VehicleChoiceModel.find({ date }).lean<
        Array<{
          vehicleId: mongoose.Types.ObjectId;
          driverId: mongoose.Types.ObjectId;
          driverName: string;
        }>
      >(),
    ]);

    const byVehicle = new Map(choices.map((choice) => [choice.vehicleId.toHexString(), choice]));

    return vehicles.map((vehicle) => {
      const choice = byVehicle.get(vehicle._id.toHexString());
      return {
        id: vehicle._id.toHexString(),
        rego: vehicle.rego,
        label: vehicle.label,
        type: vehicle.type,
        chosenById: choice ? choice.driverId.toHexString() : null,
        chosenByName: choice?.driverName ?? null,
      };
    });
  },

  /**
   * Records this driver's vehicle for the day, replacing any earlier choice.
   *
   * ⚠️ The unique index on (date, vehicle) is the real guard: two drivers
   * tapping the same truck at once both pass the service's check, and the
   * second write is refused here rather than giving one truck two drivers.
   */
  async chooseVehicle(input: {
    date: string;
    vehicleId: string;
    driverId: string;
    driverName: string;
  }): Promise<{ ok: true } | { ok: false; takenBy: string }> {
    const vehicleId = new mongoose.Types.ObjectId(input.vehicleId);

    try {
      await VehicleChoiceModel.updateOne(
        { date: input.date, driverId: new mongoose.Types.ObjectId(input.driverId) },
        { $set: { vehicleId, driverName: input.driverName } },
        { upsert: true },
      );
      return { ok: true };
    } catch (error) {
      if (!(error instanceof mongoose.mongo.MongoServerError && error.code === 11000)) throw error;

      const holder = await VehicleChoiceModel.findOne({ date: input.date, vehicleId }).lean<{
        driverId: mongoose.Types.ObjectId;
        driverName: string;
      }>();
      // The same driver's double tap racing itself is not a conflict.
      if (holder?.driverId.toHexString() === input.driverId) return { ok: true };
      return { ok: false, takenBy: holder?.driverName ?? 'another driver' };
    }
  },

  /* ── Compliance (M4.8) ─────────────────────────────────────────────────── */

  /**
   * M4.8a — the pre-start, recorded against the VEHICLE.
   *
   * One per driver, day and vehicle (Matt, 21 Oct). Upserted on that key, so a
   * phone replaying the submission updates the record rather than filing a
   * second one — a duplicate would make "was the obligation met" ambiguous. The
   * day's first job is kept on it as a reference only.
   */
  async savePreStart(input: {
    jobId: string;
    date: string;
    driverId: string;
    driverName: string;
    completedAt: Date;
    vehicleId: string;
    vehicleRego: string;
    odometerKm: number;
    failedItems: Array<{ key: string; label: string; note: string }>;
    items: Array<{ key: string; label: string; state: string; note: string }>;
    itemsChecked: number;
  }): Promise<string> {
    const result = await JobPreStartModel.findOneAndUpdate(
      {
        driverId: new mongoose.Types.ObjectId(input.driverId),
        date: input.date,
        vehicleId: new mongoose.Types.ObjectId(input.vehicleId),
      },
      {
        $set: {
          jobId: new mongoose.Types.ObjectId(input.jobId),
          vehicleRego: input.vehicleRego,
          driverName: input.driverName,
          completedAt: input.completedAt,
          odometerKm: input.odometerKm,
          failedItems: input.failedItems,
          items: input.items,
          itemsChecked: input.itemsChecked,
        },
      },
      { upsert: true, new: true },
    ).lean<{ _id: mongoose.Types.ObjectId }>();

    /*
     * The reading is the truck's odometer (1 Dec live QA): it stayed at 0 km
     * after a 20 km pre-start, because only an expense moved it. Only ever
     * forward, like an expense — a slip of the thumb or an older replay must
     * not wind the truck back.
     */
    await VehicleModel.updateOne(
      {
        _id: new mongoose.Types.ObjectId(input.vehicleId),
        odometerKm: { $lt: input.odometerKm },
      },
      { $set: { odometerKm: input.odometerKm } },
    );

    return result._id.toHexString();
  },

  /**
   * This driver's pre-start of that vehicle on that day.
   *
   * Scoped by driver as well as vehicle, so one driver's check can never
   * satisfy another's obligation.
   */
  async findPreStartForDay(
    driverId: string,
    date: string,
    vehicleId: string,
  ): Promise<{ completedAt: Date } | null> {
    if (!mongoose.isValidObjectId(driverId) || !mongoose.isValidObjectId(vehicleId)) return null;

    const record = await JobPreStartModel.findOne({
      driverId: new mongoose.Types.ObjectId(driverId),
      date,
      vehicleId: new mongoose.Types.ObjectId(vehicleId),
    }).lean<{ completedAt: Date }>();

    return record ? { completedAt: record.completedAt } : null;
  },

  /** M4.8b — the Site Risk Assessment. Upserted for the same reason. */
  async saveRiskAssessment(input: {
    jobId: string;
    driverId: string;
    driverName: string;
    completedAt: Date;
    hazards: string[];
    controls: string[];
    note: string;
    safeToProceed: boolean;
    swmsVersion: string;
    builderPortalCode: string | null;
  }): Promise<string> {
    const result = await JobRiskAssessmentModel.findOneAndUpdate(
      { jobId: new mongoose.Types.ObjectId(input.jobId) },
      {
        $set: {
          driverId: new mongoose.Types.ObjectId(input.driverId),
          driverName: input.driverName,
          completedAt: input.completedAt,
          hazards: input.hazards,
          controls: input.controls,
          note: input.note,
          safeToProceed: input.safeToProceed,
          swmsVersion: input.swmsVersion,
          builderPortalCode: input.builderPortalCode,
          // Step 5 has not happened yet. The PDF and the handoff to the
          // builder's portal are a background job, not a save-time blocker —
          // this has to work at a fence with no signal.
          uploadState: 'queued',
        },
      },
      { upsert: true, new: true },
    ).lean<{ _id: mongoose.Types.ObjectId }>();

    return result._id.toHexString();
  },

  /* ── Defects (M4.9) ────────────────────────────────────────────────────── */

  async reportDefect(input: {
    vehicleId: string;
    vehicleRego: string;
    reportedByUserId: string;
    reportedByName: string;
    severity: DefectSeverity;
    summary: string;
    detail: string;
    photoIds: string[];
    occurredAt: Date;
    latitude: number | null;
    longitude: number | null;
    preStartId?: string | null;
    preStartItemKey?: string | null;
  }): Promise<string> {
    const created = await VehicleDefectModel.create({
      vehicleId: new mongoose.Types.ObjectId(input.vehicleId),
      vehicleRego: input.vehicleRego,
      reportedByUserId: new mongoose.Types.ObjectId(input.reportedByUserId),
      reportedByName: input.reportedByName,
      severity: input.severity,
      summary: input.summary,
      detail: input.detail,
      /*
       * ⚠️ Stored as given. This used to be
       *   .filter((id) => mongoose.isValidObjectId(id)).map(...)
       * which silently dropped every photo a driver attached to a defect,
       * because the ids were storage keys and never ObjectIds. A filter that
       * discards evidence without a word is worse than one that throws.
       */
      photoIds: input.photoIds,
      occurredAt: input.occurredAt,
      latitude: input.latitude,
      longitude: input.longitude,
      preStartId: input.preStartId ? new mongoose.Types.ObjectId(input.preStartId) : null,
      preStartItemKey: input.preStartItemKey ?? null,
      status: 'open',
    });

    return created._id.toHexString();
  },
};

/**
 * Joins the per-account facts a stop needs.
 *
 * `accountRecordsWeight` comes from the account (M2.3). Fetched for the whole
 * page in ONE query rather than one per stop — the N+1 that turns a seven-stop
 * run into fifteen round trips on a phone with two bars.
 */
async function decorate(jobs: RawJobForDriver[]): Promise<DriverStopRow[]> {
  if (jobs.length === 0) return [];

  const jobIds = jobs.map((job) => job._id);
  const accountIds = [...new Set(jobs.map((job) => job.accountId.toHexString()))].map(
    (id) => new mongoose.Types.ObjectId(id),
  );

  const [accounts, photoCounts, assessments, zones, bagged, items] = await Promise.all([
    AccountModel.find({ _id: { $in: accountIds } }, { captureMode: 1 }).lean<
      Array<{ _id: mongoose.Types.ObjectId; captureMode: string }>
    >(),
    JobPhotoModel.aggregate<{ _id: mongoose.Types.ObjectId; count: number }>([
      { $match: { jobId: { $in: jobIds } } },
      { $group: { _id: '$jobId', count: { $sum: 1 } } },
    ]),
    JobRiskAssessmentModel.find({ jobId: { $in: jobIds } }, { jobId: 1, completedAt: 1 }).lean<
      Array<{ jobId: mongoose.Types.ObjectId; completedAt: Date }>
    >(),
    /*
     * The zone NAMES. A driver's run sheet says "Wollongong", and the job row
     * holds only the id — so this is the fourth thing joined on for the whole
     * page rather than one lookup per stop.
     */
    zoneLabels(),
    // The bagged system item — every other item reads as hand load, as before.
    freightItemRepository.findByRole('bagged'),
    // What was booked, by name — "Hook bin 10 m³" on the stop card (6 Nov).
    freightItemRepository.labelsByIds(jobs.map((job) => String(job.freightItemId))),
  ]);

  const captureByAccount = new Map(
    accounts.map((account) => [account._id.toHexString(), account.captureMode]),
  );
  const photosByJob = new Map(photoCounts.map((row) => [row._id.toHexString(), row.count]));
  const sraByJob = new Map(assessments.map((row) => [row.jobId.toHexString(), row.completedAt]));

  return jobs.map((job) => ({
    ...job,
    zoneId: job.zoneId.toString(),
    zoneLabel: zones.get(job.zoneId.toString()) ?? UNKNOWN_ZONE_LABEL,
    freightItemName: items.get(String(job.freightItemId))?.name ?? 'Unknown freight item',
    setPriceItem: items.get(String(job.freightItemId))?.setPrice ?? false,
    // A job written before 6 Nov that boot has not reached yet held one of it.
    itemQuantity: job.itemQuantity ?? 1,
    /*
     * Every job (7 Dec) — the bags are weighed for our own data whether or not
     * the customer is shown it (`customerSeesWeight`). Before, only where the
     * account recorded weight or the job was charged per kg.
     */
    capturesWeight: true,
    accountRecordsWeight: captureByAccount.get(job.accountId.toHexString()) === 'area-and-weight',
    chargedPerKg: isChargedPerKg(job),
    /*
     * The driver's own answer wins, falling back to the booking's guess only
     * until they have saved the screen.
     *
     * Using that guess unconditionally overwrote what the driver recorded: the
     * run sheet kept saying "hand load" after they had saved six weighed bags.
     *
     * Found by us (21 Oct): the guess came from "Crane on site", which is gone
     * — Matt: *"There will never be a crane on site."* The booked freight item
     * says bagged or hand load now (bags asked for means bagged).
     */
    loadType:
      job.loadType ??
      (bagged !== null && job.freightItemId.toHexString() === bagged.id ? 'bagged' : 'hand-load'),
    photoCount: photosByJob.get(job._id.toHexString()) ?? 0,
    riskAssessmentDoneAt: sraByJob.get(job._id.toHexString()) ?? null,
  }));
}

export type { DriverRun };

/* ── Reads that only the job-detail screen needs ─────────────────────────── */

export interface DriverPhotoRow {
  id: string;
  slot: string | null;
  caption: string;
  takenAt: Date;
  latitude: number | null;
  longitude: number | null;
  storageKey: string | null;
  /** Null until the phone confirms its PUT. See the model's own note. */
  uploadedAt: Date | null;
}

export interface DriverMessageRow {
  id: string;
  body: string;
  author: string;
  at: Date;
  fromDriver: boolean;
}

export interface DriverRiskAssessmentRow {
  completedAt: Date;
  safeToProceed: boolean;
  uploadState: 'pending' | 'queued' | 'uploaded' | 'failed';
}

/**
 * Everything hanging off one stop, for the job-detail screen.
 *
 * Three collections in parallel rather than in sequence: this is the screen a
 * driver opens at every gate, on a phone with two bars.
 */
export async function loadJobDetail(jobId: string): Promise<{
  photos: DriverPhotoRow[];
  messages: DriverMessageRow[];
  riskAssessment: DriverRiskAssessmentRow | null;
}> {
  const _id = new mongoose.Types.ObjectId(jobId);

  const [photos, comments, assessment] = await Promise.all([
    JobPhotoModel.find({ jobId: _id }).sort({ takenAt: 1 }).lean(),
    /*
     * ⚠️ `driver` visibility ONLY. `internal` is where the office talks ABOUT
     * the customer, and `customer` is the portal thread — neither belongs on a
     * phone, and filtering in the query means neither can reach one by accident.
     */
    JobCommentModel.find({ jobId: _id, visibility: 'driver' }).sort({ at: 1 }).lean(),
    JobRiskAssessmentModel.findOne({ jobId: _id }).lean(),
  ]);

  return {
    photos: photos.map((photo) => ({
      id: photo._id.toHexString(),
      slot: photo.slot ?? null,
      caption: photo.caption,
      takenAt: photo.takenAt,
      latitude: photo.latitude ?? null,
      longitude: photo.longitude ?? null,
      storageKey: photo.storageKey ?? null,
      uploadedAt: photo.uploadedAt ?? null,
    })),
    messages: comments.map((comment) => ({
      id: comment._id.toHexString(),
      body: comment.body,
      author: comment.author,
      at: comment.at,
      fromDriver: comment.fromDriver,
    })),
    riskAssessment: assessment
      ? {
          completedAt: assessment.completedAt,
          safeToProceed: assessment.safeToProceed,
          uploadState: assessment.uploadState,
        }
      : null,
  };
}

/**
 * M8.6 · W102 — a message from the driver into the job's driver thread.
 *
 * Always `driver` visibility and always `fromDriver`. A phone cannot choose a
 * thread: the internal one is not its business, and the customer one is not its
 * voice.
 */
export async function addDriverMessage(input: {
  jobId: string;
  body: string;
  authorId: string;
  author: string;
  at: Date;
}): Promise<DriverMessageRow> {
  const created = await JobCommentModel.create({
    jobId: new mongoose.Types.ObjectId(input.jobId),
    body: input.body,
    authorId: new mongoose.Types.ObjectId(input.authorId),
    author: input.author,
    at: input.at,
    visibility: 'driver',
    // The office reads it in the console; there is no push to deliver it TO.
    deliveredAt: input.at,
    fromDriver: true,
  });

  return {
    id: created._id.toHexString(),
    body: created.body,
    author: created.author,
    at: created.at,
    fromDriver: true,
  };
}
