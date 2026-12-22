import * as z from 'zod';
import {
  IsoDateSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  ObjectIdSchema,
} from './primitives.js';
import { ZoneSchema } from './party.js';
import { VehicleTypeSchema } from './fleet.js';
import {
  EXCEPTION_REASONS,
  EXCEPTION_REASON_LABELS,
  ExceptionReasonSchema,
  JobStatusSchema,
  LocationSourceSchema,
  SraDocumentSchema,
  SraUploadStateSchema,
  type PhotoPurpose,
} from './jobs.js';

/**
 * The driver app (M4).
 *
 * ── Why this is a contract and not just types for one app ─────────────────
 * §6A.4 is explicit: the Flutter app codegens its Dart client from the published
 * spec, so these shapes are implemented **twice** — once in the React PWA and
 * once in Flutter. A shape defined inside `apps/driver` would be a shape the
 * native app has to guess at. Every field below is therefore a decision made
 * once, here.
 *
 * ── Everything here is designed to be written offline ─────────────────────
 * M4.12: the whole app works with no signal. So each mutation payload is
 * **self-contained and replayable** — it carries its own timestamp and position
 * rather than relying on "now" at the moment the server receives it. A driver
 * marks a job complete at 09:14 in a dead zone and it syncs at 11:30; the
 * on-site duration must still be right, because the Extra Load Time charge is
 * computed from it (M6.7).
 */

/* ── The run sheet (M4.1 · W35, W31, W38) ─────────────────────────────────── */

/**
 * How the load gets handled, which decides whether it can be weighed at all.
 *
 * This is the distinction M4.4's whole algorithm turns on: ~60–70% of jobs are
 * bagged and get weighed on a crane scale; ~30%+ are hand-loaded and **cannot be
 * weighed** — there is no bag to lift. Modelling it as a nullable weight would
 * lose the difference between "not weighed yet" and "unweighable".
 */
export const LOAD_TYPES = ['bagged', 'hand-load'] as const;
export const LoadTypeSchema = z.enum(LOAD_TYPES).meta({ id: 'LoadType' });
export type LoadType = z.infer<typeof LoadTypeSchema>;

export const LOAD_TYPE_LABELS: Record<LoadType, string> = {
  bagged: 'Bagged — weigh on the crane scale',
  'hand-load': 'Hand load — cannot be weighed',
};

/**
 * M4.5 — the required-photo checklist for a stop.
 *
 * Their actual protocol, in order: front of site · pile before · pile after ·
 * site closed · and if it cannot be closed, the cars still on site. That last
 * one is pure commercial defence — *"we get blamed for leaving everything open,
 * so we take evidential proof that this person was still here when we left."*
 *
 * Configurable per site or per job (Matt asked for "a prompt of what's in the
 * photos that are required, and a space to put in any others"), which is why it
 * arrives as data rather than being hard-coded in the app.
 *
 * 7 Dec — the last two are one-or-the-other, never both: *"site closed photo or
 * cars still on-site photo, not both."* That is `oneOfGroup`. Read the rules
 * with `unmetPhotoRules` (photo-rules.ts) rather than filtering on `required`.
 */
export const RequiredPhotoSchema = z
  .object({
    key: NonEmptyStringSchema,
    label: NonEmptyStringSchema,
    /** Shown under the label — what a good version of this shot contains. */
    hint: z.string(),
    /**
     * True when THIS slot must be filled on its own. False for a slot in a
     * `oneOfGroup` — and false there on purpose, so a phone that predates the
     * group is never blocked from finishing a job.
     */
    required: z
      .boolean()
      .describe(
        'True when this slot must be filled on its own. Always false for a slot in a `oneOfGroup`: ' +
          'the group decides what is needed, and a client that ignores groups is never blocked by one.',
      ),
    /**
     * Slots sharing a non-null value form a group, and at least ONE of them
     * needs an uploaded photo. Null for an ordinary slot.
     */
    oneOfGroup: z
      .string()
      .nullable()
      // An API from before 7 Dec sends no `oneOfGroup`: read it as an ordinary
      // slot instead of refusing the whole job (final QA, 7 Dec — web before API).
      .default(null)
      .describe(
        'Null for an ordinary slot. Slots that share a non-null `oneOfGroup` form a group, and at ' +
          'least ONE photo from the group must reach storage (`DriverPhoto.uploaded`) before the job ' +
          'counts as photographed — e.g. "Site closed" or "Cars on site", not both. Every slot in a ' +
          'group has `required: false`. Clients should list the group as one item ("Site closed or ' +
          'Cars on site") and stop asking for the others once one is taken.',
      ),
  })
  .meta({ id: 'RequiredPhoto' });

export const DriverPhotoSchema = z
  .object({
    id: NonEmptyStringSchema,
    /** Matches a `RequiredPhoto.key`, or null for a free-form extra. */
    slot: z.string().nullable(),
    caption: NonEmptyStringSchema,
    takenAt: IsoDateTimeSchema,
    latitude: z.number().nullable(),
    longitude: z.number().nullable(),
    /**
     * False until the phone has confirmed the bytes reached storage.
     *
     * ⚠️ This is NOT "a record exists". The record is written while the upload
     * URL is being signed, so it exists before any byte does — deriving this
     * from the record's presence put a green tick on shots that never sent.
     */
    uploaded: z.boolean(),
    /**
     * A short-lived URL for looking at the photo, or null when there is nothing
     * to look at yet.
     *
     * Signed per read rather than stored, because it expires (`S3_URL_TTL_SECONDS`)
     * — a URL persisted anywhere would be a link that works in testing and is
     * dead by the time anyone needs it. Null while `uploaded` is false: the
     * object does not exist, and a URL to it would render as a broken image,
     * which reads as "your photo is lost" rather than "still sending".
     */
    url: z.string().nullable(),
  })
  .meta({ id: 'DriverPhoto' });

/**
 * What a photo is evidence OF: the pickup itself, or one of the two exception
 * reports.
 *
 * ── Why this is decided in one place ──────────────────────────────────────
 * The could-not-collect and contamination screens take photos onto the same job
 * as the five-shot checklist, and every screen used to show every photo. So the
 * could-not-collect screen listed "pile before" as its evidence — and counted
 * it, which let a report through with no photo of the problem at all — while
 * the checklist filed the locked gate under "anything else". The office review
 * screens then showed all of them as the evidence for one charge.
 *
 * Each screen now asks this function, and so does the API when it picks the
 * photos an office decision rests on, so the phone and the console cannot
 * disagree about which picture belongs to which report.
 *
 * The list itself (`PHOTO_PURPOSES`) is in `jobs.ts`, because `JobPhoto`
 * carries the purpose to the job card and this file imports from that one.
 */

/** The `slot` an exception screen files its evidence under. */
export const EVIDENCE_PHOTO_SLOTS = {
  futile: 'futile',
  contamination: 'contamination',
} as const satisfies Record<Exclude<PhotoPurpose, 'job'>, string>;

/**
 * The captions those screens have always written.
 *
 * ⚠️ Load-bearing for photos taken BEFORE the slot tag existed: they were filed
 * as slot-less extras, and the caption is the only thing that says which report
 * they belong to. Change these strings and every such photo silently becomes an
 * ordinary job photo again — including on reviews the office has not decided.
 */
export const EVIDENCE_PHOTO_CAPTIONS = {
  futile: 'Could not collect — evidence',
  contamination: 'Contamination — evidence',
} as const satisfies Record<Exclude<PhotoPurpose, 'job'>, string>;

export function photoPurpose(photo: { slot?: string | null; caption: string }): PhotoPurpose {
  if (photo.slot === EVIDENCE_PHOTO_SLOTS.futile) return 'futile';
  if (photo.slot === EVIDENCE_PHOTO_SLOTS.contamination) return 'contamination';

  // `== null` rather than `=== null`: a stored photo older than the field has
  // no `slot` at all, and that is the legacy case this branch exists for.
  if (photo.slot == null) {
    if (photo.caption === EVIDENCE_PHOTO_CAPTIONS.futile) return 'futile';
    if (photo.caption === EVIDENCE_PHOTO_CAPTIONS.contamination) return 'contamination';
  }

  return 'job';
}

/**
 * Which photos an office decision on a charge rests on.
 *
 * A contamination charge is approved by looking at the contamination, and a
 * futile fee by looking at what stopped the pickup — not at the pile-before
 * shot of a different moment. Every other charge (extra bags, extra time, an
 * office adjustment) is judged against the ordinary job photos.
 */
export function evidencePurposeForCharge(code: string): PhotoPurpose {
  if (code === 'contamination') return 'contamination';
  if (code === 'futile-pickup') return 'futile';
  return 'job';
}

/** One stop on today's run. Flat: a run sheet must render with no lookups. */
export const RunStopSchema = z
  .object({
    jobId: ObjectIdSchema,
    jobNumber: z.number().int().positive(),
    /** 1-based position in the run. The driver navigates by "job 3 of 7". */
    sequence: z.number().int().positive(),
    status: JobStatusSchema,
    accountName: NonEmptyStringSchema,
    builderName: z.string(),
    siteName: NonEmptyStringSchema,
    /** M2.9 — the lot number is as important as the street number in a new estate. */
    lotNumber: z.string().nullable(),
    addressLine: NonEmptyStringSchema,
    suburb: NonEmptyStringSchema,
    postcode: z.string(),
    zoneId: ZoneSchema,
    /** The zone's name, resolved server-side. */
    zoneLabel: NonEmptyStringSchema,
    latitude: z.number(),
    longitude: z.number(),
    /**
     * Whether the pin above is the SITE or merely its suburb.
     *
     * ── Why a driver's phone is told this ──────────────────────────────────
     * `geocoded` means the address itself resolved and the pin is worth
     * navigating to. `suburb` means it did not — the geocoder failed, was no
     * more precise than the suburb, or landed implausibly far from the one the
     * office picked — and the pin is the suburb's own centre.
     *
     * Without this field the two are indistinguishable, so a client has to
     * assume the worst and navigate by the address string forever, even once
     * every job is properly geocoded. With it, "navigate to the pin when it is
     * real, to the address when it is not" is a decision the app can make.
     *
     * ⚠️ Every job booked before the geocoder existed carries `suburb`, and
     * they are not back-filled: a job's address is frozen at booking. So expect
     * this value for a long time yet, not as an error but as the truth.
     */
    locationSource: LocationSourceSchema,
    expectedAreaM2: z.number().nonnegative(),
    /**
     * What the ORDER allowed for — copied off the purchase order when the job
     * was booked and frozen there, like the area and the rate.
     *
     * ⚠️ Not what the driver found. The two are separate quantities because the
     * base invoice is priced on this one and has to match the builder's order
     * exactly (Matt, 09:55), while the overage is charged separately. Writing
     * the driver's count over the top of this is what made the excess
     * unknowable, and therefore unbillable.
     */
    bagCount: z.number().int().nonnegative(),
    /**
     * What the driver actually put on the crane, once they have (M4.3).
     *
     * Null until the weights screen is saved — which is different from zero, an
     * honest "there was nothing to collect".
     */
    collectedBagCount: z.number().int().nonnegative().nullable(),
    /**
     * What the office booked — "Hook bin 10 m³" — so the driver knows what to
     * collect before they arrive (6 Nov). Additive: older phone builds ignore it.
     */
    freightItemName: z.string(),
    /** How many of it — two hook bins (6 Nov). Always 1 on a plasterboard item. */
    itemQuantity: z.number().int().positive(),
    /**
     * True for a set-price item — a hook bin — which is COUNTED, not measured:
     * show "2 × Hook bin 10 m³" in place of the m² (6 Nov).
     */
    setPriceItem: z.boolean(),
    loadType: LoadTypeSchema,
    /**
     * Whether to ask for crane-scale weights. Always true since 7 Dec: every
     * bagged job is weighed, bag by bag, for PlastaGo's own records — whether
     * the CUSTOMER sees those kg is decided on the server. Kept for older apps,
     * which read it to show the weight fields.
     */
    capturesWeight: z
      .boolean()
      .describe(
        'Always true: weigh every bag on every bagged job. Kept for older apps. Whether the customer sees the kg is decided by the server.',
      ),
    /**
     * Charged per kg (27 Nov). A bagged one must have every bag weighed — the
     * API refuses the weights without them — and a hand-loaded one is billed
     * on its booked kg until the weighbridge. Additive: older builds ignore it.
     */
    chargedPerKg: z.boolean(),
    /**
     * The kg the job was booked at (30 Nov) — what a per-kg job is billed on
     * until something better arrives. Shown in place of the m² on a per-kg
     * job, which usually has none. Null when none was given. Additive: older
     * builds ignore it, and an older API reads as null.
     */
    expectedWeightKg: z.number().nonnegative().nullable().default(null),
    /** The customer's PO or job reference — one field (Matt, 9:08). */
    poNumber: z.string().nullable(),
    urgent: z.boolean(),
    /**
     * M4.8b — some builders require the SRA before work may start.
     *
     * ⚠️ "Required" gates the automatic prompt on arrival and the completion
     * blocker. It does NOT gate access. Matt, 1:07:26: *"it needs to be an option
     * that we won't say, oh, this site needs this or that site needs this. It
     * just needs to be an option that the driver can always fill one out if
     * necessary… the driver will know which ones he needs to do it for or not."*
     */
    riskAssessmentRequired: z.boolean(),
    riskAssessmentDoneAt: IsoDateTimeSchema.nullable(),
    photoCount: z.number().int().nonnegative(),
    /** True while any action for this stop is still sitting in the outbox. */
    hasQueuedActions: z.boolean(),
    /** Which run this stop is on — a driver commonly has two in a day. */
    runId: ObjectIdSchema,
  })
  .meta({ id: 'RunStop' });

/**
 * One run on the driver's phone.
 *
 * A driver does two of these on a busy day: *"South Coast… he went and did that
 * run and then tipped off"*, then Sydney in the afternoon (Matt, 40:03). Each
 * ends at the weighbridge, and **each docket belongs to its own run** (43:50) —
 * which is why `tipOffRecordedAt` lives here and not on the day.
 */
export const DriverRunSchema = z
  .object({
    runId: ObjectIdSchema,
    runName: NonEmptyStringSchema,
    /** 1 is the morning trip. Drives the "Run 1 of 2" heading. */
    sequenceForDay: z.number().int().positive(),
    suburbs: z.array(NonEmptyStringSchema),
    stops: z.array(RunStopSchema),
    /** M4.4 — set once THIS run's load has been tipped off and reconciled. */
    tipOffRecordedAt: IsoDateTimeSchema.nullable(),
    /** The weighbridge figure for this run, once recorded. */
    tipOffKg: z.number().nonnegative().nullable(),
  })
  .meta({ id: 'DriverRun' });

/**
 * The driver's day.
 *
 * `runs` is the real structure; `stops` is the flattened view kept because most
 * screens want "the next job" without caring which run it came from. Every stop
 * carries its `runId`, so nothing has to infer the grouping.
 */
export const RunSheetDaySchema = z
  .object({
    date: IsoDateSchema,
    driverId: ObjectIdSchema,
    driverName: NonEmptyStringSchema,
    /**
     * The vehicle this driver is on for the day: the one they chose, or — for
     * app builds without the vehicle picker — the old office pairing.
     */
    vehicleId: ObjectIdSchema.nullable().default(null),
    vehicleRego: z.string().nullable(),
    vehicleLabel: z.string().nullable(),
    /**
     * True once the driver has chosen a vehicle for this day
     * (`POST /driver/vehicle`). False means the picker comes before the
     * pre-start, even when an old pairing filled `vehicleRego`.
     */
    vehicleChosen: z.boolean().default(false),
    runs: z.array(DriverRunSchema),
    stops: z.array(RunStopSchema),
    /**
     * M4.8a — the pre-start blocks the whole day, not one run. It is a check on
     * the VEHICLE above, so a driver who changes vehicle mid-day sees null here
     * until they check the new one.
     */
    preStartCompletedAt: IsoDateTimeSchema.nullable(),
  })
  .meta({ id: 'RunSheetDay' });

/* ── Today's vehicle (Matt, 21 Oct) ───────────────────────────────────────── */

/**
 * Matt: *"Rather than assign vehicles, drivers should select the vehicle they
 * are driving that day and complete pre-start from there."*
 *
 * One driver per vehicle per day. A vehicle somebody else chose comes back with
 * `takenBy` set, and choosing it is refused.
 */
export const DriverVehicleOptionSchema = z
  .object({
    id: ObjectIdSchema,
    rego: NonEmptyStringSchema,
    label: NonEmptyStringSchema,
    type: VehicleTypeSchema,
    /** The other driver who chose it today, or null when it is free. */
    takenBy: z.string().nullable(),
    /** True for the vehicle this driver already chose today. */
    mine: z.boolean(),
  })
  .meta({ id: 'DriverVehicleOption' });

export const DriverVehicleOptionsSchema = z
  .object({
    date: IsoDateSchema,
    /** In-service vehicles only, by rego. */
    vehicles: z.array(DriverVehicleOptionSchema),
  })
  .meta({ id: 'DriverVehicleOptions' });

/** Not queued: the driver needs the answer ("Taken by …") before the pre-start. */
export const ChooseVehicleSchema = z
  .object({ vehicleId: ObjectIdSchema })
  .meta({ id: 'ChooseVehicle' });

export const DriverVehicleChoiceSchema = z
  .object({
    date: IsoDateSchema,
    vehicleId: ObjectIdSchema,
    rego: NonEmptyStringSchema,
    label: NonEmptyStringSchema,
  })
  .meta({ id: 'DriverVehicleChoice' });

/* ── Contamination, what it was and how much (M4.7) ──────────────────────── */

/**
 * M4.7 — what the contamination was, so it becomes reportable.
 *
 * Defined here rather than with the report below because the job detail needs
 * it too: the job says what was reported on it.
 */
export const CONTAMINATION_TYPES = [
  'timber',
  'insulation',
  'metal',
  'general-waste',
  'wet-board',
  'other',
] as const;
/**
 * A contamination type's KEY — any the editable list has held (Matt, 21 Oct).
 * The built-in types above are where the list starts.
 */
export const ContaminationTypeSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .meta({ id: 'ContaminationType' });
export type ContaminationType = z.infer<typeof ContaminationTypeSchema>;

export const CONTAMINATION_TYPE_LABELS: Record<(typeof CONTAMINATION_TYPES)[number], string> = {
  timber: 'Timber offcuts',
  insulation: 'Insulation',
  metal: 'Metal — track, screws, offcuts',
  'general-waste': 'General site rubbish',
  'wet-board': 'Wet or mouldy board',
  other: 'Something else',
};

export const CONTAMINATION_EXTENTS = ['light', 'moderate', 'heavy'] as const;
export const ContaminationExtentSchema = z
  .enum(CONTAMINATION_EXTENTS)
  .meta({ id: 'ContaminationExtent' });
export type ContaminationExtent = z.infer<typeof ContaminationExtentSchema>;

export const CONTAMINATION_EXTENT_LABELS: Record<ContaminationExtent, string> = {
  light: 'Light — a few pieces',
  moderate: 'Moderate — through part of the load',
  heavy: 'Heavy — through most of the load',
};

/**
 * The contamination report already made on a job.
 *
 * ── Why the job carries it ────────────────────────────────────────────────
 * A job takes ONE contamination report. The phone had no way to know one had
 * been made, so the button stayed on the job and a driver could — and did —
 * report the same load eleven times. This is what lets the job screen say
 * "reported" instead of offering the form again.
 *
 * `type` and `extent` are null only for a report made before they were stored
 * with it: those survive as a charge whose note may not parse, and inventing a
 * type for them would put words in the driver's mouth.
 */
export const DriverContaminationSchema = z
  .object({
    reportedAt: IsoDateTimeSchema,
    type: ContaminationTypeSchema.nullable(),
    extent: ContaminationExtentSchema.nullable(),
  })
  .meta({ id: 'DriverContamination' });
export type DriverContamination = z.infer<typeof DriverContaminationSchema>;

/* ── Job detail (M4.1) ────────────────────────────────────────────────────── */

export const DriverJobSchema = RunStopSchema.extend({
  /** M2.9 / M5.3 — what the customer told us about getting a truck in. */
  accessNotes: z.string(),
  gateHours: z.string().nullable(),
  inductionRequired: z.boolean(),
  craneAvailable: z.boolean(),
  siteContactName: z.string().nullable(),
  siteContactMobile: z.string().nullable(),
  /** The booking note from the customer, plus anything the office added. */
  notes: z.string(),
  readyDate: IsoDateSchema,
  arrivedAt: IsoDateTimeSchema.nullable(),
  completedAt: IsoDateTimeSchema.nullable(),
  photos: z.array(DriverPhotoSchema),
  requiredPhotos: z.array(RequiredPhotoSchema),
  /** M4.3 — what has been captured so far. */
  capturedAreaM2: z.number().nonnegative().nullable(),
  craneScaleKg: z.number().nonnegative().nullable(),
  /**
   * The per-bag readings behind `craneScaleKg`, so re-opening the screen shows
   * the driver what they typed rather than only the total.
   *
   * Empty on a hand load, and empty on any job weighed before per-bag capture
   * shipped — in that case `craneScaleKg` is still the real measured total and
   * the screen falls back to showing it as a single figure.
   */
  bagWeights: z.array(z.number().nonnegative()),
  /** Set the moment the weights screen is saved, even on a hand load. */
  weightsRecordedAt: IsoDateTimeSchema.nullable(),
  /**
   * M4.8b — the assessment this driver filled in, and the PDF it produced.
   *
   * Present whether or not the site required one: since 1:07:26 the form is an
   * option on every job, so its outcome is a normal part of a stop rather than
   * something that only exists on flagged sites.
   */
  riskAssessment: z
    .object({
      completedAt: IsoDateTimeSchema,
      safeToProceed: z.boolean(),
      uploadState: SraUploadStateSchema,
      document: SraDocumentSchema.nullable(),
    })
    .nullable(),
  /** M8.6 · W102 — the office ↔ driver thread for this job. */
  messages: z.array(
    z.object({
      id: NonEmptyStringSchema,
      body: NonEmptyStringSchema,
      author: NonEmptyStringSchema,
      at: IsoDateTimeSchema,
      fromDriver: z.boolean(),
    }),
  ),
  /**
   * M4.7 — the contamination report on this job, or null when there is none.
   * See `DriverContaminationSchema`.
   *
   * Defaulted so a phone updated before the API still parses the job it gets
   * back: an older API simply has no report to describe.
   */
  contamination: DriverContaminationSchema.nullable().default(null),
}).meta({ id: 'DriverJob' });

/* ── Status updates (M4.2 · F45, F11, W26, W29, W36) ──────────────────────── */

/**
 * The status transitions the driver app can make.
 *
 * `arrived` has no TransVirtual equivalent but Matt's workflow depends on it: it
 * triggers the Site Risk Assessment (M4.8) and starts the on-site clock that the
 * Extra Load Time charge is computed from.
 *
 * `admin-complete` is deliberately absent — that is an office action. So is
 * `acknowledged`, which is absent for a different reason: it existed only to back
 * an "Accept job" button on a job the driver had already been dispatched, so the
 * first thing they do on a stop is now `in-transit`.
 */
export const DRIVER_TRANSITIONS = ['in-transit', 'arrived', 'completed'] as const;
export const DriverTransitionSchema = z.enum(DRIVER_TRANSITIONS).meta({ id: 'DriverTransition' });
export type DriverTransition = z.infer<typeof DriverTransitionSchema>;

export const DRIVER_TRANSITION_LABELS: Record<DriverTransition, string> = {
  'in-transit': 'Start driving',
  arrived: 'Arrived on site',
  completed: 'Complete job',
};

/**
 * A position fix, and how much to trust it.
 *
 * `accuracy` is carried because a 2,000-metre fix from a cell tower is not
 * evidence of anything, and a futile charge defended with one would not survive
 * a challenge. Null when the driver denied location or no fix was available —
 * which must not block the action: a driver in a basement car park still has to
 * be able to mark a job complete.
 */
export const GeoFixSchema = z
  .object({
    latitude: z.number(),
    longitude: z.number(),
    accuracyMetres: z.number().nonnegative().nullable(),
  })
  .meta({ id: 'GeoFix' });

/**
 * Every driver mutation carries these two.
 *
 * `occurredAt` is when the DRIVER did it, not when the server heard about it.
 * Without that, a run synced at the end of the day collapses into one timestamp
 * and the on-site durations — and the charge derived from them — are fiction.
 */
export const DriverActionEnvelopeSchema = z
  .object({
    occurredAt: IsoDateTimeSchema,
    position: GeoFixSchema.nullable(),
  })
  .meta({ id: 'DriverActionEnvelope' });

export const StatusUpdateSchema = DriverActionEnvelopeSchema.extend({
  transition: DriverTransitionSchema,
}).meta({ id: 'StatusUpdate' });

/**
 * "Unarrive" — the driver marked Arrived and then could not do the job.
 *
 * Matt, 21 Oct: *"we're not going to charge a futile. We just need to unarrive…
 * just to stop that timer."* The arrival is cleared, nothing is charged, and the
 * job leaves the run and goes back to the allocator. Just the envelope: when,
 * and where the phone was.
 */
export const UnarriveSchema = DriverActionEnvelopeSchema.meta({ id: 'Unarrive' });

/* ── Weights (M4.3 · F34, W30, W44) ──────────────────────────────────────── */

/**
 * M4.3 — m² and kg are two different quantities, not two units.
 *
 *  • The square metres are the board installed in the house. They are what gets
 *    **priced**, and they are known from the builder's order before the truck
 *    leaves — so they are set on the job in the office, not here.
 *  • `craneScaleKg` is the waste actually **recovered**, weighed on the day.
 *
 * ⚠️ There is deliberately no `areaM2` field. Matt, 55:32: *"they won't enter the
 * square meter information — that will be entered in the admin side before the
 * job, because we bill based on square meters but we issue certificates based on
 * weight."* A driver looking at a pile cannot tell its area, so asking trained
 * them to type whatever got them past the field, and that figure was priced.
 *
 * `craneScaleKg` is null on a hand-load job — not zero. There is no bag to lift,
 * so no measurement exists, and a zero would enter the tip-off reconciliation as
 * "we collected nothing" and skew every imputed weight on the run.
 */
export const WeightCaptureSchema = DriverActionEnvelopeSchema.extend({
  bagCount: z.number().int().min(0).max(200),
  loadType: LoadTypeSchema,
  /**
   * One crane reading per bag, in the order they were lifted.
   *
   * Matt, 06:34: *"bag one, my way 320, bag 2, my way 290, bag 3, you know what
   * I mean? The each bag[']s weight needs to be recorded."* A four-bag job
   * carrying a single 1240 kg total cannot answer "which bag was overloaded?",
   * and that is the question a builder asks when they dispute a docket.
   *
   * ⚠️ Optional, not defaulted to an empty array. A phone that queued this
   * pickup offline before per-bag capture shipped sends no `bagWeights` at all,
   * and `undefined` is the only way the server can tell that apart from a
   * genuinely empty list (a hand load). Defaulting here would make an old
   * queued payload look like a driver who weighed nothing, and the length check
   * in `captureWeights` would then reject a pickup that already happened.
   *
   * `craneScaleKg` stays the total, but the SERVER derives it from this array
   * rather than trusting a separately typed figure — see `captureWeights`.
   * Diversion certificates (M9.5 · F52) and the tip-off split (M4.4) read that
   * total, so neither is affected by this field existing.
   */
  bagWeights: z.array(z.number().positive().max(20000)).max(200).optional(),
  craneScaleKg: z.number().positive().max(20000).nullable(),
}).meta({ id: 'WeightCapture' });

/* ── Tip-off reconciliation (M4.4) ───────────────────────────────────────── */

/**
 * What the driver records at the facility at the end of a run.
 *
 * One figure and a docket photo. The deduct-and-average rule is applied
 * **server-side** — it is an accounting calculation that feeds diversion
 * certificates (M9.5 · F52) and EPA RRO14 records, and it must produce the same
 * answer for the PWA and the Flutter app.
 *
 * ── Scoped to a RUN, not to a date ────────────────────────────────────────
 * Matt, 43:50: *"sometimes the driver will do two runs. He'll go to the tip in
 * between… we add the weighbridge ticket **against that run**. So we know that
 * run tipped off at 2.7 ton."*
 *
 * A driver with a morning South Coast trip and an afternoon Sydney one produces
 * two dockets on one date. Keyed by date, the second overwrites the first or the
 * two are summed — and either way the remainder can no longer be apportioned,
 * because the jobs it belongs to are no longer identifiable. The date stays as a
 * denormalised convenience for the day's reports; the run is the key.
 */
export const TipOffEntrySchema = DriverActionEnvelopeSchema.extend({
  runId: ObjectIdSchema,
  date: IsoDateSchema,
  totalKg: z
    .number()
    .positive('Enter the weighbridge figure')
    .max(50000, 'That is heavier than the truck — check the docket'),
  docketReference: z.string().trim().max(60),
  /** Mandatory in practice: the monthly tipping bill is audited against these. */
  docketPhotoId: z.string().nullable(),
}).meta({ id: 'TipOffEntry' });

/**
 * The reconciliation, as the driver sees it before confirming.
 *
 * ── The remainder is split by job SIZE, not per head ──────────────────────
 * Matt, 56:11: *"we want to split the remaining weight left over over those two
 * jobs **based on how big they are**. So let's say one's 1000 square meters and
 * one's 500 square meters. We want to give 2/3 of the weight left over to that
 * 1000 square meter job and 1/3 of that weight left over to the 500 square meter
 * job."*
 *
 * So each hand-load job takes `remainder × (its m² ÷ total hand-load m²)`, and
 * there is no single "kg each" figure — the per-job shares differ. An equal
 * split would put the same tonnage on a garage and a two-storey house, and that
 * tonnage is printed on a diversion certificate.
 *
 * Shown to the driver rather than computed silently, because a wildly wrong
 * imputed figure usually means a mistyped crane weight — and the driver is
 * standing at the weighbridge and can still fix it.
 */
export const TipOffReconciliationSchema = z
  .object({
    /** The run this docket closes — see `TipOffEntrySchema`. */
    runId: ObjectIdSchema,
    runName: NonEmptyStringSchema,
    date: IsoDateSchema,
    totalKg: z.number().nonnegative(),
    /** Sum of the crane-scale weights actually measured on bagged jobs. */
    measuredKg: z.number().nonnegative(),
    remainderKg: z.number(),
    handLoadJobCount: z.number().int().nonnegative(),
    /** The denominator of the proportional split — total m² across hand loads. */
    handLoadAreaM2: z.number().nonnegative(),
    /**
     * True when the remainder is negative or implausible — measured weights
     * exceeding the weighbridge total means something was typed wrong, and
     * committing it would corrupt a certificate.
     */
    looksWrong: z.boolean(),
    warning: z.string().nullable(),
    lines: z.array(
      z.object({
        jobId: ObjectIdSchema,
        jobNumber: z.number().int().positive(),
        siteName: NonEmptyStringSchema,
        loadType: LoadTypeSchema,
        /** The job's size — the weight it is priced on and split against. */
        areaM2: z.number().nonnegative(),
        measuredKg: z.number().nonnegative().nullable(),
        /** This job's share of the remainder, proportional to `areaM2`. */
        imputedKg: z.number().nonnegative().nullable(),
        /** `imputedKg ÷ remainderKg`, for the "2/3 of the leftover" readout. */
        shareOfRemainder: z.number().nonnegative().nullable(),
        /**
         * The truck carried only this job (16 Nov): the whole docket is its
         * weight, measured at the weighbridge — not a share. Optional for the
         * Flutter app, which does not read it.
         */
        wholeLoad: z.boolean().optional(),
        /**
         * Charged per kg and given no share — it has no m² to split by — so it
         * stays on the kg it was booked at (27 Nov). Optional for older clients.
         */
        keepsBookedKg: z.boolean().optional(),
      }),
    ),
    /**
     * Stops on the run not yet collected — still to visit, on the way or on
     * site. They take NO share: a tip-off only splits across what is actually
     * in the truck, and a job that has not been collected (or turned out
     * futile) never carries docket weight. Listed so the driver sees which
     * stops this docket leaves out.
     *
     * Optional so an older client — the Flutter app — that does not send or
     * read it keeps validating.
     */
    openStops: z
      .array(
        z.object({
          jobId: ObjectIdSchema,
          jobNumber: z.number().int().positive(),
          siteName: NonEmptyStringSchema,
        }),
      )
      .optional(),
  })
  .meta({ id: 'TipOffReconciliation' });

/* ── Exceptions (M4.6, M4.7) ─────────────────────────────────────────────── */

/**
 * M4.6 — mark futile. This is the money loop.
 *
 * The customer certified at booking that the job was ready and accessible
 * (M5.2). Photo + GPS + timestamp at the point of failure turns a disputed phone
 * call into an invoice line that survives challenge — which is why at least one
 * photo is required and the reason is structured, never free text.
 */
export const FutileReportSchema = DriverActionEnvelopeSchema.extend({
  reason: ExceptionReasonSchema,
  note: z.string().trim().max(500),
  photoIds: z.array(z.string()).min(1, 'Take at least one photo — the charge depends on it'),
}).meta({ id: 'FutileReport' });

/**
 * M4.7 — raises a $90 charge into the approval queue (M2.7).
 *
 * Photo evidence is mandatory for the same reason as futile: the office approves
 * it by looking at the picture, and a charge with no picture is one the customer
 * successfully disputes.
 */
export const ContaminationReportSchema = DriverActionEnvelopeSchema.extend({
  type: ContaminationTypeSchema,
  extent: ContaminationExtentSchema,
  note: z.string().trim().max(500),
  photoIds: z.array(z.string()).min(1, 'Photograph the contamination — the charge depends on it'),
}).meta({ id: 'ContaminationReport' });

/**
 * What actually happened to the money when a contamination was reported.
 *
 * ── Why this replaced a 204 ───────────────────────────────────────────────
 * A job carries at most one contamination charge: the second report on the same
 * job is recorded as an event but raises nothing, which is deliberate — it stops
 * a double-tap billing a builder twice. The endpoint said 204 either way, so the
 * phone told the driver "a charge goes to the office for approval" on a report
 * that had raised no charge at all. The driver then believes the load is covered
 * and nobody finds out until the invoice does not match the site.
 *
 * `chargeRaised: false` is not a failure — the report is still on the record.
 * It only means the screen must say what really happened.
 */
export const ContaminationOutcomeSchema = z
  .object({
    chargeRaised: z.boolean(),
  })
  .meta({ id: 'ContaminationOutcome' });

/* ── Pre-start and site risk (M4.8 · F56, F14, W37, W41) ─────────────────── */

/**
 * M4.8a — the pre-start checklist, ported from their TransVirtual mobile form.
 *
 * Chain of Responsibility under the Heavy Vehicle National Law makes this an
 * **operator** obligation, not just a driver one — so it is a record kept against
 * the run, not a box the driver ticks for their own benefit. A failed item is
 * therefore not a blocker to be dismissed; it is a defect report (M4.9).
 */
export const PRE_START_ITEMS = [
  { key: 'tyres', label: 'Tyres and wheel nuts', detail: 'Tread, pressure, no visible damage' },
  {
    key: 'lights',
    label: 'Lights and indicators',
    detail: 'Head, tail, brake, indicators, beacon',
  },
  { key: 'brakes', label: 'Brakes', detail: 'Service and park brake feel normal' },
  {
    key: 'fluids',
    label: 'Oil, coolant and fuel',
    detail: 'Levels checked, no leaks under the truck',
  },
  {
    key: 'crane',
    label: 'Crane and lifting gear',
    detail: 'Hooks, straps, scale, no damage or fraying',
  },
  {
    key: 'load-restraint',
    label: 'Load restraint equipment',
    detail: 'Straps, gates, nothing missing',
  },
  {
    key: 'mirrors',
    label: 'Mirrors and windscreen',
    detail: 'Clean, adjusted, no cracks in the line of sight',
  },
  { key: 'ppe', label: 'PPE on board', detail: 'Hi-vis, boots, gloves, hard hat, glasses' },
  {
    key: 'first-aid',
    label: 'First aid and extinguisher',
    detail: 'Present, in date, seals intact',
  },
  {
    key: 'documents',
    label: 'Licence and vehicle documents',
    detail: 'On the driver or in the cab',
  },
] as const;

export const PreStartItemStateSchema = z.enum(['pass', 'fail', 'not-applicable']);
export type PreStartItemState = z.infer<typeof PreStartItemStateSchema>;

export const PreStartSubmissionSchema = DriverActionEnvelopeSchema.extend({
  date: IsoDateSchema,
  vehicleRego: z.string().trim().max(12),
  odometerKm: z
    .number()
    .int('Whole kilometres')
    .positive('Enter the odometer reading')
    .max(2000000),
  items: z.array(
    z
      .object({
        key: NonEmptyStringSchema,
        state: PreStartItemStateSchema,
        /** Required when the state is `fail` — it becomes the defect report. */
        note: z.string().trim().max(300),
      })
      /*
       * ⚠️ The rule above was documented and not enforced, so a driver could
       * fail an item and send nothing with it. That does not stay a blank
       * field: a failed item BECOMES a vehicle defect, and the office was
       * getting rows reading `summary: "Brakes", detail: ""` — a brake fault
       * with no description, sitting beside real ones like "Pedal travel longer
       * than usual. Still stopping, but not right."
       *
       * A defect nobody can act on is worse than no defect, because it occupies
       * the queue and tells the mechanic nothing.
       */
      .refine((item) => item.state !== 'fail' || item.note.trim().length > 0, {
        path: ['note'],
        error: 'Say what is wrong — this becomes the defect the workshop reads',
      }),
  ),
  /**
   * The driver's own declaration. A checklist with no attestation is a form; with
   * one it is a record, and Chain of Responsibility needs the record.
   */
  declaration: z.literal(true, {
    error: 'Confirm the checks were actually carried out',
  }),
}).meta({ id: 'PreStartSubmission' });

/**
 * M4.8b — the Site Risk Assessment, a **five-step workflow, not a checklist**.
 *
 * Matt described the sequence precisely: driver taps ARRIVED → the form pops up
 * automatically → they complete it on the spot → a PDF is generated (page 1 the
 * assessment, page 2 the versioned standard SWMS) → the driver scans the QR code
 * on the site fence → the PDF is uploaded to the builder's own portal.
 *
 * ⚠️ Required by some clients before the driver may start, and it has to work at
 * a fence with no signal — which is why the submission below is a plain
 * replayable payload and the PDF/QR/handoff steps are recorded as *states* on it
 * rather than being prerequisites for saving.
 */
export const SITE_HAZARDS = [
  { key: 'overhead-powerlines', label: 'Overhead powerlines' },
  { key: 'uneven-ground', label: 'Uneven or soft ground' },
  { key: 'excavation', label: 'Open excavation or trench' },
  { key: 'other-trades', label: 'Other trades working nearby' },
  { key: 'public-access', label: 'Public or pedestrian access' },
  { key: 'traffic', label: 'Traffic on the approach' },
  { key: 'restricted-access', label: 'Restricted or narrow access' },
  { key: 'weather', label: 'Weather — wind, heat, rain' },
  { key: 'manual-handling', label: 'Manual handling required' },
  { key: 'no-hazards', label: 'No significant hazards identified' },
] as const;

export const RISK_CONTROLS = [
  { key: 'exclusion-zone', label: 'Exclusion zone set up' },
  { key: 'spotter', label: 'Spotter used' },
  { key: 'ppe', label: 'PPE worn' },
  { key: 'repositioned', label: 'Truck repositioned' },
  { key: 'crane-limits', label: 'Crane operated within limits' },
  { key: 'site-supervisor', label: 'Spoke to the site supervisor' },
  { key: 'stopped-work', label: 'Work stopped — unsafe to proceed' },
] as const;

export const SiteRiskAssessmentSchema = DriverActionEnvelopeSchema.extend({
  jobId: ObjectIdSchema,
  hazardKeys: z.array(z.string()).min(1, 'Select the hazards, or "no significant hazards"'),
  controlKeys: z.array(z.string()).min(1, 'Select at least one control'),
  note: z.string().trim().max(500),
  /** True when the driver judged it unsafe — the office is alerted immediately. */
  safeToProceed: z.boolean(),
  /** The version of the standard SWMS merged in as page 2. Updated yearly. */
  swmsVersion: NonEmptyStringSchema,
  /** Step 4 — scanned off the site fence. Null when the site has no QR code. */
  builderPortalCode: z.string().nullable(),
}).meta({ id: 'SiteRiskAssessment' });

/** Where an assessment has got to in the five-step sequence. */
/*
 * ⚠️ `SRA_STEP_STATES` now lives in `jobs.ts` and is re-exported here.
 *
 * Not a tidy-up: the office's job compliance record needs the same enum, and
 * this module already imports `jobs.ts`. Declaring it here and importing it
 * there would have been a cycle — which with Zod means a schema evaluated
 * before its dependency exists, i.e. a crash at module load rather than a type
 * error. The definition sits in the module with no inbound edge.
 */
export { SRA_STEP_STATES, SraUploadStateSchema, type SraUploadState } from './jobs.js';

/* ── Vehicle defects (M4.9 · F43, W33) ───────────────────────────────────── */

export const DEFECT_SEVERITIES = ['monitor', 'needs-attention', 'unroadworthy'] as const;
export const DefectSeveritySchema = z.enum(DEFECT_SEVERITIES).meta({ id: 'DefectSeverity' });
export type DefectSeverity = z.infer<typeof DefectSeveritySchema>;

export const DEFECT_SEVERITY_LABELS: Record<DefectSeverity, string> = {
  monitor: 'Keep an eye on it',
  'needs-attention': 'Needs booking in',
  unroadworthy: 'Unsafe to drive',
};

export const DefectReportSchema = DriverActionEnvelopeSchema.extend({
  vehicleRego: NonEmptyStringSchema,
  severity: DefectSeveritySchema,
  summary: z.string().trim().min(1, 'Say what is wrong').max(120),
  detail: z.string().trim().max(500),
  /**
   * STORAGE KEYS handed back by `presignDefectPhoto`, once their bytes are up.
   *
   * ⚠️ Not record ids, despite the name. A defect photo is uploaded before the
   * defect exists, so it has nothing to be a reference to — see the note on the
   * defect model.
   */
  photoIds: z.array(z.string()),
}).meta({ id: 'DefectReport' });

/* ── Notes on completion (M4.10 — plain note, F41 is OUT) ────────────────── */

export const CompletionSchema = DriverActionEnvelopeSchema.extend({
  note: z.string().trim().max(1000),
}).meta({ id: 'Completion' });

/**
 * What a completed job raised in exception charges — shown as confirmation.
 *
 * ── No amount, deliberately ───────────────────────────────────────────────
 * Matt, 7:52: *"we don't really want drivers seeing those financial
 * information."*
 *
 * The figure is REMOVED FROM THE PAYLOAD, not hidden in the UI. A role check on
 * the screen still ships the number to the device, where it sits in the offline
 * cache and in any crash report — and a driver's phone is the least controlled
 * surface in the product. What a driver needs is to know a charge was raised, so
 * that is what this carries.
 *
 * The office keeps the money: `ChargeApprovalItem` (M2.7) and the invoice both
 * hold the amount, and both are behind `pricing:view`.
 */
export const DriverChargeNoticeSchema = z
  .object({
    code: NonEmptyStringSchema,
    label: NonEmptyStringSchema,
  })
  .meta({ id: 'DriverChargeNotice' });

/* ── Transport shapes (M4.5, M4.4, M8.6) ─────────────────────────────────── */

/*
 * The three requests below and the upload ticket used to live in
 * `apps/api/src/domains/driver/driver.schemas.ts`, which the Flutter app cannot
 * see. They are part of the published contract for the same reason everything
 * else in this file is (§6A.4): a shape the native app has to guess at is a
 * shape the two implementations will disagree about. The API now re-exports
 * these rather than declaring its own.
 */

/**
 * Asking for somewhere to put a photo (M4.5).
 *
 * ⚠️ `contentLength` is declared UP FRONT, not discovered from the body,
 * because the bytes never reach this API — they go straight to object storage.
 * The declared size is signed into the upload URL, so a phone that asks for a
 * 4 MB slot cannot then push 2 GB into the bucket.
 */
export const PresignPhotoSchema = z
  .object({
    caption: z.string().trim().max(120),
    /** Matches a `RequiredPhoto.key`, or null for a free-form extra. */
    slot: z.string().trim().max(40).nullable(),
    contentType: z.string().trim().min(1),
    contentLength: z.number().int().positive(),
    takenAt: IsoDateTimeSchema,
    position: GeoFixSchema.nullable(),
  })
  .meta({ id: 'PresignPhoto' });

/**
 * Where the phone PUTs the bytes, and what that PUT must carry.
 *
 * `headers` is not advisory — the values are signed into `uploadUrl`, so a PUT
 * that omits or alters one fails the signature check at the bucket rather than
 * at this API, where nothing can explain it.
 */
export const PresignedUploadSchema = z
  .object({
    /** The permanent object key. Stored on the photo record. */
    key: NonEmptyStringSchema,
    uploadUrl: NonEmptyStringSchema,
    headers: z.record(z.string(), z.string()),
    expiresAt: IsoDateTimeSchema,
  })
  .meta({ id: 'PresignedUpload' });

/**
 * The 201 from registering a photo.
 *
 * The RECORD exists at this point; the bytes do not. `DriverPhoto.uploaded`
 * stays false until the PUT lands, which is what the cloud-arrow badge on the
 * photos screen is reading.
 */
export const PhotoUploadTicketSchema = z
  .object({
    photoId: NonEmptyStringSchema,
    upload: PresignedUploadSchema,
  })
  .meta({ id: 'PhotoUploadTicket' });

/**
 * M4.4 — asking for somewhere to put the weighbridge docket photo.
 *
 * Leaner than `PresignPhoto`: a docket has no slot to match, no caption worth
 * typing at a weighbridge, and its position and time are already carried by the
 * tip-off envelope that follows it. Only the two facts the presigned URL has to
 * be signed with are asked for.
 */
export const PresignDocketPhotoSchema = z
  .object({
    contentType: z.string().trim().min(1),
    contentLength: z.number().int().positive(),
  })
  .meta({ id: 'PresignDocketPhoto' });

/**
 * M4.9 — asking for somewhere to put a defect photo.
 *
 * Carries no owner: a defect is about the truck the driver is signed into, and
 * the server takes the rego from that pairing rather than the request. The key
 * that comes back is what `DefectReport.photoIds` carries.
 */
export const PresignDefectPhotoSchema = z
  .object({
    contentType: z.string().trim().min(1),
    contentLength: z.number().int().positive(),
  })
  .meta({ id: 'PresignDefectPhoto' });

/** M4.4 — the preview the driver sees before committing a docket. */
export const PreviewTipOffSchema = z
  .object({
    totalKg: z
      .number()
      .positive('Enter the weighbridge figure')
      .max(50000, 'That is heavier than the truck — check the docket'),
  })
  .meta({ id: 'PreviewTipOff' });

/** M8.6 · W102 — a message into the job's driver thread. */
export const DriverMessageSchema = z
  .object({ body: z.string().trim().min(1, 'Write something before sending').max(2000) })
  .meta({ id: 'DriverMessage' });

/* ── Live location (25 Nov) ───────────────────────────────────────────────── */

/** How often the app sends its position while a run is started. */
export const LOCATION_PING_INTERVAL_SECONDS = 30;

/**
 * A stop the driver has begun — on the way, on site, or done. A run with one of
 * these has STARTED.
 *
 * Not `admin-complete`: that is the OFFICE finishing a stop, and it says nothing
 * about whether the driver is out working — sharing must start from something
 * the driver did.
 */
const STARTED_STOP_STATUSES: ReadonlySet<string> = new Set([
  'in-transit',
  'arrived',
  'completed',
  'futile',
]);

/** A stop still to be done. While a started run has one, the run is under way. */
const UNDONE_STOP_STATUSES: ReadonlySet<string> = new Set([
  'booked',
  'assigned',
  'in-transit',
  'arrived',
]);

/**
 * Whether a run's stops say the driver is working it right now — the ONLY time
 * the phone shares its position.
 *
 * Started: at least one stop on the way, on site or done. Not finished: at least
 * one stop still to do. So sharing begins at the first "Start driving" and ends
 * when the last stop is done; a driver with no started run is off duty as far
 * as location goes, and the server refuses a position from them.
 *
 * One function for the server and both apps, so they cannot disagree about it.
 */
export function runSharesLocation(stopStatuses: readonly string[]): boolean {
  return (
    stopStatuses.some((status) => STARTED_STOP_STATUSES.has(status)) &&
    stopStatuses.some((status) => UNDONE_STOP_STATUSES.has(status))
  );
}

/**
 * The phone's position, every 30 seconds while a run is started.
 *
 * The same `occurredAt` + `position` pair every other driver write carries, so
 * the app reuses its GeoFix. Position is REQUIRED here — a ping without one has
 * nothing to say. Not queued offline: a position from ten minutes ago is not a
 * live position, and the next ping replaces it anyway.
 */
export const LocationPingSchema = z
  .object({
    occurredAt: IsoDateTimeSchema,
    position: z.object({
      latitude: z
        .number()
        .min(-90, 'Latitude must be between -90 and 90')
        .max(90, 'Latitude must be between -90 and 90'),
      longitude: z
        .number()
        .min(-180, 'Longitude must be between -180 and 180')
        .max(180, 'Longitude must be between -180 and 180'),
      accuracyMetres: z.number().nonnegative().nullable(),
    }),
  })
  .meta({ id: 'LocationPing' });

export type DriverRun = z.infer<typeof DriverRunSchema>;
export type RequiredPhoto = z.infer<typeof RequiredPhotoSchema>;
export type DriverPhoto = z.infer<typeof DriverPhotoSchema>;
export type RunStop = z.infer<typeof RunStopSchema>;
export type RunSheetDay = z.infer<typeof RunSheetDaySchema>;
export type DriverVehicleOption = z.infer<typeof DriverVehicleOptionSchema>;
export type DriverVehicleOptions = z.infer<typeof DriverVehicleOptionsSchema>;
export type ChooseVehicle = z.infer<typeof ChooseVehicleSchema>;
export type DriverVehicleChoice = z.infer<typeof DriverVehicleChoiceSchema>;
export type DriverJob = z.infer<typeof DriverJobSchema>;
export type GeoFix = z.infer<typeof GeoFixSchema>;
export type LocationPing = z.infer<typeof LocationPingSchema>;
export type DriverActionEnvelope = z.infer<typeof DriverActionEnvelopeSchema>;
export type StatusUpdate = z.infer<typeof StatusUpdateSchema>;
export type Unarrive = z.infer<typeof UnarriveSchema>;
export type WeightCapture = z.infer<typeof WeightCaptureSchema>;
export type TipOffEntry = z.infer<typeof TipOffEntrySchema>;
export type TipOffReconciliation = z.infer<typeof TipOffReconciliationSchema>;
export type FutileReport = z.infer<typeof FutileReportSchema>;
export type ContaminationReport = z.infer<typeof ContaminationReportSchema>;
export type ContaminationOutcome = z.infer<typeof ContaminationOutcomeSchema>;
export type PreStartSubmission = z.infer<typeof PreStartSubmissionSchema>;
export type SiteRiskAssessment = z.infer<typeof SiteRiskAssessmentSchema>;
export type DefectReport = z.infer<typeof DefectReportSchema>;
export type Completion = z.infer<typeof CompletionSchema>;
export type DriverChargeNotice = z.infer<typeof DriverChargeNoticeSchema>;
export type PresignPhoto = z.infer<typeof PresignPhotoSchema>;
export type PresignedUpload = z.infer<typeof PresignedUploadSchema>;
export type PhotoUploadTicket = z.infer<typeof PhotoUploadTicketSchema>;
export type PresignDocketPhoto = z.infer<typeof PresignDocketPhotoSchema>;
export type PresignDefectPhoto = z.infer<typeof PresignDefectPhotoSchema>;
export type PreviewTipOff = z.infer<typeof PreviewTipOffSchema>;
export type DriverMessage = z.infer<typeof DriverMessageSchema>;

/* ── Lists the office edits (Matt, 21 Oct) ────────────────────────────────── */

/**
 * The four option lists a driver picks from, editable in Settings.
 *
 * Matt: *"I need that to be editable, like the questions in there… The driver
 * doesn't need to change it. He just needs to answer the question."* And:
 * *"that can't collect list, and those contamination lists… I also need to be
 * able to edit them from the admin section."*
 *
 * ── Why an option never changes once made ─────────────────────────────────
 * Options are disabled, never deleted, and their wording is fixed: changing
 * the wording disables the old option and adds a new one. So every record that
 * names an option's key keeps the exact wording it was made with — an old
 * futile report still reads "Site not ready" after the list says something else.
 */
export const DRIVER_LIST_NAMES = [
  'siteHazards',
  'riskControls',
  'cantCollectReasons',
  'contaminationTypes',
] as const;
export const DriverListNameSchema = z.enum(DRIVER_LIST_NAMES).meta({ id: 'DriverListName' });
export type DriverListName = z.infer<typeof DriverListNameSchema>;

export const DRIVER_LIST_LABELS: Record<DriverListName, string> = {
  siteHazards: 'Site risk — hazards',
  riskControls: 'Site risk — controls',
  cantCollectReasons: 'Driver’s can’t-collect reasons',
  contaminationTypes: 'Contamination types',
};

export const DriverListOptionSchema = z
  .object({
    key: NonEmptyStringSchema,
    label: NonEmptyStringSchema,
    /** False: no longer offered, kept so older records still read correctly. */
    active: z.boolean(),
  })
  .meta({ id: 'DriverListOption' });

export const DriverListsSchema = z
  .object({
    siteHazards: z.array(DriverListOptionSchema),
    riskControls: z.array(DriverListOptionSchema),
    cantCollectReasons: z.array(DriverListOptionSchema),
    contaminationTypes: z.array(DriverListOptionSchema),
  })
  .meta({ id: 'DriverLists' });

/**
 * Saving one list. Existing options come back with their key; a new one has
 * `key: null` and the server names it.
 */
export const DriverListWriteSchema = z
  .object({
    options: z
      .array(
        z.object({
          key: z.string().trim().min(1).max(60).nullable(),
          label: z
            .string()
            .trim()
            .min(2, 'Write the option out — at least two characters')
            .max(80, 'Keep it under 80 characters'),
          active: z.boolean(),
        }),
      )
      .min(1, 'Keep at least one option')
      .max(60, 'At most 60 options'),
  })
  .meta({ id: 'DriverListWrite' });

/** The reasons the driver app offered before the list was editable, in its order. */
const DRIVER_CANT_COLLECT_REASONS: readonly (typeof EXCEPTION_REASONS)[number][] = [
  'site-not-ready',
  'access-blocked',
  'nobody-on-site',
  'site-closed',
  'crane-unavailable',
];

/** What each list held before it was editable — the starting point and the fallback. */
export const DRIVER_LIST_DEFAULTS: z.infer<typeof DriverListsSchema> = {
  siteHazards: SITE_HAZARDS.map((option) => ({ ...option, active: true })),
  riskControls: RISK_CONTROLS.map((option) => ({ ...option, active: true })),
  /*
   * The five the driver app offered, switched on, then the three only the
   * office used, switched off: still known, so a record carrying one keeps its
   * wording, and Matt can switch one on.
   */
  cantCollectReasons: [
    ...DRIVER_CANT_COLLECT_REASONS,
    ...EXCEPTION_REASONS.filter((key) => !DRIVER_CANT_COLLECT_REASONS.includes(key)),
  ].map((key) => ({
    key,
    label: EXCEPTION_REASON_LABELS[key],
    active: DRIVER_CANT_COLLECT_REASONS.includes(key),
  })),
  contaminationTypes: CONTAMINATION_TYPES.map((key) => ({
    key,
    label: CONTAMINATION_TYPE_LABELS[key],
    active: true,
  })),
};

/**
 * The wording an option had, active or not. Null for a key the list has never
 * held — the caller shows the key rather than nothing.
 */
export function optionLabel(
  options: readonly z.infer<typeof DriverListOptionSchema>[],
  key: string | null | undefined,
): string | null {
  if (!key) return null;
  return options.find((option) => option.key === key)?.label ?? null;
}

export type DriverListOption = z.infer<typeof DriverListOptionSchema>;
export type DriverLists = z.infer<typeof DriverListsSchema>;
export type DriverListWrite = z.infer<typeof DriverListWriteSchema>;
