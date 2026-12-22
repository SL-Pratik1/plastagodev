import {
  EVIDENCE_PHOTO_SLOTS,
  photoPurpose,
  type ContaminationExtent,
  type ContaminationType,
  type JobStatus,
  type LoadType,
  type PhotoPurpose,
  type WeighingMethod,
  type WeightBasis,
} from '@plastago/shared';
import { parseContaminationNote } from '../../src/domains/driver/contamination-note.js';
import { ZONE } from './fake-settings.js';
import mongoose from 'mongoose';
import type {
  DriverMessageRow,
  DriverPhotoRow,
  DriverRiskAssessmentRow,
  DriverStopRow,
} from '../../src/domains/driver/driver.repository.js';

/**
 * An in-memory stand-in for the driver repository.
 *
 * ── Why a fake and not a mocked Mongo ─────────────────────────────────────
 * What is under test is the OFFLINE contract: is a replayed action idempotent,
 * is a stale one refused, does a contamination report raise exactly one charge.
 * None of that needs a database, and a test that spins one up measures Mongo's
 * availability rather than the rule.
 *
 * The one thing this fake models faithfully is the conditional write: the real
 * `transition` puts `fromStatuses` in the FILTER, so it matches nothing when the
 * job has moved. Getting that wrong here would make the idempotency tests pass
 * against a fake that cannot fail the way production does.
 */

let counter = 0;

function nextId(): string {
  counter += 1;
  return counter.toString(16).padStart(24, '0');
}

/**
 * A stable ObjectId for any seed string.
 *
 * Seeds in these tests are readable labels like `run1` and `acc1`, which are not
 * hex — so each character is mapped to its code point rather than used directly.
 * Same seed, same id, every run.
 */
export function objectId(seed: string): mongoose.Types.ObjectId {
  const hex = [...seed]
    .map((character) => character.charCodeAt(0).toString(16).padStart(2, '0'))
    .join('');
  return new mongoose.Types.ObjectId(hex.padEnd(24, '0').slice(0, 24));
}

export interface StoredStop {
  id: string;
  jobNumber: number;
  status: JobStatus;
  driverId: string;
  runId: string | null;
  runSequence: number;
  expectedAreaM2: number | null;
  /** The kg it was booked at (30 Nov) — shown to the driver on a per-kg job. */
  expectedWeightKg?: number | null;
  bagCount: number;
  loadType: LoadType;
  /**
   * The account records weight — `captureMode` 'area-and-weight'. The phone is
   * asked for kg on every job regardless (7 Dec); this only decides whether
   * the server still insists on one reading per bag.
   */
  accountRecordsWeight: boolean;
  /** Priced per kg (27 Nov). */
  chargedPerKg: boolean;
  /** Which scale weighed an actual figure (16 Nov). */
  weighingMethod: WeighingMethod | null;
  craneAvailable: boolean;
  riskAssessmentRequired: boolean;
  riskAssessmentDoneAt: Date | null;
  recoveredWeightKg: number | null;
  recoveredWeightBasis: WeightBasis | null;
  bagWeights: number[];
  /** What the driver counted. Null until weights are captured (M4.3). */
  collectedBagCount: number | null;
  /** When the weights screen was saved. Null until it is (M4.3). */
  weightsRecordedAt: Date | null;
  arrivedAt: Date | null;
  completedAt: Date | null;
  siteName: string;
  suburb: string;
}

export interface StoredCharge {
  jobId: string;
  code: string;
  amount: string;
  photoCount: number;
  note: string | null;
  /** Present on charges raised through `syncPendingCharge` (M6.5 overages). */
  description?: string;
  quantity?: number;
  unitRate?: string;
  raisedBy?: string;
  approvalState?: 'pending' | 'approved' | 'rejected';
}

export interface StoredEvent {
  jobId: string;
  at: Date;
  label: string;
  status: JobStatus | null;
  detail: string | null;
  latitude: number | null;
  longitude: number | null;
}

/** A stored contamination report, as `contaminationreports` holds it. */
export interface StoredContaminationReport {
  jobId: string;
  type: ContaminationType;
  extent: ContaminationExtent;
  note: string | null;
  reportedAt: Date;
  latitude: number | null;
  longitude: number | null;
  timelineRecordedAt: Date | null;
}

export function createFakeDriverRepository(driverId: string) {
  const stops = new Map<string, StoredStop>();
  const charges: StoredCharge[] = [];
  const events: StoredEvent[] = [];
  const contaminationReports = new Map<string, StoredContaminationReport>();
  /**
   * Makes the next `raiseCharge` throw, standing in for the failure part-way
   * through a report — pricing missing, the database blinking — that a replay
   * has to be able to finish.
   */
  let failNextCharge = false;
  const photos = new Map<string, DriverPhotoRow & { jobId: string }>();
  const messages: Array<DriverMessageRow & { jobId: string }> = [];
  const preStarts: Array<{
    jobId: string;
    date: string;
    driverId: string;
    vehicleId: string;
    vehicleRego: string;
    completedAt: Date;
    failed: number;
    items: number;
  }> = [];
  const assessments = new Map<string, DriverRiskAssessmentRow>();
  const defects: Array<{
    vehicleId: string;
    rego: string;
    severity: string;
    summary: string;
    preStartItemKey: string | null;
    photoIds: string[];
  }> = [];
  const tipOffs: Array<{
    runId: string;
    /** The day the service stamped on it — the run's (7 Dec). */
    date: string;
    totalKg: number;
    docketReference: string;
    vehicleId: string | null;
    vehicleRego: string | null;
  }> = [];
  /** Jobs an earlier unarrive took off a driver's run, and who did it. */
  const unarrivedBy = new Map<string, string>();
  const imputed: Array<{ jobId: string; imputedKg: number }> = [];
  const runs = new Map<string, { name: string; date: string; driverId: string }>();

  /*
   * The truck this driver is paired with. Seeded, because the pairing is what
   * decides whether a pre-start or a defect can be filed at all — a driver with
   * none is refused, and that refusal is the rule under test.
   */
  let assignedVehicle: { id?: string; rego: string; label: string } | null = {
    rego: 'BQ12AB',
    label: 'Truck 1 — Isuzu crane',
  };

  /** The fleet the picker offers, and who chose which vehicle on which day. */
  const fleet = new Map<string, { id: string; rego: string; label: string; active: boolean }>();
  const choices: Array<{ date: string; vehicleId: string; driverId: string; driverName: string }> =
    [];

  const toRow = (stop: StoredStop): DriverStopRow =>
    ({
      _id: objectId(stop.id),
      jobNumber: stop.jobNumber,
      status: stop.status,
      accountId: objectId('acc1'),
      accountName: 'Clarendon Homes',
      builderName: 'GJ Gardner',
      siteName: stop.siteName,
      lotNumber: '214',
      addressLine: '46 Allambie Circuit',
      suburb: stop.suburb,
      postcode: '2155',
      zoneId: ZONE.sydney,
      latitude: -33.7,
      longitude: 150.9,
      accessNotes: '',
      gateHours: null,
      inductionRequired: false,
      craneAvailable: stop.craneAvailable,
      siteContactName: null,
      siteContactMobile: null,
      poNumber: 'PO-1',
      notes: '',
      readyDate: '2026-09-10',
      expectedAreaM2: stop.expectedAreaM2,
      expectedWeightKg: stop.expectedWeightKg ?? null,
      bagCount: stop.bagCount,
      serviceLevel: 'standard',
      riskAssessmentRequired: stop.riskAssessmentRequired,
      recoveredWeightKg: stop.recoveredWeightKg,
      recoveredWeightBasis: stop.recoveredWeightBasis,
      weighingMethod: stop.weighingMethod,
      bagWeights: stop.bagWeights,
      collectedBagCount: stop.collectedBagCount,
      weightsRecordedAt: stop.weightsRecordedAt,
      runId: stop.runId ? objectId(stop.runId) : null,
      runSequence: stop.runSequence,
      driverId: objectId(stop.driverId),
      arrivedAt: stop.arrivedAt,
      completedAt: stop.completedAt,
      // As the real repository since 7 Dec: every job asks for kg.
      capturesWeight: true,
      accountRecordsWeight: stop.accountRecordsWeight,
      chargedPerKg: stop.chargedPerKg,
      loadType: stop.loadType,
      photoCount: [...photos.values()].filter((photo) => photo.jobId === stop.id).length,
      riskAssessmentDoneAt: stop.riskAssessmentDoneAt,
    }) as DriverStopRow;

  return {
    /* ── Seeding ──────────────────────────────────────────────────────── */
    addStop(overrides: Partial<StoredStop> & { jobNumber: number }): StoredStop {
      const stop: StoredStop = {
        id: nextId(),
        status: 'assigned',
        driverId,
        runId: 'run1',
        runSequence: stops.size + 1,
        expectedAreaM2: 500,
        bagCount: 0,
        loadType: 'hand-load',
        accountRecordsWeight: true,
        chargedPerKg: false,
        weighingMethod: null,
        craneAvailable: false,
        riskAssessmentRequired: false,
        riskAssessmentDoneAt: null,
        recoveredWeightKg: null,
        recoveredWeightBasis: null,
        bagWeights: [],
        collectedBagCount: null,
        weightsRecordedAt: null,
        arrivedAt: null,
        completedAt: null,
        siteName: `Lot ${String(overrides.jobNumber)}`,
        suburb: 'Kellyville',
        ...overrides,
      };
      stops.set(stop.id, stop);
      runs.set(stop.runId ?? 'run1', {
        name: 'South Coast morning',
        date: '2026-09-10',
        driverId,
      });
      return stop;
    },

    setStatus(jobId: string, status: JobStatus): void {
      const stop = stops.get(jobId);
      if (stop) stop.status = status;
    },

    /** Seed a charge directly — a report made before the report record existed. */
    addCharge(charge: StoredCharge & { source?: string; raisedAt?: Date }): void {
      charges.push(charge);
    },

    /** Seed a report whose later steps never ran — the half-saved case. */
    addContaminationReport(report: StoredContaminationReport): void {
      contaminationReports.set(report.jobId, report);
    },

    /** See `failNextCharge`. */
    failNextCharge(): void {
      failNextCharge = true;
    },

    /* ── Inspection ───────────────────────────────────────────────────── */
    get charges() {
      return charges;
    },
    get events() {
      return events;
    },
    contaminationReport(jobId: string) {
      return contaminationReports.get(jobId);
    },
    get defects() {
      return defects;
    },
    get tipOffs() {
      return tipOffs;
    },
    get imputed() {
      return imputed;
    },
    get messages() {
      return messages;
    },
    get preStarts() {
      return preStarts;
    },
    stop(jobId: string) {
      return stops.get(jobId);
    },
    /** As if an earlier unarrive by `driverName` took the job off their run. */
    unarrived(jobId: string, driverName: string) {
      unarrivedBy.set(jobId, driverName);
      stops.delete(jobId);
    },
    photoCount() {
      return photos.size;
    },
    /** Pair this driver with a truck, or leave them with none. */
    assignVehicle(vehicle: { id?: string; rego: string; label: string } | null) {
      assignedVehicle = vehicle;
    },
    /** A vehicle on the fleet; returns its id. */
    addVehicle(vehicle: { rego: string; label?: string; active?: boolean }) {
      const id = objectId(vehicle.rego).toHexString();
      fleet.set(id, {
        id,
        rego: vehicle.rego,
        label: vehicle.label ?? vehicle.rego,
        active: vehicle.active ?? true,
      });
      return id;
    },
    /** As if `driverId` had chosen that vehicle for `date`. */
    choose(date: string, vehicleId: string, driverId: string, driverName: string) {
      choices.push({ date, vehicleId, driverId, driverName });
    },
    get choices() {
      return choices;
    },

    repository: {
      findAssignedVehicle(driverId: string) {
        if (driverId.trim().length === 0 || !assignedVehicle) return Promise.resolve(null);
        return Promise.resolve({
          id: assignedVehicle.id ?? objectId(assignedVehicle.rego).toHexString(),
          rego: assignedVehicle.rego,
          label: assignedVehicle.label,
        });
      },

      findVehicleChoice(driverId: string, date: string) {
        const choice = choices.find((row) => row.driverId === driverId && row.date === date);
        const vehicle = choice ? fleet.get(choice.vehicleId) : undefined;
        return Promise.resolve(
          vehicle ? { id: vehicle.id, rego: vehicle.rego, label: vehicle.label } : null,
        );
      },

      vehicleChosenBy(vehicleId: string, date: string) {
        const choice = choices.find((row) => row.vehicleId === vehicleId && row.date === date);
        return Promise.resolve(
          choice ? { driverId: choice.driverId, driverName: choice.driverName } : null,
        );
      },

      // Same id as the pairing above gives that plate, so both paths agree.
      findVehicleByRego(rego: string) {
        const plate = rego.trim().toUpperCase();
        if (plate.length === 0) return Promise.resolve(null);
        const known = [...fleet.values()].find((vehicle) => vehicle.rego === plate);
        return Promise.resolve(
          known
            ? { id: known.id, rego: known.rego, label: known.label }
            : { id: objectId(plate).toHexString(), rego: plate, label: plate },
        );
      },

      findVehicle(id: string) {
        return Promise.resolve(fleet.get(id) ?? null);
      },

      vehicleOptions(date: string) {
        return Promise.resolve(
          [...fleet.values()]
            .filter((vehicle) => vehicle.active)
            .sort((a, b) => a.rego.localeCompare(b.rego))
            .map((vehicle) => {
              const choice = choices.find(
                (row) => row.vehicleId === vehicle.id && row.date === date,
              );
              return {
                id: vehicle.id,
                rego: vehicle.rego,
                label: vehicle.label,
                type: 'crane-truck' as const,
                chosenById: choice?.driverId ?? null,
                chosenByName: choice?.driverName ?? null,
              };
            }),
        );
      },

      // Like the real one: the (date, vehicle) unique index refuses a second driver.
      chooseVehicle(input: {
        date: string;
        vehicleId: string;
        driverId: string;
        driverName: string;
      }) {
        const holder = choices.find(
          (row) =>
            row.date === input.date &&
            row.vehicleId === input.vehicleId &&
            row.driverId !== input.driverId,
        );
        if (holder) return Promise.resolve({ ok: false as const, takenBy: holder.driverName });

        const mine = choices.find(
          (row) => row.date === input.date && row.driverId === input.driverId,
        );
        if (mine) mine.vehicleId = input.vehicleId;
        else choices.push({ ...input });
        return Promise.resolve({ ok: true as const });
      },

      async runSheet(caller: string, date: string) {
        const mine = [...stops.values()].filter((stop) => stop.driverId === caller);
        const runIds = [...new Set(mine.map((stop) => stop.runId).filter(Boolean))] as string[];

        return Promise.resolve({
          runs: runIds
            .filter((id) => runs.get(id)?.date === date)
            .map((id, index) => ({
              runId: id,
              runName: runs.get(id)?.name ?? 'Run',
              sequenceForDay: index + 1,
              suburbs: [...new Set(mine.filter((s) => s.runId === id).map((s) => s.suburb))],
              tipOffRecordedAt: null,
              tipOffKg: null,
            })),
          stops: mine.map(toRow),
        });
      },

      findJobForDriver(jobId: string, caller: string) {
        const stop = stops.get(jobId);
        // The scope, exactly as the real query applies it: another driver's job
        // is not "forbidden", it simply does not exist for this caller.
        if (!stop || stop.driverId !== caller) return Promise.resolve(null);
        return Promise.resolve(toRow(stop));
      },

      /**
       * ⚠️ Models the CONDITIONAL write. `fromStatuses` is a filter in the real
       * repository, so it matches nothing once the job has moved on — which is
       * what makes a replayed action a no-op rather than a rewrite.
       */
      transition(input: {
        jobId: string;
        driverId: string;
        to: JobStatus;
        fromStatuses: JobStatus[];
        arrivedAt?: Date | null;
        completedAt?: Date | null;
        onSiteMinutes?: number | null;
      }) {
        const stop = stops.get(input.jobId);
        if (!stop || stop.driverId !== input.driverId) return Promise.resolve(false);
        if (!input.fromStatuses.includes(stop.status)) return Promise.resolve(false);

        stop.status = input.to;
        if (input.arrivedAt !== undefined) stop.arrivedAt = input.arrivedAt;
        if (input.completedAt !== undefined) stop.completedAt = input.completedAt;
        return Promise.resolve(true);
      },

      recordWeights(input: {
        jobId: string;
        bagCount: number;
        loadType: LoadType;
        bagWeights: number[];
        craneScaleKg: number | null;
        recordedAt: Date;
      }) {
        const stop = stops.get(input.jobId);
        if (!stop) return Promise.resolve(false);
        // ⚠️ Mirrors the real repository: `collectedBagCount`, not `bagCount`.
        // A fake that clobbered the allowance would hide the very bug the
        // overage tests exist to catch.
        stop.collectedBagCount = input.bagCount;
        stop.loadType = input.loadType;
        stop.bagWeights = input.bagWeights;
        stop.recoveredWeightKg = input.craneScaleKg;
        stop.recoveredWeightBasis = input.craneScaleKg === null ? null : 'actual';
        // ⚠️ Stamped on SAVE, as the real repository does. A fake that waited
        // for completion would let the deadlock back in unnoticed.
        stop.weightsRecordedAt = input.recordedAt;
        return Promise.resolve(true);
      },

      applyImputedWeights(lines: ReadonlyArray<{ jobId: string; imputedKg: number }>) {
        for (const line of lines) {
          imputed.push(line);
          const stop = stops.get(line.jobId);
          if (stop) {
            stop.recoveredWeightKg = line.imputedKg;
            stop.recoveredWeightBasis = 'estimated';
          }
        }
        return Promise.resolve();
      },

      recordTipOff(input: {
        runId: string;
        date: string;
        totalKg: number;
        docketReference: string;
        vehicleId: string | null;
        vehicleRego: string | null;
      }) {
        // Upsert, like the real one: a replay updates rather than duplicating.
        const existing = tipOffs.findIndex((row) => row.runId === input.runId);
        if (existing >= 0) tipOffs[existing] = input;
        else tipOffs.push(input);
        return Promise.resolve(true);
      },

      docketUsedOnOtherRun(docketNumber: string, runId: string) {
        const other = tipOffs.find(
          (row) => row.docketReference === docketNumber && row.runId !== runId,
        );
        if (!other) return Promise.resolve(null);
        const run = runs.get(other.runId);
        return Promise.resolve({ runName: run?.name ?? 'another run', date: run?.date ?? '' });
      },

      stopsForReconciliation(runId: string, caller: string) {
        const run = runs.get(runId);
        if (!run || run.driverId !== caller) return Promise.resolve(null);

        // As the real query: only COLLECTED stops share the docket; the
        // still-open ones are listed for the driver and take nothing.
        const onRun = [...stops.values()].filter((stop) => stop.runId === runId);
        return Promise.resolve({
          runName: run.name,
          date: run.date,
          openStops: onRun
            .filter((stop) => ['assigned', 'in-transit', 'arrived'].includes(stop.status))
            .map((stop) => ({
              jobId: stop.id,
              jobNumber: stop.jobNumber,
              siteName: stop.siteName,
            })),
          stops: onRun
            .filter((stop) => stop.status === 'completed' || stop.status === 'admin-complete')
            .map((stop) => ({
              jobId: stop.id,
              jobNumber: stop.jobNumber,
              siteName: stop.siteName,
              loadType: stop.loadType,
              expectedAreaM2: stop.expectedAreaM2,
              // As the real query: a crane reading only, never a whole-load weighbridge figure.
              craneScaleKg:
                stop.recoveredWeightBasis === 'actual' && stop.weighingMethod !== 'weighbridge'
                  ? stop.recoveredWeightKg
                  : null,
              chargedPerKg: stop.chargedPerKg,
            })),
        });
      },

      /*
       * `slot` is stored, not hard-coded to null. The fake used to pin it to
       * null, which meant it agreed with the bug in the real repository and the
       * tests could not tell the two apart.
       */
      addPhoto(input: {
        jobId: string;
        slot: string | null;
        caption: string;
        takenAt: Date;
        storageKey: string;
      }) {
        const id = nextId();
        photos.set(id, {
          id,
          jobId: input.jobId,
          slot: input.slot,
          caption: input.caption,
          takenAt: input.takenAt,
          latitude: null,
          longitude: null,
          storageKey: input.storageKey,
          uploadedAt: null,
        });
        return Promise.resolve(id);
      },

      markPhotoUploaded(photoId: string, jobId: string, at: Date) {
        const photo = photos.get(photoId);
        if (!photo || photo.jobId !== jobId) return Promise.resolve(false);
        // First confirmation wins, as in the real repository.
        photo.uploadedAt ??= at;
        return Promise.resolve(true);
      },

      findPhoto(photoId: string, jobId: string) {
        const photo = photos.get(photoId);
        if (!photo || photo.jobId !== jobId) return Promise.resolve(null);
        return Promise.resolve({ id: photo.id, storageKey: photo.storageKey });
      },

      removePhoto(photoId: string, jobId: string) {
        const photo = photos.get(photoId);
        if (!photo || photo.jobId !== jobId) return Promise.resolve(false);
        photos.delete(photoId);
        return Promise.resolve(true);
      },

      countPhotos(jobId: string) {
        return Promise.resolve([...photos.values()].filter((p) => p.jobId === jobId).length);
      },

      // Same rule as the real one: this job's slot-less photos only.
      fileEvidencePhotos(
        jobId: string,
        photoIds: readonly string[],
        purpose: Exclude<PhotoPurpose, 'job'>,
      ) {
        let filed = 0;
        for (const id of photoIds) {
          const photo = photos.get(id);
          if (!photo || photo.jobId !== jobId || photo.slot !== null) continue;
          photo.slot = EVIDENCE_PHOTO_SLOTS[purpose];
          filed += 1;
        }
        return Promise.resolve(filed);
      },

      raiseCharge(input: {
        jobId: string;
        code: string;
        amount: string;
        photoCount: number;
        note: string | null;
      }) {
        if (failNextCharge) {
          failNextCharge = false;
          return Promise.reject(new Error('pricing blinked'));
        }
        charges.push({ ...input, approvalState: 'pending' });
        return Promise.resolve(nextId());
      },

      hasCharge(jobId: string, code: string) {
        return Promise.resolve(
          charges.some((charge) => charge.jobId === jobId && charge.code === code),
        );
      },

      /*
       * Models the real method's two guards faithfully: a decided charge is
       * never rewritten, and a pending one is updated in place rather than
       * duplicated. Getting either wrong here would let a broken overage pass.
       */
      syncPendingCharge(input: {
        jobId: string;
        code: string;
        description: string;
        quantity: number;
        unitRate: string;
        amount: string;
        raisedBy: string;
        raisedAt: Date;
        note: string | null;
      }) {
        const mine = charges.filter(
          (charge) => charge.jobId === input.jobId && charge.code === input.code,
        );

        if (mine.some((charge) => charge.approvalState !== 'pending')) {
          return Promise.resolve('locked' as const);
        }

        const existing = mine[0];
        if (!existing) {
          charges.push({
            jobId: input.jobId,
            code: input.code,
            description: input.description,
            quantity: input.quantity,
            unitRate: input.unitRate,
            amount: input.amount,
            raisedBy: input.raisedBy,
            photoCount: 0,
            note: input.note,
            approvalState: 'pending',
          });
          return Promise.resolve('created' as const);
        }

        if (existing.quantity === input.quantity) return Promise.resolve('unchanged' as const);

        existing.description = input.description;
        existing.quantity = input.quantity;
        existing.unitRate = input.unitRate;
        existing.amount = input.amount;
        existing.raisedBy = input.raisedBy;
        existing.note = input.note;
        return Promise.resolve('updated' as const);
      },

      removePendingCharge(jobId: string, code: string) {
        const index = charges.findIndex(
          (charge) =>
            charge.jobId === jobId && charge.code === code && charge.approvalState === 'pending',
        );
        if (index === -1) return Promise.resolve(false);
        charges.splice(index, 1);
        return Promise.resolve(true);
      },

      appendEvent(input: StoredEvent) {
        events.push(input);
        return Promise.resolve();
      },

      wasUnarrivedBy(jobId: string, driverName: string) {
        return Promise.resolve(unarrivedBy.get(jobId) === driverName);
      },

      hasStatusEvent(jobId: string, status: JobStatus) {
        return Promise.resolve(
          events.some((event) => event.jobId === jobId && event.status === status),
        );
      },

      countEvidencePhotos(jobId: string, purpose: PhotoPurpose) {
        return Promise.resolve(
          [...photos.values()].filter(
            (photo) => photo.jobId === jobId && photoPurpose(photo) === purpose,
          ).length,
        );
      },

      /*
       * Mirrors the real read, including the fallback: a job whose report
       * predates the record reads its driver-raised contamination charge as
       * the report.
       */
      findContaminationReport(jobId: string) {
        const report = contaminationReports.get(jobId);
        if (report) return Promise.resolve({ ...report, legacy: false });

        const charge = charges.find(
          (row) =>
            row.jobId === jobId &&
            row.code === 'contamination' &&
            (row as { source?: string }).source === 'driver',
        );
        if (!charge) return Promise.resolve(null);

        const parsed = parseContaminationNote(charge.note);
        const raisedAt = (charge as { raisedAt?: Date }).raisedAt ?? new Date(0);
        return Promise.resolve({
          reportedAt: raisedAt,
          type: parsed.type,
          extent: parsed.extent,
          note: parsed.note,
          latitude: null,
          longitude: null,
          timelineRecordedAt: raisedAt,
          legacy: true,
        });
      },

      /** First writer wins, exactly as the unique index makes the real one behave. */
      recordContaminationReport(input: {
        jobId: string;
        type: ContaminationType;
        extent: ContaminationExtent;
        note: string | null;
        reportedAt: Date;
        latitude: number | null;
        longitude: number | null;
      }) {
        if (contaminationReports.has(input.jobId)) return Promise.resolve(false);
        contaminationReports.set(input.jobId, {
          jobId: input.jobId,
          type: input.type,
          extent: input.extent,
          note: input.note,
          reportedAt: input.reportedAt,
          latitude: input.latitude,
          longitude: input.longitude,
          timelineRecordedAt: null,
        });
        return Promise.resolve(true);
      },

      markContaminationOnTimeline(jobId: string, at: Date) {
        const report = contaminationReports.get(jobId);
        if (report && report.timelineRecordedAt === null) report.timelineRecordedAt = at;
        return Promise.resolve();
      },

      // Upserted on (driver, day, vehicle), like the real one.
      savePreStart(input: {
        jobId: string;
        date: string;
        driverId: string;
        vehicleId: string;
        vehicleRego: string;
        completedAt: Date;
        failedItems: Array<{ key: string }>;
        items: unknown[];
      }) {
        const row = {
          jobId: input.jobId,
          date: input.date,
          driverId: input.driverId,
          vehicleId: input.vehicleId,
          vehicleRego: input.vehicleRego,
          completedAt: input.completedAt,
          failed: input.failedItems.length,
          items: input.items.length,
        };
        const existing = preStarts.findIndex(
          (check) =>
            check.driverId === input.driverId &&
            check.date === input.date &&
            check.vehicleId === input.vehicleId,
        );
        if (existing >= 0) preStarts[existing] = row;
        else preStarts.push(row);
        return Promise.resolve(nextId());
      },

      findPreStartForDay(driverId: string, date: string, vehicleId: string) {
        const check = preStarts.find(
          (row) => row.driverId === driverId && row.date === date && row.vehicleId === vehicleId,
        );
        return Promise.resolve(check ? { completedAt: check.completedAt } : null);
      },

      saveRiskAssessment(input: { jobId: string; completedAt: Date; safeToProceed: boolean }) {
        assessments.set(input.jobId, {
          completedAt: input.completedAt,
          safeToProceed: input.safeToProceed,
          uploadState: 'queued',
        });
        const stop = stops.get(input.jobId);
        if (stop) stop.riskAssessmentDoneAt = input.completedAt;
        return Promise.resolve(nextId());
      },

      reportDefect(input: {
        vehicleId: string;
        vehicleRego: string;
        severity: string;
        summary: string;
        preStartItemKey?: string | null;
        photoIds?: string[];
      }) {
        defects.push({
          vehicleId: input.vehicleId,
          rego: input.vehicleRego,
          severity: input.severity,
          summary: input.summary,
          preStartItemKey: input.preStartItemKey ?? null,
          photoIds: input.photoIds ?? [],
        });
        return Promise.resolve(nextId());
      },
    },

    loadJobDetail(jobId: string) {
      return Promise.resolve({
        photos: [...photos.values()].filter((photo) => photo.jobId === jobId),
        messages: messages.filter((message) => message.jobId === jobId),
        riskAssessment: assessments.get(jobId) ?? null,
      });
    },

    addDriverMessage(input: { jobId: string; body: string; author: string; at: Date }) {
      const row = {
        id: nextId(),
        jobId: input.jobId,
        body: input.body,
        author: input.author,
        at: input.at,
        fromDriver: true,
      };
      messages.push(row);
      return Promise.resolve(row);
    },
  };
}
