import {
  optionLabel,
  PRE_START_ITEMS,
  type ChooseVehicle,
  type Completion,
  type ContaminationReport,
  type ContaminationOutcome,
  type DefectReport,
  type DriverJob,
  type DriverLists,
  type DriverPhoto,
  type DriverVehicleChoice,
  type DriverVehicleOptions,
  type FutileReport,
  type GeoFix,
  type JobStatus,
  type PreStartSubmission,
  type RunSheetDay,
  type RunStop,
  type SiteRiskAssessment,
  type StatusUpdate,
  type TipOffEntry,
  type TipOffReconciliation,
  type Unarrive,
  type WeightCapture,
} from '@plastago/shared';
import { AppError } from '../../lib/app-error.js';
import { todayInSydney } from '../../lib/business-day.js';
import { logger } from '../../lib/logger.js';
import { centsToMoney, moneyToCents } from '../../lib/money.js';
import {
  MAX_UPLOAD_BYTES,
  UPLOADABLE_TYPES,
  buildKey,
  getStorage,
  type PresignedUpload,
} from '../../integrations/storage.js';
import { runRepository } from '../dispatch/run.repository.js';
import { invoiceService } from '../invoices/invoice.service.js';
import { jobService } from '../jobs/job.service.js';
import { trackingService } from '../tracking/tracking.service.js';
import { pricingService } from '../settings/pricing.service.js';
import { settingsRepository } from '../settings/settings.repository.js';
import {
  addDriverMessage,
  driverRepository,
  loadJobDetail,
  type ContaminationReportRow,
  type DriverPhotoRow,
  type DriverStopRow,
} from './driver.repository.js';
import { jobNotices, previewOf } from '../notifications/job-notices.service.js';
import { notificationService } from '../notifications/notification.service.js';
import { queueRepository } from '../queues/queue.repository.js';
import { reportService } from '../reports/report.service.js';
import { describeContamination } from './contamination-note.js';
import { reconcileTipOff } from './tipoff.js';
import { craneReadingOf } from './weight-readings.js';
import { REQUIRED_PHOTOS } from '../jobs/photo-protocol.js';

const log = logger.child({ module: 'driver' });

/**
 * The driver app (M4).
 *
 * ── The two things that shape every method here ───────────────────────────
 * 1. **The phone is offline half the day.** Actions are queued locally and
 *    replayed when signal returns, sometimes hours later and sometimes twice.
 *    So every mutation is idempotent, and every one carries `occurredAt` — when
 *    the DRIVER did it, not when the server heard about it. A run synced at
 *    5pm must not collapse into one timestamp, because the on-site durations
 *    and the charges derived from them would become fiction.
 *
 * 2. **The driver must never be blocked by our plumbing.** A driver in a
 *    basement car park with no GPS fix still has to be able to complete a job.
 *    Position is evidence when it is available and absent when it is not; it is
 *    never a precondition.
 */

export interface DriverCaller {
  userId: string;
  name: string;
  vehicleRego: string | null;
}

/** M4.7 — the contamination charge, per Matt's current price list. */
const CONTAMINATION_CODE = 'contamination';
const FUTILE_CODE = 'futile-pickup';
/** M6.5, Matt 07:37 — bags collected beyond what the order allowed for. */
const EXTRA_BAG_CODE = 'extra-bags';

/**
 * The position a job action carried, onto the office's live map (7 Dec) — so
 * the driver's dot moves at every action even when the phone has stopped its
 * 30-second pings in the background. Same rules as a ping (a started run
 * today, no older than 30 minutes); never throws, because the action is
 * already saved. Call it AFTER the action's write.
 */
function onLiveMap(
  caller: DriverCaller,
  position: GeoFix | null | undefined,
  occurredAt: string | Date,
): Promise<void> {
  return trackingService.recordActionPosition({
    driverId: caller.userId,
    position: position ?? null,
    occurredAt,
  });
}

export const driverService = {
  /**
   * M4.1 — the driver's day.
   *
   * Returns runs AND a flattened stop list: most screens want "the next job"
   * without caring which run it came from, but every stop names its `runId` so
   * nothing has to infer the grouping.
   */
  async runSheet(date: string, caller: DriverCaller): Promise<RunSheetDay> {
    const [{ runs, stops }, vehicle] = await Promise.all([
      driverRepository.runSheet(caller.userId, date),
      resolveVehicle(caller, date),
    ]);
    // The check is of THIS vehicle: a driver who changes truck checks the new one.
    const preStart = vehicle
      ? await driverRepository.findPreStartForDay(caller.userId, date, vehicle.id)
      : null;

    return {
      date,
      driverId: caller.userId,
      driverName: caller.name,
      /*
       * Null when the driver has no vehicle for the day, and the pre-start
       * screen reads that as "choose one first" rather than papering over it —
       * see `submitPreStart`.
       */
      vehicleId: vehicle?.id ?? null,
      vehicleRego: vehicle?.rego ?? null,
      vehicleLabel: vehicle?.label ?? null,
      vehicleChosen: vehicle?.chosen ?? false,
      runs: runs.map((run) => ({
        runId: run.runId,
        runName: run.runName,
        sequenceForDay: run.sequenceForDay,
        suburbs: run.suburbs,
        stops: stops.filter((stop) => stop.runId?.toHexString() === run.runId).map(toRunStop),
        tipOffRecordedAt: run.tipOffRecordedAt ? run.tipOffRecordedAt.toISOString() : null,
        tipOffKg: run.tipOffKg,
      })),
      stops: stops.map(toRunStop),
      /*
       * M4.8a — the pre-start is a check on the VEHICLE, so it belongs to the
       * day's vehicle rather than to either run.
       */
      preStartCompletedAt: preStart ? preStart.completedAt.toISOString() : null,
    };
  },

  /**
   * The lists the driver answers from, as Settings holds them (Matt, 21 Oct).
   *
   * Switched-off options come back too, marked: the app offers only the active
   * ones, and needs the rest to show what an earlier report said.
   */
  async lists(): Promise<DriverLists> {
    return settingsRepository.driverLists();
  },

  /**
   * Today's in-service vehicles for the picker (Matt, 21 Oct).
   *
   * One driver per vehicle per day, so a vehicle another driver chose comes back
   * with `takenBy` — the picker shows "Taken by X" rather than letting the tap
   * fail.
   */
  async vehicleOptions(caller: DriverCaller): Promise<DriverVehicleOptions> {
    const date = todayInSydney();
    const rows = await driverRepository.vehicleOptions(date);

    return {
      date,
      vehicles: rows.map((row) => ({
        id: row.id,
        rego: row.rego,
        label: row.label,
        type: row.type,
        takenBy:
          row.chosenById !== null && row.chosenById !== caller.userId ? row.chosenByName : null,
        mine: row.chosenById === caller.userId,
      })),
    };
  },

  /**
   * The driver chooses the vehicle they are driving today.
   *
   * Choosing again moves them to the new vehicle; the pre-start, defects and
   * tip-off from then on are filed against it. Not queued on the phone: the
   * driver needs the answer before the pre-start.
   */
  async chooseVehicle(input: ChooseVehicle, caller: DriverCaller): Promise<DriverVehicleChoice> {
    const date = todayInSydney();

    const vehicle = await driverRepository.findVehicle(input.vehicleId);
    if (!vehicle) throw AppError.notFound('No such vehicle');

    if (!vehicle.active) {
      throw AppError.conflict(`${vehicle.rego} is out of service — choose another vehicle`);
    }

    const result = await driverRepository.chooseVehicle({
      date,
      vehicleId: vehicle.id,
      driverId: caller.userId,
      driverName: caller.name,
    });

    if (!result.ok) {
      throw AppError.conflict(
        `${vehicle.rego} is taken by ${result.takenBy} today — choose another vehicle`,
      );
    }

    log.info({ driverId: caller.userId, date, rego: vehicle.rego }, 'vehicle chosen for the day');
    return { date, vehicleId: vehicle.id, rego: vehicle.rego, label: vehicle.label };
  },

  async job(jobId: string, caller: DriverCaller): Promise<DriverJob> {
    const stop = await requireStop(jobId, caller);
    const [detail, contamination] = await Promise.all([
      loadJobDetail(jobId),
      driverRepository.findContaminationReport(jobId),
    ]);
    const photos = await toDriverPhotos(detail.photos);

    return {
      ...toRunStop(stop),
      accessNotes: stop.accessNotes,
      gateHours: stop.gateHours,
      inductionRequired: stop.inductionRequired,
      craneAvailable: stop.craneAvailable,
      siteContactName: stop.siteContactName,
      siteContactMobile: stop.siteContactMobile,
      notes: stop.notes,
      readyDate: stop.readyDate,
      arrivedAt: stop.arrivedAt ? stop.arrivedAt.toISOString() : null,
      completedAt: stop.completedAt ? stop.completedAt.toISOString() : null,
      photos,
      // Their five-shot protocol, sent as DATA so the app prompts for the right
      // ones without hard-coding them. See `REQUIRED_PHOTOS`.
      requiredPhotos: [...REQUIRED_PHOTOS],
      /*
       * ⚠️ The area is what the OFFICE recorded, echoed back for reference — a
       * driver never types it (Matt, 55:32). Null stays null: the fixed-price
       * builder's job genuinely has no area, and a zero would read as "measured
       * nothing".
       */
      capturedAreaM2: stop.expectedAreaM2,
      // Only a crane figure. An estimated one is the output of a tip-off
      // reconciliation, and a whole-load weighbridge one was never lifted —
      // showing either here would read as a crane measurement.
      craneScaleKg: craneReadingOf(stop),
      // Same gate as the total: neither has a per-bag breakdown, and echoing a
      // stale one next to it would read as a measurement.
      bagWeights: craneReadingOf(stop) === null ? [] : (stop.bagWeights ?? []),
      // A STORED fact, stamped when the driver saved the screen. Deriving it from
      // `completedAt` deadlocked the phone: completion is blocked until weights
      // are recorded, so it could not become true until the job was already done.
      weightsRecordedAt: stop.weightsRecordedAt?.toISOString() ?? null,
      riskAssessment: detail.riskAssessment
        ? {
            completedAt: detail.riskAssessment.completedAt.toISOString(),
            safeToProceed: detail.riskAssessment.safeToProceed,
            uploadState: detail.riskAssessment.uploadState,
            // The generated PDF is a background step (M4.8b step 3); null until
            // it exists, which is the normal state at the fence.
            document: null,
          }
        : null,
      messages: detail.messages.map((message) => ({
        id: message.id,
        body: message.body,
        author: message.author,
        at: message.at.toISOString(),
        fromDriver: message.fromDriver,
      })),
      // M4.7 — so the job says "reported" instead of offering the form again.
      contamination: contamination
        ? {
            reportedAt: contamination.reportedAt.toISOString(),
            type: contamination.type,
            extent: contamination.extent,
          }
        : null,
    };
  },

  /** M8.6 · W102 — the driver's side of the office ↔ driver thread. */
  async sendMessage(jobId: string, body: string, caller: DriverCaller): Promise<void> {
    const stop = await requireStop(jobId, caller);

    const trimmed = body.trim();
    if (!trimmed) {
      throw AppError.validation('Write something before sending', [
        { path: 'body', message: 'A message cannot be empty' },
      ]);
    }

    const message = await addDriverMessage({
      jobId,
      body: trimmed,
      authorId: caller.userId,
      author: caller.name,
      at: new Date(),
    });

    /*
     * M8.6 — and the office is told.
     *
     * A driver writes from a site because they are stuck at it — "gate locked,
     * nobody here". The message used to sit on the job until somebody happened
     * to open it, while the driver waited at the gate. Keyed on the message:
     * every one is new, and reading one must not hide the next.
     */
    await notificationService.notifyOffice({
      audience: 'dispatch',
      category: 'message',
      severity: 'action',
      title: `Driver message — #${String(stop.jobNumber)} ${stop.siteName}`,
      body: `${caller.name}: ${previewOf(trimmed)}`,
      href: `/admin/jobs/${jobId}?tab=comments&thread=driver`,
      subjectKey: `driver-message:${message.id}`,
      jobId,
      jobNumber: stop.jobNumber,
    });
  },

  /**
   * M4.2 — status, with the driver's own timestamp and position.
   *
   * ── Why a replayed action is a success, not a conflict ────────────────────
   * The phone queues actions offline and replays them on reconnect. A job
   * already in the target state means the earlier attempt landed — the driver
   * did what they meant to, and answering 409 would make their app show a
   * failure for something that worked. So this returns quietly.
   *
   * Moving BACKWARDS is different and is refused: that is not a replay, it is a
   * stale action arriving after a later one, and applying it would rewrite the
   * timeline.
   */
  async updateStatus(jobId: string, input: StatusUpdate, caller: DriverCaller): Promise<void> {
    const stop = await requireStop(jobId, caller);
    const occurredAt = new Date(input.occurredAt);

    if (stop.status === 'cancelled') {
      throw AppError.conflict('The office cancelled this job — do not collect it');
    }

    const target = TRANSITION_TARGETS[input.transition];
    if (stop.status === target) return; // Replay. Already where it should be.

    if (RANK[stop.status] > RANK[target]) {
      throw AppError.conflict(
        `This job is already ${LABEL[stop.status]} — it cannot go back to ${LABEL[target]}`,
      );
    }

    const changed = await driverRepository.transition({
      jobId,
      driverId: caller.userId,
      to: target,
      fromStatuses: [...ALLOWED_FROM[input.transition]],
      occurredAt,
      ...(target === 'arrived' ? { arrivedAt: occurredAt } : {}),
    });

    if (!changed) {
      // The status moved between the read above and the write. Almost always a
      // second replay of the same action arriving concurrently.
      return;
    }

    await driverRepository.appendEvent({
      jobId,
      at: occurredAt,
      label: EVENT_LABEL[input.transition],
      actor: caller.name,
      status: target,
      detail: null,
      latitude: input.position?.latitude ?? null,
      longitude: input.position?.longitude ?? null,
    });
    // After the write, so "Start driving" counts as starting the run it is checked against.
    await onLiveMap(caller, input.position, occurredAt);

    /*
     * M8.1 — "our driver is on the way".
     *
     * ⚠️ Only on `in-transit`, and only after the transition actually changed
     * something. `arrived` is not messaged: by then the driver is at the gate
     * and a message is no use to anybody. The replay guards above mean a phone
     * re-sending a queued action (§6A.8) cannot produce a second message.
     */
    if (target === 'in-transit') await jobNotices.enRoute(jobId);
  },

  /**
   * M4.10 — complete, with a plain note.
   *
   * `onSiteMinutes` is derived here rather than stored by the phone: it is
   * `arrivedAt → now`, and both ends must come from the same clock or the
   * duration is meaningless. It is the basis of the extra-load-time charge, so
   * it has to be defensible.
   */
  async complete(jobId: string, input: Completion, caller: DriverCaller): Promise<void> {
    const stop = await requireStop(jobId, caller);
    const occurredAt = new Date(input.occurredAt);

    if (stop.status === 'completed') return; // Replay.
    if (stop.status === 'cancelled') {
      throw AppError.conflict('The office cancelled this job — do not collect it');
    }

    /*
     * M4.8b — where the account requires a Site Risk Assessment, it must exist
     * before the job can be closed. Checked at COMPLETION rather than at arrival
     * because Matt was explicit (1:07:26) that the assessment must never gate
     * access to the job — the driver decides when to fill it in.
     */
    if (stop.riskAssessmentRequired && stop.riskAssessmentDoneAt === null) {
      throw AppError.conflict('This site needs a risk assessment before the job can be completed');
    }

    const onSiteMinutes =
      stop.arrivedAt === null
        ? null
        : Math.max(0, Math.round((occurredAt.getTime() - stop.arrivedAt.getTime()) / 60_000));

    const changed = await driverRepository.transition({
      jobId,
      driverId: caller.userId,
      to: 'completed',
      fromStatuses: ['assigned', 'in-transit', 'arrived'],
      occurredAt,
      completedAt: occurredAt,
      onSiteMinutes,
    });

    if (!changed) return;

    await driverRepository.appendEvent({
      jobId,
      at: occurredAt,
      label: 'Job completed',
      actor: caller.name,
      status: 'completed',
      detail: input.note.trim() || null,
      latitude: input.position?.latitude ?? null,
      longitude: input.position?.longitude ?? null,
    });
    await onLiveMap(caller, input.position, occurredAt);

    /*
     * M8.2 · F24 — the completion summary, with the photo count.
     *
     * ⚠️ Last, and unable to throw. A driver standing on a site with a queued
     * action must never see a failure because a mail server was down — the
     * completion is what the invoice is raised from, and it is already written.
     */
    await jobNotices.completed(jobId);

    // The run completes with its last stop and leaves the board (21 Oct).
    if (stop.runId) await runRepository.closeIfFinished(stop.runId.toHexString());

    /*
     * Matt, 27 Nov — a per-kg job is billed on what was weighed: the bags'
     * crane-scale kg, else the kg it was booked at until the weighbridge.
     * Settled before the invoice is raised. Cannot throw.
     */
    await jobService.settleBilledWeight(jobId, caller.name);

    /*
     * Matt, 21 Oct — the invoice is created and sent now, not when somebody in
     * the office gets to it. Cannot throw: a billing problem reaches the office
     * as a bell, never the driver as a failed completion.
     */
    await invoiceService.invoiceCompletedJob(jobId);

    log.info({ jobId, jobNumber: stop.jobNumber, onSiteMinutes }, 'job completed on the phone');
  },

  /**
   * M4.3 — bags and the crane-scale weight.
   *
   * ⚠️ There is deliberately no `areaM2` here. Matt, 55:32: *"they won't enter
   * the square meter information — that will be entered in the admin side before
   * the job."* A driver looking at a pile cannot tell its area, so asking would
   * only produce whatever got them past the field — and that figure is what the
   * job is priced on.
   */
  async captureWeights(jobId: string, input: WeightCapture, caller: DriverCaller): Promise<void> {
    const stop = await requireStop(jobId, caller);

    const perBag = input.bagWeights;
    const sentAnyWeight =
      input.craneScaleKg !== null || (perBag !== undefined && perBag.length > 0);

    if (input.loadType === 'hand-load' && sentAnyWeight) {
      throw AppError.validation('A hand-loaded job has no crane weight', [
        {
          path: perBag !== undefined && perBag.length > 0 ? 'bagWeights' : 'craneScaleKg',
          message: 'Leave this empty on a hand load — the weight comes from the weighbridge',
        },
      ]);
    }

    /*
     * There is no "this account records square metres only" refusal any more
     * (7 Dec). Matt: *"Bag weights should be recorded on all jobs for our own
     * data. If the customer does not need the data, then they won't receive
     * it."* Every bagged job is weighed; what the customer is shown is decided
     * where it leaves the building — see `customerSeesWeight`.
     */
    const { craneScaleKg, bagWeights } = resolveWeights(input, {
      weightRequired: stop.accountRecordsWeight || stop.chargedPerKg,
    });

    /*
     * Charged per kg and bagged (27 Nov): the crane-scale kg IS the bill, so it
     * must be there. "Bagged" is the driver saying there are bags to lift — a
     * site with nothing on it is a futile job, and loose board is a hand load,
     * which is billed on its booked kg until the weighbridge.
     */
    if (stop.chargedPerKg && input.loadType === 'bagged') {
      if (input.bagCount === 0) {
        throw AppError.validation('This job is charged per kg — count the bags', [
          {
            path: 'bagCount',
            message: 'Enter how many bags you collected, or choose Hand load if it was loose',
          },
        ]);
      }
      if (craneScaleKg === null || craneScaleKg <= 0) {
        throw AppError.validation('This job is charged per kg — weigh every bag', [
          {
            path: 'bagWeights',
            message: 'Weigh each bag on the crane scale — the customer is billed on that weight',
          },
        ]);
      }
    }

    await driverRepository.recordWeights({
      jobId,
      driverId: caller.userId,
      bagCount: input.bagCount,
      loadType: input.loadType,
      bagWeights,
      craneScaleKg,
      recordedAt: new Date(input.occurredAt),
    });

    await driverRepository.appendEvent({
      jobId,
      at: new Date(input.occurredAt),
      label: 'Weights captured',
      actor: caller.name,
      status: null,
      detail: describeWeights(input.bagCount, bagWeights, craneScaleKg),
      latitude: input.position?.latitude ?? null,
      longitude: input.position?.longitude ?? null,
    });
    await onLiveMap(caller, input.position, input.occurredAt);

    /*
     * Last, and deliberately not inside a transaction with the weights above.
     * The weights are what the driver came to record; the overage charge is
     * derived from them. If pricing is misconfigured the collection must still
     * be saved — see principle 2 at the top of this file.
     */
    await syncExtraBagCharge({
      jobId,
      jobNumber: stop.jobNumber,
      allowedBags: stop.bagCount,
      collectedBags: input.bagCount,
      caller,
      occurredAt: new Date(input.occurredAt),
      position: input.position,
    });
  },

  /**
   * M4.5 — register a photo and hand back somewhere to put the bytes.
   *
   * The bytes never pass through this API: the phone PUTs them straight to
   * object storage with the presigned URL returned here (§6A.10 #9). See the
   * note at the top of `integrations/storage.ts` for why.
   */
  async presignPhoto(
    jobId: string,
    input: {
      caption: string;
      /**
       * ⚠️ Carried all the way to the record. It arrives validated on every
       * request and was, for a long time, quietly discarded here — see the note
       * on `driverRepository.addPhoto`.
       */
      slot: string | null;
      contentType: string;
      contentLength: number;
      takenAt: string;
      position: GeoFix | null;
    },
    caller: DriverCaller,
  ): Promise<{ photoId: string; upload: PresignedUpload }> {
    await requireStop(jobId, caller);

    assertUploadable(input);

    const key = buildKey({
      scope: 'jobs',
      ownerId: jobId,
      kind: 'photos',
      contentType: input.contentType,
    });

    /*
     * The record is written BEFORE the bytes arrive, and that is deliberate: the
     * phone may upload minutes later over a bad connection, and the office
     * should be able to see that a photo is coming. An orphaned record with no
     * object behind it is a visible gap; an uploaded object with no record is
     * invisible and unfindable.
     */
    const [upload, photoId] = await Promise.all([
      getStorage().presignUpload({
        key,
        contentType: input.contentType,
        contentLength: input.contentLength,
      }),
      driverRepository.addPhoto({
        jobId,
        slot: input.slot,
        caption: input.caption.trim() || 'Site photo',
        takenAt: new Date(input.takenAt),
        takenBy: caller.name,
        latitude: input.position?.latitude ?? null,
        longitude: input.position?.longitude ?? null,
        storageKey: key,
      }),
    ]);

    await onLiveMap(caller, input.position, input.takenAt);
    return { photoId, upload };
  },

  /**
   * M4.5 — the phone reporting that the bytes are in the bucket.
   *
   * ── Why the phone tells us rather than us checking ────────────────────────
   * The alternative is a HEAD against storage every time a job is opened, which
   * is one network round trip per photo per read, on the screen a driver opens
   * most. The phone already knows — it holds the PUT's response — so it says so
   * once and we believe it. It has no incentive to lie, and the failure mode if
   * a confirmation is lost is a photo that reads as "still sending" while being
   * perfectly safe, which is the harmless direction to be wrong in.
   */
  async confirmPhotoUpload(jobId: string, photoId: string, caller: DriverCaller): Promise<void> {
    await requireStop(jobId, caller);

    const photo = await driverRepository.findPhoto(photoId, jobId);
    if (!photo) throw AppError.notFound('No such photo on this job');

    await driverRepository.markPhotoUploaded(photoId, jobId, new Date());
  },

  async removePhoto(jobId: string, photoId: string, caller: DriverCaller): Promise<void> {
    await requireStop(jobId, caller);

    const photo = await driverRepository.findPhoto(photoId, jobId);
    if (!photo) throw AppError.notFound('No such photo on this job');

    await driverRepository.removePhoto(photoId, jobId);

    // The object goes too. A photo the office cannot see is not evidence, and
    // leaving orphaned bytes in the bucket costs money for nothing.
    if (photo.storageKey) {
      await getStorage().remove(photo.storageKey);
    }
  },

  /**
   * M4.6 — mark futile. This is the money loop.
   *
   * The customer certified at booking that the site was ready and accessible
   * (M5.2). Photo + GPS + timestamp at the point of failure turns a disputed
   * phone call into an invoice line that survives a challenge — which is why at
   * least one photo is required and the reason is structured, never free text.
   */
  async markFutile(jobId: string, input: FutileReport, caller: DriverCaller): Promise<void> {
    const stop = await requireStop(jobId, caller);
    const occurredAt = new Date(input.occurredAt);
    const reasonLabel = await requireListOption('cantCollectReasons', input.reason, 'reason');

    /*
     * ⚠️ Refused BEFORE anything is written. This used to check only
     * `completed`, and it ignored whether the status change below matched —
     * so a report queued offline that reached a job the office had since
     * cancelled still raised the $120 fee and opened a review against a job
     * nobody was meant to collect.
     */
    const refusal = futileRefusal(stop.status);
    if (refusal) throw refusal;

    if (stop.status !== 'futile') {
      const changed = await driverRepository.transition({
        jobId,
        driverId: caller.userId,
        to: 'futile',
        fromStatuses: ['assigned', 'in-transit', 'arrived'],
        occurredAt,
        completedAt: occurredAt,
      });

      if (!changed) {
        // The job moved between the read above and this write. Almost always a
        // second replay of this same report landing at once — which is fine,
        // it is futile now. Anything else is a real refusal.
        const now = await requireStop(jobId, caller);
        if (now.status !== 'futile') {
          throw (
            futileRefusal(now.status) ??
            AppError.conflict('This job has changed — ring the office before you leave')
          );
        }
      }
    }

    /*
     * From here the job IS futile — by this request or an earlier attempt —
     * and each step below is idempotent on its own.
     *
     * ⚠️ That is the half-saved fix. A replay used to return straight away on
     * "already futile", so a first attempt that moved the status and then
     * failed on the charge, the review or the timeline could never be finished:
     * the fee was never raised and the office never heard about the pickup.
     * Now the phone's retry completes whatever is missing and duplicates
     * nothing.
     */

    // The photos this report names are its evidence — see `fileEvidencePhotos`.
    await driverRepository.fileEvidencePhotos(jobId, input.photoIds, 'futile');

    await raiseChargeOnce({
      jobId,
      code: FUTILE_CODE,
      caller,
      occurredAt,
      photoCount: input.photoIds.length,
      note: input.note.trim() || null,
      position: input.position ?? null,
    });

    /*
     * M2.6 — a futile job opens a REVIEW for the office.
     *
     * The driver has done all they can; somebody now has to decide whether the
     * pickup is rescheduled or cancelled, and ring the customer. Without this
     * the job would simply sit as futile with nobody owning the next step —
     * which is how a builder finds out by noticing the truck never came back.
     *
     * Idempotent, so a replayed futile report does not open a second review.
     */
    await queueRepository.openFutileReview({
      jobId,
      reason: input.reason,
      note: input.note.trim() || null,
      markedAt: occurredAt,
      latitude: input.position?.latitude ?? null,
      longitude: input.position?.longitude ?? null,
    });

    // Once: a retry that finds the line already written leaves it alone.
    if (!(await driverRepository.hasStatusEvent(jobId, 'futile'))) {
      await driverRepository.appendEvent({
        jobId,
        at: occurredAt,
        label: 'Marked futile',
        actor: caller.name,
        status: 'futile',
        detail: input.note.trim() || reasonLabel,
        latitude: input.position?.latitude ?? null,
        longitude: input.position?.longitude ?? null,
      });
    }
    await onLiveMap(caller, input.position, occurredAt);

    /*
     * M2.6 — and people are told, now rather than when somebody opens a queue.
     *
     * The office owns the next step (rebook or cancel) and the allocator has a
     * slot on a run to refill. The customer hears the same day, while the site
     * still remembers why — the fee otherwise first surfaces on an invoice,
     * weeks later, as an argument. Both are keyed on the job, so a phone
     * replaying this report tells nobody twice, and neither can throw.
     */
    const note = input.note.trim();

    await notificationService.notifyOffice({
      audience: 'dispatch',
      category: 'exception',
      severity: 'action',
      title: `Futile pickup — #${String(stop.jobNumber)} ${stop.siteName}`,
      body: `${caller.name} could not collect: ${reasonLabel}.${note ? ` ${note}` : ''} Rebook or cancel it.`,
      href: '/admin/queues/futile',
      // The allocator cannot open the queues; the job shows them what happened.
      allocatorHref: `/admin/jobs/${jobId}`,
      subjectKey: `futile:${jobId}`,
      jobId,
      jobNumber: stop.jobNumber,
    });

    await jobNotices.futile(jobId, reasonLabel);

    // A futile stop is a finished one (21 Oct) — it may have been the run's last.
    if (stop.runId) await runRepository.closeIfFinished(stop.runId.toHexString());

    log.info({ jobId, jobNumber: stop.jobNumber, reason: input.reason }, 'job marked futile');
  },

  /**
   * "Unarrive" from the driver's job screen (Matt, 21 Oct) — see
   * `jobService.clearArrival`, which the office's button uses too.
   *
   * A replay is a success: the first attempt took the job off this driver's
   * run, so a queued copy arriving later can no longer find it on their sheet.
   */
  async unarrive(jobId: string, input: Unarrive, caller: DriverCaller): Promise<void> {
    const stop = await driverRepository.findJobForDriver(jobId, caller.userId);

    if (!stop) {
      if (await driverRepository.wasUnarrivedBy(jobId, caller.name)) return;
      throw AppError.notFound('That job is not on your run sheet');
    }

    if (stop.status === 'cancelled') {
      throw AppError.conflict('The office cancelled this job — do not collect it');
    }

    await jobService.clearArrival(jobId, { userId: caller.userId, name: caller.name }, 'driver');
    await onLiveMap(caller, input.position, input.occurredAt);
  },

  /**
   * M4.7 — contamination, which raises a charge into the approval queue (M2.7).
   *
   * The job still completes: the driver took the load. What changes is that a
   * charge now needs the office's approval, and the office approves it by
   * looking at the photo.
   */
  async markContaminated(
    jobId: string,
    input: ContaminationReport,
    caller: DriverCaller,
  ): Promise<ContaminationOutcome> {
    const stop = await requireStop(jobId, caller);
    const occurredAt = new Date(input.occurredAt);

    if (stop.status === 'cancelled') {
      throw AppError.conflict('The office cancelled this job — do not collect it');
    }
    if (stop.status === 'futile') {
      throw AppError.conflict(
        'This job was marked as could not collect, so there is no load to report on',
      );
    }
    const typeLabel = await requireListOption('contaminationTypes', input.type, 'type');

    /*
     * The photos this report names ARE its evidence, whatever the phone filed
     * them as — see `fileEvidencePhotos`. Done before the one-report check, so
     * a replay that finishes a half-saved report still files them.
     */
    await driverRepository.fileEvidencePhotos(jobId, input.photoIds, 'contamination');

    /*
     * ⚠️ ONE report per job.
     *
     * Every report used to be accepted: the first raised the charge, and each
     * one after it added another "Contamination reported" line — eleven on one
     * job in the dev data, because nothing ever told the phone a report had
     * been made. A second report now changes nothing. It only finishes what an
     * earlier attempt at the FIRST left undone, which is what makes a replay
     * after a half-saved report safe rather than lost.
     */
    const existing = await driverRepository.findContaminationReport(jobId);
    if (existing) {
      const chargeRaised = existing.legacy
        ? false
        : await finishContaminationReport(jobId, existing, caller);
      return { chargeRaised };
    }

    const created = await driverRepository.recordContaminationReport({
      jobId,
      type: input.type,
      extent: input.extent,
      note: input.note.trim() || null,
      reportedAt: occurredAt,
      reportedByUserId: caller.userId,
      reportedByName: caller.name,
      latitude: input.position?.latitude ?? null,
      longitude: input.position?.longitude ?? null,
    });

    // Lost a race to a replay of this same report, which will finish it.
    if (!created) return { chargeRaised: false };

    const chargeRaised = await raiseChargeOnce({
      jobId,
      code: CONTAMINATION_CODE,
      caller,
      occurredAt,
      photoCount: input.photoIds.length,
      note: describeContamination(input.type, input.extent, input.note.trim() || null),
      position: input.position ?? null,
    });

    await driverRepository.appendEvent({
      jobId,
      at: occurredAt,
      label: 'Contamination reported',
      actor: caller.name,
      status: null,
      detail: `${typeLabel} · ${input.extent}`,
      latitude: input.position?.latitude ?? null,
      longitude: input.position?.longitude ?? null,
    });
    await driverRepository.markContaminationOnTimeline(jobId, new Date());
    await onLiveMap(caller, input.position, occurredAt);

    log.info(
      { jobId, jobNumber: stop.jobNumber, type: input.type, extent: input.extent, chargeRaised },
      'contamination reported',
    );

    /*
     * The report is recorded either way. This only tells the caller whether a
     * charge went with it, so nobody is promised an approval that is never
     * coming.
     */
    return { chargeRaised };
  },

  /**
   * M4.8a — the pre-start checklist.
   *
   * ⚠️ A failed item is not a warning to dismiss. Chain of Responsibility makes
   * this an OPERATOR obligation, so each failure becomes a defect report (M4.9)
   * that somebody has to close.
   *
   * ⚠️ The rego is resolved HERE, not taken from `input`. `input.vehicleRego` is
   * whatever the phone had on its cached run sheet, which is blank for any
   * driver with no vehicle — and a blank plate files both this record and its
   * defects against no vehicle at all, where the office never sees them. It is
   * the vehicle the driver chose for `input.date` (Matt, 21 Oct).
   */
  async submitPreStart(input: PreStartSubmission, caller: DriverCaller): Promise<void> {
    const [{ stops }, vehicle] = await Promise.all([
      driverRepository.runSheet(caller.userId, input.date),
      requireVehicle(caller, input.date),
    ]);
    const first = stops[0];

    if (!first) {
      throw AppError.conflict('You have no runs on that date, so there is nothing to check in for');
    }

    const labels = new Map<string, string>(PRE_START_ITEMS.map((item) => [item.key, item.label]));

    const failed = input.items
      .filter((item) => item.state === 'fail')
      .map((item) => ({
        key: item.key,
        label: labels.get(item.key) ?? item.key,
        note: item.note,
      }));

    const preStartId = await driverRepository.savePreStart({
      jobId: first._id.toHexString(),
      date: input.date,
      driverId: caller.userId,
      driverName: caller.name,
      completedAt: new Date(input.occurredAt),
      vehicleId: vehicle.id,
      vehicleRego: vehicle.rego,
      odometerKm: input.odometerKm,
      failedItems: failed,
      // Every answer, so the vehicle page can open the full check.
      items: input.items.map((item) => ({
        key: item.key,
        label: labels.get(item.key) ?? item.key,
        state: item.state,
        note: item.note,
      })),
      // The denominator. A wall of green ticks is noise, but "3 of 14" is not.
      itemsChecked: input.items.length,
    });

    /*
     * One defect per failed item, so each is closed on its own. `unroadworthy`
     * is not inferred from the checklist — the driver grades severity when they
     * report it directly. A pre-start failure defaults to needing attention,
     * which is a booking, not a grounding.
     */
    for (const item of failed) {
      await driverRepository.reportDefect({
        vehicleId: vehicle.id,
        vehicleRego: vehicle.rego,
        reportedByUserId: caller.userId,
        reportedByName: caller.name,
        severity: 'needs-attention',
        summary: item.label,
        detail: item.note,
        photoIds: [],
        occurredAt: new Date(input.occurredAt),
        latitude: input.position?.latitude ?? null,
        longitude: input.position?.longitude ?? null,
        preStartId,
        preStartItemKey: item.key,
      });
    }

    log.info(
      { driverId: caller.userId, date: input.date, failures: failed.length },
      'pre-start submitted',
    );
  },

  /**
   * M4.8b — the Site Risk Assessment.
   *
   * Saved as a plain replayable payload. The PDF, the QR scan and the handoff to
   * the builder's portal are recorded as STATES on it rather than being
   * prerequisites for saving, because this has to work at a fence with no
   * signal.
   */
  async submitRiskAssessment(input: SiteRiskAssessment, caller: DriverCaller): Promise<void> {
    const stop = await requireStop(input.jobId, caller);

    // Resolved to labels on write, so the office never needs the key table to
    // read the record back — and so a later change to the key list cannot
    // silently rewrite what a past assessment said. The lists are editable in
    // Settings (Matt, 21 Oct); a key they never held is kept as written, as
    // before, so an app with its own copy of the list is never refused.
    const lists = await settingsRepository.driverLists();
    const hazardLabels = new Map(lists.siteHazards.map((item) => [item.key, item.label]));
    const controlLabels = new Map(lists.riskControls.map((item) => [item.key, item.label]));

    await driverRepository.saveRiskAssessment({
      jobId: input.jobId,
      driverId: caller.userId,
      driverName: caller.name,
      completedAt: new Date(input.occurredAt),
      hazards: input.hazardKeys.map((key) => hazardLabels.get(key) ?? key),
      controls: input.controlKeys.map((key) => controlLabels.get(key) ?? key),
      note: input.note,
      safeToProceed: input.safeToProceed,
      swmsVersion: input.swmsVersion,
      builderPortalCode: input.builderPortalCode,
    });

    await driverRepository.appendEvent({
      jobId: input.jobId,
      at: new Date(input.occurredAt),
      label: input.safeToProceed ? 'Risk assessment completed' : 'Work stopped — site unsafe',
      actor: caller.name,
      status: null,
      detail: input.note.trim() || null,
      latitude: input.position?.latitude ?? null,
      longitude: input.position?.longitude ?? null,
    });
    await onLiveMap(caller, input.position, input.occurredAt);

    if (!input.safeToProceed) {
      log.warn(
        { jobId: input.jobId, jobNumber: stop.jobNumber, driver: caller.name },
        'driver judged a site unsafe and stopped work',
      );

      /*
       * ⚠️ One of only two URGENT notifications in the system.
       *
       * A driver has walked off a site. Somebody has to ring the builder now —
       * waiting for the nightly sweep would mean finding out tomorrow that a
       * pickup did not happen and nobody knew why.
       */
      await notificationService.notifyOffice({
        // The allocator too: the stop has to come off today's plan.
        audience: 'dispatch',
        category: 'exception',
        severity: 'urgent',
        title: `Site unsafe — #${String(stop.jobNumber)} stopped`,
        body: `${caller.name} judged ${stop.siteName} unsafe and did not collect. ${input.note.trim() || 'No note given.'}`,
        href: `/admin/jobs/${input.jobId}`,
        subjectKey: `site-unsafe:${input.jobId}`,
        jobId: input.jobId,
        jobNumber: stop.jobNumber,
      });
    }
  },

  /**
   * M4.4 — the reconciliation preview.
   *
   * A read, so the driver sees the deduct-and-average result BEFORE committing
   * it. A wildly wrong imputed figure almost always means a mistyped crane
   * weight, and they are still standing at the weighbridge.
   */
  async previewTipOff(
    runId: string,
    totalKg: number,
    caller: DriverCaller,
  ): Promise<TipOffReconciliation> {
    const run = await driverRepository.stopsForReconciliation(runId, caller.userId);
    if (!run) throw AppError.notFound('No such run on your sheet');

    return reconcileTipOff({
      runId,
      runName: run.runName,
      date: run.date,
      totalKg,
      stops: run.stops,
      openStops: run.openStops,
    });
  },

  /**
   * M4.4 — somewhere to put the weighbridge docket photo.
   *
   * The docket belongs to the RUN, not to any one stop, so it cannot go through
   * `presignPhoto`: that writes a `jobphotos` row, and there is no job to hang
   * this on. Nor should there be — the docket evidences the whole load, and
   * filing it against an arbitrary stop would misattribute it.
   *
   * So there is no photo RECORD here, only an object. The key comes straight
   * back to the caller, who sends it as `docketPhotoId` on the tip-off, and it
   * is stored as `docketPhotoKey` on the run's docket. That is why `photoId`
   * below IS the storage key: the ticket shape stays identical to the job one,
   * so a client handles both the same way.
   */
  async presignDocketPhoto(
    runId: string,
    input: { contentType: string; contentLength: number },
    caller: DriverCaller,
  ): Promise<{ photoId: string; upload: PresignedUpload }> {
    // Same ownership gate as the tip-off itself — a driver may only attach a
    // docket to a run on their own sheet.
    const run = await driverRepository.stopsForReconciliation(runId, caller.userId);
    if (!run) throw AppError.notFound('No such run on your sheet');

    assertUploadable(input);

    const key = buildKey({
      scope: 'runs',
      ownerId: runId,
      kind: 'dockets',
      contentType: input.contentType,
    });

    const upload = await getStorage().presignUpload({
      key,
      contentType: input.contentType,
      contentLength: input.contentLength,
    });

    return { photoId: key, upload };
  },

  /**
   * M4.4 — commit the docket and write the imputed weights.
   *
   * ⚠️ Refuses a reconciliation that does not add up. These figures go onto
   * diversion certificates and EPA records; committing a negative or
   * unattributable remainder would corrupt one, and unpicking it later means
   * reissuing a document with a customer's name on it.
   */
  async recordTipOff(input: TipOffEntry, caller: DriverCaller): Promise<void> {
    const run = await driverRepository.stopsForReconciliation(input.runId, caller.userId);
    if (!run) throw AppError.notFound('No such run on your sheet');

    /*
     * A weighbridge docket covers one load. The same number on a second run is
     * almost always the first docket entered twice — and the monthly tipping
     * bill is audited against these, so it is refused with where it was used.
     * Re-recording THIS run's own docket is a correction and stays allowed.
     */
    const docket = input.docketReference.trim();
    if (docket !== '') {
      const usedOn = await driverRepository.docketUsedOnOtherRun(docket, input.runId);
      if (usedOn) {
        throw new AppError(
          409,
          'CONFLICT',
          `Docket ${docket} is already recorded on ${usedOn.runName} (${usedOn.date})`,
          { issues: [{ path: 'docketReference', message: 'Check the number on the docket' }] },
        );
      }
    }

    const reconciliation = reconcileTipOff({
      runId: input.runId,
      runName: run.runName,
      date: run.date,
      totalKg: input.totalKg,
      stops: run.stops,
      openStops: run.openStops,
    });

    if (reconciliation.looksWrong) {
      throw AppError.conflict(
        reconciliation.warning ?? 'That docket does not reconcile against the weights captured',
      );
    }

    // The vehicle the driver chose for the run's day. Never a reason to refuse
    // the docket — a tip-off with no vehicle is still the weighbridge figure.
    const vehicle = await resolveVehicle(caller, run.date);

    await driverRepository.recordTipOff({
      runId: input.runId,
      driverId: caller.userId,
      /*
       * The RUN's day, never the one the phone sent (7 Dec). A docket entered
       * after midnight, or replayed from the outbox the next morning, belongs
       * to the run it weighs. `input.date` is still accepted — older apps send
       * it — and ignored.
       */
      date: run.date,
      totalKg: input.totalKg,
      docketReference: input.docketReference,
      // The wire calls it an id; it is the storage key the run-scoped upload returned.
      docketPhotoKey: input.docketPhotoId,
      tippedOffAt: new Date(input.occurredAt),
      vehicleId: vehicle?.id ?? null,
      vehicleRego: vehicle?.rego ?? null,
    });

    await driverRepository.applyImputedWeights(
      reconciliation.lines
        .filter((line): line is typeof line & { imputedKg: number } => line.imputedKg !== null)
        .map((line) => ({
          jobId: line.jobId,
          imputedKg: line.imputedKg,
          // The truck carried only this job — weighed, at the weighbridge (16 Nov).
          wholeLoad: line.wholeLoad === true,
        })),
    );

    log.info(
      {
        runId: input.runId,
        totalKg: input.totalKg,
        measuredKg: reconciliation.measuredKg,
        remainderKg: reconciliation.remainderKg,
        apportionedTo: reconciliation.lines.filter((line) => line.imputedKg !== null).length,
      },
      'tip-off recorded and reconciled',
    );

    /*
     * Matt, 27 Nov — a per-kg job is billed on its weighbridge figure where the
     * rule allows, and the office is told what changed. Cannot throw: the
     * docket is written and the driver is standing at the weighbridge.
     */
    await jobService.billFromTipOff({
      stops: run.stops,
      lines: reconciliation.lines,
      actor: caller.name,
      at: new Date(input.occurredAt),
    });

    /*
     * M9.5 — draft a Certificate of Recycling for every crane-weighed stop.
     *
     * ── Why here, and not when the job was completed ─────────────────────
     * This is the first moment the certificate is fully knowable. The docket
     * number and the tip date only exist once the truck has been over the
     * weighbridge, and they are what let an assessor check the tonnage against
     * the facility rather than take our word for it. A draft cut at completion
     * would carry an empty audit block for ever.
     *
     * ⚠️ Last, and it cannot throw — `autoPrepareForRun` swallows its own
     * failures. A driver standing at a weighbridge must never see a
     * reconciliation refused because a certificate could not be drafted, and
     * the docket is already written.
     */
    await reportService.autoPrepareForRun(input.runId);
  },

  /**
   * M4.9 — a defect reported directly, rather than off a pre-start item.
   *
   * ⚠️ Same rule as the pre-start: the rego comes from the driver's vehicle for
   * the day, not from
   * `input`. The report screen sends the literal string `Unknown` when it has no
   * run sheet to read one off, which files the defect against a truck that does
   * not exist and cannot be found again.
   */
  /**
   * M4.9 — somewhere to put a defect photo.
   *
   * ── Why this is scoped to the vehicle and not a defect ────────────────────
   * The photo is taken while the driver is filling the form, before the defect
   * record exists — so there is no defect id to file it under. Same shape as
   * the weighbridge docket: the key comes back, the phone PUTs the bytes, and
   * the key travels to the server as one of `photoIds` when the report is sent.
   *
   * ── Why the rego comes from the pairing ───────────────────────────────────
   * Same rule as the report itself: a driver photographs the truck they are
   * signed into, and letting the client name the vehicle would let a defect —
   * and its evidence — be filed against somebody else's.
   */
  async presignDefectPhoto(
    input: { contentType: string; contentLength: number },
    caller: DriverCaller,
  ): Promise<{ photoId: string; upload: PresignedUpload }> {
    // Called for the vehicle check, not the plate: a driver with no vehicle
    // today should be refused here exactly as they are on the report itself,
    // rather than uploading bytes that can never be attached to anything.
    await requireVehicle(caller, todayInSydney());

    assertUploadable(input);

    const key = buildKey({
      scope: 'defects',
      ownerId: caller.userId,
      kind: 'photos',
      contentType: input.contentType,
    });

    const upload = await getStorage().presignUpload({
      key,
      contentType: input.contentType,
      contentLength: input.contentLength,
    });

    return { photoId: key, upload };
  },

  async reportDefect(input: DefectReport, caller: DriverCaller): Promise<void> {
    // The vehicle of the day the driver found it — a queued report replayed
    // tomorrow still lands on the truck they were in.
    const vehicle = await requireVehicle(caller, todayInSydney(new Date(input.occurredAt)));

    const defectId = await driverRepository.reportDefect({
      vehicleId: vehicle.id,
      vehicleRego: vehicle.rego,
      reportedByUserId: caller.userId,
      reportedByName: caller.name,
      severity: input.severity,
      summary: input.summary,
      detail: input.detail,
      photoIds: input.photoIds,
      occurredAt: new Date(input.occurredAt),
      latitude: input.position?.latitude ?? null,
      longitude: input.position?.longitude ?? null,
    });

    // An unroadworthy truck is the one report that has to reach somebody today.
    const level = input.severity === 'unroadworthy' ? 'warn' : 'info';
    log[level](
      { defectId, rego: vehicle.rego, severity: input.severity, driver: caller.name },
      'vehicle defect reported',
    );

    /*
     * ⚠️ The other URGENT case. An unroadworthy truck cannot be driven, and the
     * allocator may be about to put it on tomorrow's run. Everything else a
     * driver reports waits for the sweep.
     */
    if (input.severity === 'unroadworthy') {
      await notificationService.notifyOffice({
        /*
         * The people who can open the fleet screens — the allocator, who would
         * otherwise put this truck on tomorrow's run, and not office staff,
         * whose link to the vehicles page opened "Forbidden".
         */
        audience: 'fleet',
        category: 'exception',
        severity: 'urgent',
        title: `${vehicle.rego} reported UNROADWORTHY`,
        body: `${caller.name}: ${input.summary}. Do not allocate this vehicle until it is cleared.`,
        href: '/admin/vehicles',
        subjectKey: `unroadworthy:${defectId}`,
      });
    }
  },
};

/* ── Helpers ─────────────────────────────────────────────────────────────── */

/**
 * The upload rules, shared by the job photo and the tip-off docket.
 *
 * Both hand out a presigned URL with the declared length signed into it, so both
 * have to refuse the same things — and refuse them HERE, before a URL exists,
 * rather than letting the bucket reject the PUT where the phone gets a signature
 * error it cannot explain to the driver.
 */
function assertUploadable(input: { contentType: string; contentLength: number }): void {
  if (!UPLOADABLE_TYPES.has(input.contentType)) {
    throw AppError.validation('That file type cannot be uploaded', [
      { path: 'contentType', message: 'Photos must be JPEG, PNG, HEIC or WebP' },
    ]);
  }

  if (input.contentLength > MAX_UPLOAD_BYTES) {
    throw AppError.validation('That photo is too large', [
      {
        path: 'contentLength',
        message: `Photos must be under ${String(Math.round(MAX_UPLOAD_BYTES / 1024 / 1024))} MB`,
      },
    ]);
  }
}

interface DayVehicle {
  /** The vehicle's `_id` — what every record about the vehicle links to. */
  id: string;
  rego: string;
  label: string;
  /** False when it came from the old office pairing rather than the driver's choice. */
  chosen: boolean;
}

/**
 * The vehicle this driver is on for that day, or null.
 *
 * The driver's own choice first (Matt, 21 Oct). Then the old office pairing,
 * so an app build without the vehicle picker keeps working — unless another
 * driver has chosen that truck for the day, because one truck never has two
 * drivers.
 *
 * `caller.vehicleRego` wins when the auth layer already resolved it, so this
 * stays a single lookup per request rather than one per call site.
 */
async function resolveVehicle(caller: DriverCaller, date: string): Promise<DayVehicle | null> {
  if (caller.vehicleRego !== null) {
    // Still the fleet record, so what is saved links to the vehicle, not the plate.
    const known = await driverRepository.findVehicleByRego(caller.vehicleRego);
    return known ? { ...known, chosen: false } : null;
  }

  const chosen = await driverRepository.findVehicleChoice(caller.userId, date);
  if (chosen) return { ...chosen, chosen: true };

  // By the driver's user id since 5 Nov — it was by name.
  const paired = await driverRepository.findAssignedVehicle(caller.userId);
  if (!paired) return null;

  const holder = await driverRepository.vehicleChosenBy(paired.id, date);
  if (holder && holder.driverId !== caller.userId) return null;

  return { ...paired, chosen: false };
}

/**
 * The vehicle this driver is on for that day, or a 409 they can act on.
 *
 * ⚠️ Used by every record that is ABOUT a vehicle rather than about a job.
 * Chain of Responsibility makes a pre-start a record of which truck was checked;
 * one filed against an unknown truck satisfies nothing, and — because the office
 * finds defects through the vehicle they link to — it also disappears from the
 * only screen anybody would look at. Refusing is the honest outcome, and the message names
 * the fix rather than the fault.
 */
async function requireVehicle(caller: DriverCaller, date: string): Promise<DayVehicle> {
  const vehicle = await resolveVehicle(caller, date);

  if (!vehicle) {
    throw AppError.conflict(
      'Choose the vehicle you are driving today first — it is the first step of the pre-start',
    );
  }

  return vehicle;
}

/**
 * The stop, or a 404.
 *
 * 404 rather than 403 for a job belonging to another driver: a 403 confirms the
 * job exists, and the phone has no business learning that.
 */
async function requireStop(jobId: string, caller: DriverCaller): Promise<DriverStopRow> {
  const stop = await driverRepository.findJobForDriver(jobId, caller.userId);
  if (!stop) throw AppError.notFound('That job is not on your run sheet');
  return stop;
}

/**
 * The wording of the option a driver picked, or a 422.
 *
 * A switched-off option is still accepted: a report queued on the phone before
 * the office switched it off must not fail when signal returns.
 */
async function requireListOption(
  list: 'cantCollectReasons' | 'contaminationTypes',
  key: string,
  path: string,
): Promise<string> {
  const label = optionLabel((await settingsRepository.driverLists())[list], key);
  if (label === null) {
    throw AppError.validation('That option is not on the list — refresh the app and pick again', [
      { path, message: 'Pick an option from the list' },
    ]);
  }
  return label;
}

/**
 * Raises a driver charge at most once per job.
 *
 * ⚠️ The idempotency that matters most in this file. A phone replaying a queued
 * contamination report would otherwise raise a second $90 charge, and the office
 * would approve both — the customer is then billed twice for one pile of timber.
 */
async function raiseChargeOnce(input: {
  jobId: string;
  code: typeof CONTAMINATION_CODE | typeof FUTILE_CODE;
  caller: DriverCaller;
  occurredAt: Date;
  photoCount: number;
  note: string | null;
  /** The driver's fix, carried onto the charge — see the note on the model. */
  position: GeoFix | null;
}): Promise<boolean> {
  /*
   * Already charged means already charged — but the caller needs to KNOW that
   * rather than merely be spared a duplicate. This returned void, so the phone
   * reported success either way and told the driver a charge was on its way to
   * the office when none had been raised.
   */
  if (await driverRepository.hasCharge(input.jobId, input.code)) return false;

  // The customer's own price where their card has one (Matt, 16 Nov).
  const priced = await pricingService.priceAdditionalService(input.code, {
    jobId: input.jobId,
  });

  await driverRepository.raiseCharge({
    jobId: input.jobId,
    code: input.code,
    description: priced.label,
    quantity: 1,
    unitRate: priced.amountExGst,
    amount: centsToMoney(moneyToCents(priced.amountExGst)),
    raisedBy: input.caller.name,
    raisedAt: input.occurredAt,
    photoCount: input.photoCount,
    note: input.note,
    latitude: input.position?.latitude ?? null,
    longitude: input.position?.longitude ?? null,
  });

  return true;
}

/**
 * Why a job in this status cannot be marked futile, or null when it can.
 *
 * `futile` itself is allowed: that is a replay, and a replay must be able to
 * finish a report an earlier attempt half-saved — see `markFutile`.
 */
function futileRefusal(status: JobStatus): AppError | null {
  switch (status) {
    case 'cancelled':
      return AppError.conflict('The office cancelled this job — do not collect it');
    case 'completed':
    case 'admin-complete':
      return AppError.conflict('This job is already completed, so it cannot be marked futile');
    case 'booked':
      return AppError.conflict(
        'This job is no longer on your run — ring the office before you leave',
      );
    case 'assigned':
    case 'in-transit':
    case 'arrived':
    case 'futile':
      return null;
  }
}

/**
 * Completes a stored report that an earlier attempt left half-done.
 *
 * The report row is written first, so a failure after it — pricing missing,
 * the database blinking — used to leave the report recorded and never charged.
 * The phone retries; this finishes the job from the STORED report rather than
 * the retry's body, so the charge and the timeline describe what the driver
 * actually reported the first time. Both steps are guarded, so a completed
 * report passes straight through.
 */
async function finishContaminationReport(
  jobId: string,
  report: ContaminationReportRow,
  caller: DriverCaller,
): Promise<boolean> {
  const position =
    report.latitude !== null && report.longitude !== null
      ? { latitude: report.latitude, longitude: report.longitude, accuracyMetres: null }
      : null;

  const chargeRaised = await raiseChargeOnce({
    jobId,
    code: CONTAMINATION_CODE,
    caller,
    occurredAt: report.reportedAt,
    photoCount: await driverRepository.countEvidencePhotos(jobId, 'contamination'),
    note: describeContamination(report.type, report.extent, report.note),
    position,
  });

  if (report.timelineRecordedAt === null) {
    await driverRepository.appendEvent({
      jobId,
      at: report.reportedAt,
      label: 'Contamination reported',
      actor: caller.name,
      status: null,
      detail:
        report.type !== null && report.extent !== null ? `${report.type} · ${report.extent}` : null,
      latitude: report.latitude,
      longitude: report.longitude,
    });
    await driverRepository.markContaminationOnTimeline(jobId, new Date());
  }

  return chargeRaised;
}

/**
 * The stored photo rows, as the driver app needs to see them.
 *
 * ── Why a URL is signed here and not stored ───────────────────────────────
 * The bytes are in a private bucket — that is the whole point of presigning the
 * upload — so there is no lasting address to keep. A signed read URL expires
 * (`S3_URL_TTL_SECONDS`), which makes it exactly the wrong thing to persist on a
 * record: it would work the day it was written and be a dead link forever after.
 * Signing on read costs no network call (it is a local HMAC over the request)
 * and is always valid for the screen that asked.
 *
 * ── Why an unconfirmed photo gets no URL ──────────────────────────────────
 * A URL to an object that has not been uploaded is a valid signature over
 * nothing: the browser renders a broken image. On a photo checklist that reads
 * as "the evidence is lost" rather than "still sending", which is the more
 * alarming of the two and the less true.
 *
 * ── Why a failure here is not a failure of the screen ─────────────────────
 * Signing is local, so it realistically only throws if storage is misconfigured
 * — and a driver standing at a gate should still get their job, their access
 * notes and their checklist. A missing thumbnail is a degraded screen; an error
 * page is no screen at all.
 */
async function toDriverPhotos(rows: readonly DriverPhotoRow[]): Promise<DriverPhoto[]> {
  const storage = getStorage();

  return Promise.all(
    rows.map(async (photo) => {
      const uploaded = photo.uploadedAt !== null;

      let url: string | null = null;
      if (uploaded && photo.storageKey !== null) {
        url = await storage.presignDownload(photo.storageKey).catch((error: unknown) => {
          log.warn({ err: error, photoId: photo.id }, 'could not sign a photo view URL');
          return null;
        });
      }

      return {
        id: photo.id,
        slot: photo.slot,
        caption: photo.caption,
        takenAt: photo.takenAt.toISOString(),
        latitude: photo.latitude,
        longitude: photo.longitude,
        uploaded,
        url,
      };
    }),
  );
}

function toRunStop(row: DriverStopRow): RunStop {
  return {
    jobId: row._id.toHexString(),
    jobNumber: row.jobNumber,
    // 1-based: the driver navigates by "job 3 of 7", and a zero would read as
    // a bug on a screen somebody is holding at a gate.
    sequence: row.runSequence ?? 1,
    status: row.status,
    accountName: row.accountName,
    builderName: row.builderName,
    siteName: row.siteName,
    lotNumber: row.lotNumber,
    addressLine: row.addressLine,
    suburb: row.suburb,
    postcode: row.postcode,
    zoneId: row.zoneId,
    zoneLabel: row.zoneLabel,
    latitude: row.latitude,
    longitude: row.longitude,
    // The contract wants a number here. The distinction between "no area" and
    // "zero area" matters to PRICING and to the tip-off split, both of which
    // read the job directly — not to a driver looking at a stop card.
    expectedAreaM2: row.expectedAreaM2 ?? 0,
    /*
     * `?? 'suburb'` for the same reason the model defaults to it: a job booked
     * before the geocoder existed has no such field, and claiming `geocoded`
     * for one would send a driver confidently to a suburb centre.
     */
    locationSource: row.locationSource ?? 'suburb',
    bagCount: row.bagCount,
    /*
     * `?? null` because a job booked before per-bag capture shipped has no such
     * field at all, and the contract declares this one nullable-but-present. An
     * absent key is not the same as a null to a generated client: the phone's
     * model requires it, so omitting it fails to parse the whole stop rather
     * than reading as "the driver has not counted yet".
     */
    collectedBagCount: row.collectedBagCount ?? null,
    freightItemName: row.freightItemName,
    itemQuantity: row.itemQuantity,
    setPriceItem: row.setPriceItem,
    loadType: row.loadType,
    capturesWeight: row.capturesWeight,
    chargedPerKg: row.chargedPerKg,
    expectedWeightKg: row.expectedWeightKg ?? null,
    poNumber: row.poNumber,
    urgent: row.serviceLevel === 'urgent',
    riskAssessmentRequired: row.riskAssessmentRequired,
    riskAssessmentDoneAt: row.riskAssessmentDoneAt ? row.riskAssessmentDoneAt.toISOString() : null,
    photoCount: row.photoCount,
    // Server-side there is no outbox: anything the API can see has arrived.
    hasQueuedActions: false,
    runId: row.runId ? row.runId.toHexString() : '',
  };
}

/* ── Weights (M4.3) ──────────────────────────────────────────────────────── */

/**
 * The heaviest total the crane scale can credibly report for one stop.
 *
 * Mirrors the per-reading cap in `WeightCaptureSchema`. The schema can bound
 * each bag but not their sum, so 200 bags of 20 tonnes would otherwise validate
 * and land on an invoice.
 */
const MAX_STOP_KG = 20000;

/**
 * Turns what the phone sent into the pair the job stores.
 *
 * ── The total is DERIVED, never trusted ───────────────────────────────────
 * Matt, 06:34, wants a reading per bag. Once those exist, a separately typed
 * total is a second source of truth for one quantity — and it is the copy that
 * reaches the invoice and the diversion certificate. So the server adds the
 * bags up and ignores any total the client sent alongside them.
 *
 * ── Why `undefined` and `[]` are not the same ─────────────────────────────
 * `undefined` is a phone that queued this pickup offline before per-bag capture
 * shipped: it has a total and no breakdown, and rejecting it would discard a
 * collection that physically happened. `[]` is a client saying nothing was
 * lifted — a hand load, or a bagged job on an m²-only account from a phone
 * that predates 7 Dec, when those were never weighed.
 *
 * ── Lenient on purpose (7 Dec) ────────────────────────────────────────────
 * Every bagged job is weighed now, but the PHONE enforces that, not this. A
 * phone queues its saves in an outbox, and a refusal the server did not make
 * yesterday strands a save that is already queued. So:
 *   • `weightRequired` (the account records weight, or the job is charged per
 *     kg) — one reading per bag, exactly as before;
 *   • otherwise an empty list is still accepted (no crane kg), and a list
 *     that is not empty must still have one reading per bag.
 */
function resolveWeights(
  input: WeightCapture,
  rule: { weightRequired: boolean },
): { craneScaleKg: number | null; bagWeights: number[] } {
  if (input.bagWeights === undefined) {
    return { craneScaleKg: input.craneScaleKg, bagWeights: [] };
  }

  const bagWeights = input.bagWeights;
  const mustMatch = input.loadType === 'bagged' && (rule.weightRequired || bagWeights.length > 0);

  /*
   * One reading per bag, or the breakdown does not describe the load that was
   * collected. Refusing here rather than at month end matters: the driver is
   * still on site and can put the missing bag back on the scale.
   */
  if (mustMatch && bagWeights.length !== input.bagCount) {
    const bagsWere = input.bagCount === 1 ? 'bag was' : 'bags were';
    const weightsWere = bagWeights.length === 1 ? 'weight was' : 'weights were';

    throw AppError.validation('Every bag needs its own weight', [
      {
        path: 'bagWeights',
        message: `${String(input.bagCount)} ${bagsWere} collected but ${String(bagWeights.length)} ${weightsWere} entered — one reading per bag.`,
      },
    ]);
  }

  if (bagWeights.length === 0) return { craneScaleKg: null, bagWeights };

  /*
   * Rounded to the kilogram, like every other figure that reaches a certificate
   * (see `reconcileTipOff`). Adding decimal readings otherwise yields
   * 1239.9999999999998, and that is the number the builder reads.
   */
  const total = Math.round(bagWeights.reduce((sum, kg) => sum + kg, 0));

  if (total > MAX_STOP_KG) {
    throw AppError.validation('That is heavier than the truck can carry', [
      {
        path: 'bagWeights',
        message: `Those bags add up to ${String(total)} kg. Check the scale readings.`,
      },
    ]);
  }

  return { craneScaleKg: total, bagWeights };
}

/**
 * The line the office reads on the job timeline.
 *
 * The individual readings are spelled out rather than summarised: "4 bags,
 * 1240 kg" cannot answer *which* bag was overloaded, and answering that is the
 * reason they are captured at all.
 */
function describeWeights(
  bagCount: number,
  bagWeights: number[],
  craneScaleKg: number | null,
): string {
  const bags = `${String(bagCount)} ${bagCount === 1 ? 'bag' : 'bags'}`;
  if (craneScaleKg === null) return `${bags}, hand loaded`;

  const total = `${bags}, ${String(craneScaleKg)} kg on the crane scale`;
  return bagWeights.length > 0 ? `${total} (${bagWeights.map(String).join(', ')} kg)` : total;
}

/**
 * Keeps the extra-bag charge in step with what the driver counted.
 *
 * ── The rule, in Matt's words ─────────────────────────────────────────────
 * 07:37: *"if the purchase order's only got two bags on it and there's three
 * bags on a site, for instance, that extra bag needs to be on a separate
 * invoice like for an overage."* And 08:28: *"anything over that original PO
 * needs to get sent off for approval."*
 *
 * So the excess is charged, but never on the base invoice — Matt, 09:55: *"the
 * original invoice for the job… has to go out exactly matching what the build
 * has given us."* Raising it with `source: 'driver'` is what does that: the
 * invoicing split routes driver charges onto their own invoice with no PO
 * number, where they wait for the builder to issue a second order (M7.3).
 *
 * ── Why the driver is not asked about any of this ─────────────────────────
 * Matt, 09:02: *"the driver doesn't really know, he's just going to tell us
 * what's on site. The system has to sort of understand that this job's got an
 * extra bag on it than what it should have."* Nothing here surfaces on the
 * phone. The driver records four bags; the office finds a charge to approve.
 *
 * ── Why a sync rather than raise-once ─────────────────────────────────────
 * An overage is a quantity, not an event. A driver who saves four bags and
 * corrects it to six must end up with one charge for four extras — not a stale
 * charge for two, and not two charges.
 */
async function syncExtraBagCharge(input: {
  jobId: string;
  jobNumber: number;
  /** The allowance frozen off the purchase order at booking. */
  allowedBags: number;
  collectedBags: number;
  caller: DriverCaller;
  occurredAt: Date;
  position: GeoFix | null;
}): Promise<void> {
  const excess = input.collectedBags - input.allowedBags;

  const note = async (detail: string): Promise<void> => {
    await driverRepository.appendEvent({
      jobId: input.jobId,
      at: input.occurredAt,
      label: 'Extra bags',
      actor: 'System',
      status: null,
      detail,
      latitude: input.position?.latitude ?? null,
      longitude: input.position?.longitude ?? null,
    });
  };

  /*
   * At or under the allowance. This is the correction path: a driver who saved
   * six bags and has just fixed it to two must not leave a charge for four
   * behind. Nothing to do where no charge was ever raised.
   */
  if (excess <= 0) {
    if (await driverRepository.removePendingCharge(input.jobId, EXTRA_BAG_CODE)) {
      await note(
        `Corrected to ${String(input.collectedBags)} bags, within the ${String(input.allowedBags)} the order allows. Extra-bag charge withdrawn.`,
      );
    }
    return;
  }

  /*
   * ⚠️ Never let this stop the weights being saved. A missing `extra-bags` rate
   * is a settings problem in the office, and a driver at a kerb can do nothing
   * about it — so it is logged loudly and left for the office to pick up rather
   * than thrown back at the phone.
   */
  let perBagExGst: string;
  try {
    perBagExGst = (
      await pricingService.priceAdditionalService(EXTRA_BAG_CODE, { jobId: input.jobId })
    ).amountExGst;
  } catch (error) {
    log.error(
      { jobId: input.jobId, jobNumber: input.jobNumber, excess, err: error },
      'no extra-bags rate is configured — overage NOT charged, weights saved',
    );
    await note(
      `${String(excess)} bag${excess === 1 ? '' : 's'} over the ${String(input.allowedBags)} on the order, but no extra-bag rate is configured. Raise this charge by hand.`,
    );

    /*
     * "Left for the office to pick up" meant a log line and a timeline note —
     * so the charge was simply lost unless somebody opened this job. The office
     * is told. Money, so the office roles only.
     */
    await notificationService.notifyOffice({
      category: 'exception',
      severity: 'action',
      title: `Extra bags not charged — #${String(input.jobNumber)}`,
      body:
        `${String(excess)} bag${excess === 1 ? '' : 's'} over the ${String(input.allowedBags)} on the order, ` +
        'but no extra-bag price is set. Set it in Settings, then add the charge on the job.',
      href: `/admin/jobs/${input.jobId}?tab=charges`,
      subjectKey: `extra-bags-unpriced:${input.jobId}`,
      jobId: input.jobId,
      jobNumber: input.jobNumber,
    });
    return;
  }

  const amountExGst = centsToMoney(moneyToCents(perBagExGst) * excess);

  const outcome = await driverRepository.syncPendingCharge({
    jobId: input.jobId,
    code: EXTRA_BAG_CODE,
    description: `${String(excess)} bag${excess === 1 ? '' : 's'} beyond the ${String(input.allowedBags)} on the purchase order`,
    quantity: excess,
    unitRate: perBagExGst,
    amount: amountExGst,
    // The driver counted the bags; the system worked out that they exceed the
    // order. Attributing it to them alone would misread the timeline.
    raisedBy: `System · counted by ${input.caller.name}`,
    raisedAt: input.occurredAt,
    note: `Order allows ${String(input.allowedBags)}; ${String(input.collectedBags)} collected. Needs its own purchase order.`,
  });

  if (outcome === 'unchanged') return;

  if (outcome === 'locked') {
    /*
     * The office has already approved or rejected an overage on this job, and
     * the driver has since changed the count. Rewriting a decided amount under
     * somebody would be worse than flagging it.
     */
    log.warn(
      { jobId: input.jobId, jobNumber: input.jobNumber, excess },
      'extra-bag charge already decided by the office — count changed, left alone',
    );
    await note(
      `Bag count changed to ${String(input.collectedBags)} (${String(excess)} over the order), but the extra-bag charge has already been decided. Check it by hand.`,
    );
    return;
  }

  log.info(
    {
      jobId: input.jobId,
      jobNumber: input.jobNumber,
      allowedBags: input.allowedBags,
      collectedBags: input.collectedBags,
      excess,
      outcome,
    },
    'extra bags over the purchase order — charge queued for approval',
  );

  await note(
    outcome === 'created'
      ? `${String(input.collectedBags)} bags collected against an order for ${String(input.allowedBags)}. ${String(excess)} extra queued for approval — needs its own purchase order.`
      : `Bag count revised to ${String(input.collectedBags)}. Extra-bag charge updated to ${String(excess)}.`,
  );
}

/* ── Status machinery ────────────────────────────────────────────────────── */

const TRANSITION_TARGETS = {
  'in-transit': 'in-transit',
  arrived: 'arrived',
  completed: 'completed',
} as const;

const ALLOWED_FROM = {
  'in-transit': ['assigned'],
  arrived: ['assigned', 'in-transit'],
  completed: ['assigned', 'in-transit', 'arrived'],
} as const satisfies Record<string, readonly RunStop['status'][]>;

/**
 * How far through the day each status is.
 *
 * Used only to tell a REPLAY (same state, fine) from a STALE action arriving
 * after a later one (backwards, refused). Terminal states rank highest so
 * nothing reopens them.
 */
const RANK: Record<RunStop['status'], number> = {
  booked: 0,
  assigned: 1,
  'in-transit': 2,
  arrived: 3,
  completed: 4,
  'admin-complete': 5,
  futile: 4,
  cancelled: 5,
};

const LABEL: Record<RunStop['status'], string> = {
  booked: 'booked',
  assigned: 'assigned',
  'in-transit': 'en route',
  arrived: 'on site',
  completed: 'completed',
  'admin-complete': 'admin complete',
  futile: 'futile',
  cancelled: 'cancelled',
};

const EVENT_LABEL = {
  'in-transit': 'Driver en route',
  arrived: 'Driver on site',
  completed: 'Job completed',
} as const;
