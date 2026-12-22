import * as z from 'zod';
import {
  IsoDateSchema,
  IsoDateTimeSchema,
  MoneySchema,
  NonEmptyStringSchema,
  ObjectIdSchema,
} from './primitives.js';
import { FreightItemIdSchema } from './freight-items.js';
import { normaliseMobile } from './identity.js';
import { BrandIdSchema, ZoneSchema } from './party.js';

/**
 * Jobs (M2, M4, M6).
 *
 * ── The status set is deliberately small ───────────────────────────────────
 * These are the statuses actually used across all 5,079 production jobs, plus
 * the one we add. **We are not building a 20-state machine nobody uses.**
 *
 * `acknowledged` was dropped: the driver app raised it from an "Accept job" tap,
 * and a job that is already dispatched to a named driver gives them nothing to
 * accept or reject. One less tap before the truck moves.
 *
 *   booked → assigned → in-transit → arrived → completed
 *                                             → admin-complete
 *   exception branch: futile
 *
 * `arrived` does not exist in TransVirtual but the workflow depends on it: it
 * triggers the Site Risk Assessment and starts the job clock — "the time
 * between Arrived and Complete Job, that's the logged time for that job" —
 * which is almost certainly the basis of the Extra Load Time charge.
 *
 * `booked` covers the pre-allocation state the office sees as "unallocated";
 * `cancelled` is the M2.4 cancel-with-reason outcome.
 */
export const JOB_STATUSES = [
  'booked',
  'assigned',
  'in-transit',
  'arrived',
  'completed',
  'admin-complete',
  'futile',
  'cancelled',
] as const;
export const JobStatusSchema = z.enum(JOB_STATUSES).meta({ id: 'JobStatus' });
export type JobStatus = z.infer<typeof JobStatusSchema>;

/**
 * Where a job pin came from (I3).
 *
 * A latitude is a latitude — nothing about the number says whether it is the
 * house or the middle of the suburb, and the two can be kilometres apart. The
 * run optimiser must not order stops that are all suburb centres, and this is
 * the only field that can tell it.
 */
export const LOCATION_SOURCES = ['suburb', 'geocoded'] as const;
export const LocationSourceSchema = z.enum(LOCATION_SOURCES).meta({ id: 'LocationSource' });
export type LocationSource = z.infer<typeof LocationSourceSchema>;

/**
 * A job's invoice state on the jobs grid — the most urgent of ALL its
 * invoices: Awaiting PO, then Waiting for approval (27 Nov: every invoice
 * waits for the office), then Paid only when every one is paid.
 *
 * `waiting-approval` (30 Nov) is one of its invoices raised and sent to
 * nobody yet. It used to read "Invoiced", which told the office the customer
 * had it when they did not.
 */
export const JOB_INVOICE_STATUSES = [
  'not-invoiced',
  'awaiting-po',
  'waiting-approval',
  'invoiced',
  'paid',
] as const;
export const JobInvoiceStatusSchema = z
  .enum(JOB_INVOICE_STATUSES)
  .meta({ id: 'JobInvoiceStatus' });
export type JobInvoiceStatus = z.infer<typeof JobInvoiceStatusSchema>;

export const JOB_INVOICE_STATUS_LABELS: Record<JobInvoiceStatus, string> = {
  'not-invoiced': 'Not invoiced',
  'awaiting-po': 'Awaiting PO',
  'waiting-approval': 'Waiting for approval',
  invoiced: 'Invoiced',
  paid: 'Paid',
};

export const JOB_STATUS_LABELS: Record<JobStatus, string> = {
  booked: 'Booked',
  assigned: 'Assigned',
  'in-transit': 'En route',
  arrived: 'On site',
  completed: 'Completed',
  'admin-complete': 'Admin complete',
  futile: 'Futile',
  cancelled: 'Cancelled',
};

/** Statuses that are still in play — the office's working set. */
export const OPEN_JOB_STATUSES: readonly JobStatus[] = [
  'booked',
  'assigned',
  'in-transit',
  'arrived',
];

/**
 * What the futile review writes on the ORIGINAL job's timeline when it is
 * decided, either way.
 *
 * A futile job stays `futile` whatever the office decides — rebooking makes a
 * NEW job — so the status cannot say whether the review is still waiting. The
 * job page reads these to stop sending people to decide something already
 * decided.
 */
export const FUTILE_DECIDED_EVENT_LABELS = {
  rescheduled: 'Rebooked after a futile attempt',
  cancelled: 'Futile review closed — no new pickup',
} as const;

export const SERVICE_LEVELS = ['standard', 'urgent'] as const;
export const ServiceLevelSchema = z.enum(SERVICE_LEVELS).meta({ id: 'ServiceLevel' });
export type ServiceLevel = z.infer<typeof ServiceLevelSchema>;

/**
 * A pickup's name, built from its lot and street.
 *
 * Matt, 21 Oct: *"They're named whatever the address is."* — so nobody types
 * one: "Lot 214, 12 Smith Street", or just the street when there is no lot.
 * Capped at the 120 characters a site name holds.
 */
export function pickupName(lotNumber: string, addressLine: string): string {
  // "Lot 214" typed into the lot box must not become "Lot Lot 214".
  const lot = lotNumber.trim().replace(/^lot\s*/i, '');
  const street = addressLine.trim();
  const name = lot === '' ? street : street === '' ? `Lot ${lot}` : `Lot ${lot}, ${street}`;
  return name.slice(0, 120);
}

/**
 * A site written out once — "Lot 17, 7 Gledswood Road, Catherine Field".
 *
 * Since a pickup's NAME is built from its lot and street (21 Oct), joining the
 * name to the street again printed the street twice. Each part is split at
 * its commas, and a piece already said is not said again.
 */
export function siteLine(parts: readonly (string | null | undefined)[]): string {
  const seen = new Set<string>();
  const pieces: string[] = [];
  for (const part of parts) {
    for (const piece of (part ?? '').split(',')) {
      const trimmed = piece.trim();
      if (trimmed === '' || seen.has(trimmed.toLowerCase())) continue;
      seen.add(trimmed.toLowerCase());
      pieces.push(trimmed);
    }
  }
  return pieces.join(', ');
}

/** An m² figure to the hundredth at most — "972.62", never "972.625". */
export function hasAtMostTwoDecimals(value: number): boolean {
  return Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;
}

/**
 * M2.5 — structured reason codes, never free text, so delays become reportable
 * and chargeable where the customer certified otherwise.
 */
export const EXCEPTION_REASONS = [
  'site-not-ready',
  'access-blocked',
  'crane-unavailable',
  'nobody-on-site',
  'site-closed',
  'weather',
  'customer-request',
  'other',
] as const;
/**
 * A reason's KEY. The driver's "can't collect" list is editable (Matt, 21 Oct),
 * so this is any key that list has held — the built-in ones above included. The
 * wording comes from the list; see `DriverListsSchema` in `driver.ts`.
 */
export const ExceptionReasonSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .meta({ id: 'ExceptionReason' });
export type ExceptionReason = z.infer<typeof ExceptionReasonSchema>;

/**
 * The office's own reasons for cancelling a job. Fixed — only the driver's
 * "can't collect" list became editable.
 */
export const OfficeCancelReasonSchema = z
  .enum(EXCEPTION_REASONS)
  .meta({ id: 'OfficeCancelReason' });
export type OfficeCancelReason = z.infer<typeof OfficeCancelReasonSchema>;

export const EXCEPTION_REASON_LABELS: Record<(typeof EXCEPTION_REASONS)[number], string> = {
  'site-not-ready': 'Site not ready',
  'access-blocked': 'Truck access blocked',
  'crane-unavailable': 'Crane unavailable',
  'nobody-on-site': 'Nobody on site',
  'site-closed': 'Site closed',
  weather: 'Weather',
  'customer-request': 'Customer request',
  other: 'Other',
};

/**
 * The charge types the application itself knows by code (M6.5).
 *
 * ── Not the whole list any more (Matt, 27 Nov) ────────────────────────────
 * *"there's nowhere for me to edit those"* — the office now adds its own
 * charge types in Settings → Pricing → Additional charges, and those get a
 * code the server makes up (`custom-…`). So a charge's `code` is any type on
 * that list, and this array is only (1) the codes some piece of code reaches
 * for by name — see `SYSTEM_CHARGE_TYPES` in `settings.ts` for which, and what
 * each does — and (2) the starting name of each. The name a customer sees is
 * the one on the Settings list, copied onto the charge when it is raised.
 */
export const BUILT_IN_CHARGE_CODES = [
  'service-fee',
  'area-charge',
  /** The flat weight charge on a fixed-price zone line — "Weight charge" on the invoice. */
  'weight-charge',
  /** A hook bin's set price for the zone — on jobs priced before 3 Nov. */
  'hook-bin',
  /** A set-price freight item's price for the zone (Matt, 2 Nov) — hook bins included. */
  'freight-item',
  'recycling-bags',
  /**
   * Bags collected beyond what the purchase order allowed for (Matt, 07:37).
   *
   * ⚠️ A separate code from `recycling-bags` on purpose, and not an adjustment
   * to it. The base invoice has to leave the site matching the builder's order
   * exactly — Matt, 09:55: *"the original invoice for the job… has to go out
   * exactly matching what the build has given us"* — so the excess cannot be
   * folded into the ordered line. It is raised with `source: 'driver'`, which
   * is what routes it onto the additional-charges invoice with no PO number and
   * into the awaiting-PO queue until the builder issues a second order.
   */
  'extra-bags',
  'contamination',
  'extra-load-time',
  'futile-pickup',
  'fuel-levy',
  'fuel-levy-wisdom',
  'fuel-levy-percent',
  'tipping-fuel-levy-percent',
  'out-of-area',
] as const;
export type BuiltInChargeCode = (typeof BUILT_IN_CHARGE_CODES)[number];

/**
 * A charge type's code — a built-in one, or one the server made for a type
 * the office added (27 Nov). Never typed by a person: it is picked from the
 * Settings list, and the API checks it is on that list.
 */
export const ChargeCodeSchema = z
  .string({ error: 'Choose a charge' })
  .trim()
  .min(1, 'Choose a charge')
  .max(40, 'Choose a charge from the list')
  .meta({ id: 'ChargeCode' });
export type ChargeCode = z.infer<typeof ChargeCodeSchema>;

export function isBuiltInChargeCode(code: string): code is BuiltInChargeCode {
  return (BUILT_IN_CHARGE_CODES as readonly string[]).includes(code);
}

/**
 * The rate card's own lines — priced by the card or the freight item, with the
 * freight item's Xero codes. Never on the additional-charges list.
 */
export const RATE_CARD_CHARGE_CODES: ReadonlySet<string> = new Set<BuiltInChargeCode>([
  'service-fee',
  'area-charge',
  'weight-charge',
  'hook-bin',
  'freight-item',
]);

/**
 * The starting name of each built-in type. The office renames them in
 * Settings; where a screen names a TYPE (not one charge), use
 * `chargeTypeName`, which prefers the Settings name.
 */
export const BUILT_IN_CHARGE_LABELS: Record<BuiltInChargeCode, string> = {
  'service-fee': 'Service fee',
  'area-charge': 'Weight charge (per m²)',
  // One code for a fixed weight charge and, since 16 Nov, a per-kg one — so neither word.
  'weight-charge': 'Weight charge',
  'hook-bin': 'Hook bin',
  'freight-item': 'Freight item (Single Rate)',
  'recycling-bags': 'Recycling bags',
  'extra-bags': 'Extra bags (not on the original PO)',
  contamination: 'Contamination charge',
  'extra-load-time': 'Extra load time',
  'futile-pickup': 'Futile pickup',
  'fuel-levy': 'Fuel levy',
  'fuel-levy-wisdom': 'Fuel levy — Wisdom',
  'fuel-levy-percent': 'Fuel levy (10%)',
  'tipping-fuel-levy-percent': 'Tipping fuel levy (7.5%)',
  'out-of-area': 'Out of area',
};

/**
 * What to call a charge TYPE: its name on the Settings list (the office's own
 * wording, 27 Nov), else a built-in's starting name, else "Charge".
 *
 * ⚠️ For one charge already raised, show `charge.description` instead — that
 * is the wording it was raised (and invoiced) with, and it must not change
 * when the type is renamed later.
 */
export function chargeTypeName(
  code: string,
  types?: ReadonlyArray<{ code: string; label: string }>,
): string {
  const configured = types?.find((type) => type.code === code)?.label;
  if (configured) return configured;
  return isBuiltInChargeCode(code) ? BUILT_IN_CHARGE_LABELS[code] : 'Charge';
}

/**
 * M6.6 — charge provenance and approval state.
 *
 * Who raised a charge decides whether it needs approving: `driver` charges queue
 * for office review with photo evidence, `system` charges are auto-generated
 * (Extra Load Time arrives as *Created By: System*), `office` charges are manual.
 */
export const CHARGE_SOURCES = ['office', 'driver', 'system'] as const;
export const ChargeSourceSchema = z.enum(CHARGE_SOURCES).meta({ id: 'ChargeSource' });
export type ChargeSource = z.infer<typeof ChargeSourceSchema>;

export const CHARGE_APPROVAL_STATES = ['not-required', 'pending', 'approved', 'rejected'] as const;
export const ChargeApprovalStateSchema = z
  .enum(CHARGE_APPROVAL_STATES)
  .meta({ id: 'ChargeApprovalState' });
export type ChargeApprovalState = z.infer<typeof ChargeApprovalStateSchema>;

/**
 * One invoice line.
 *
 * `quantity × unitRate = amount` is a functional GAIN over TransVirtual, which
 * cannot render quantities — Matt wants "2 residential recycling bags at $30
 * each, equalling $60". Money is a decimal STRING throughout (§6A.10 #1).
 */
export const JobChargeSchema = z
  .object({
    id: ObjectIdSchema,
    code: ChargeCodeSchema,
    description: NonEmptyStringSchema,
    quantity: z.number(),
    unitRate: MoneySchema,
    amount: MoneySchema,
    source: ChargeSourceSchema,
    approvalState: ChargeApprovalStateSchema,
    raisedBy: z.string().nullable(),
    raisedAt: IsoDateTimeSchema,
    /** Driver-raised charges carry their evidence (M2.7). */
    photoCount: z.number().int().nonnegative(),
    /** What the DRIVER said they saw. The office never writes over this. */
    note: z.string().nullable(),
    /**
     * Who made a charge billable, when, and why.
     *
     * Null while it is still pending. A driver-raised charge becoming money is
     * a decision somebody made, and the job was the one place it could be read
     * back — so it is carried here rather than left only in the queue that the
     * charge drops out of the moment it is decided.
     */
    decidedBy: z.string().nullable(),
    decidedAt: IsoDateTimeSchema.nullable(),
    decisionNote: z.string().nullable(),
    /**
     * Whether this charge is on an invoice yet.
     *
     * An approved charge that is on no invoice is money nobody will collect —
     * and nothing said so: a charge approved after the job's invoice was
     * raised just sat on the job, and the Raise invoice button had already
     * gone. This is what lets the job page offer to bill it.
     *
     * Defaulted so a console updated before the API still parses the job.
     */
    invoiced: z.boolean().default(false),
    /**
     * The invoice this charge is on (27 Nov) — named as the customer sees it,
     * prefix included, and whether it has gone out. Null when on none.
     */
    onInvoice: z
      .object({ id: ObjectIdSchema, label: z.string(), sent: z.boolean() })
      .nullable()
      .default(null),
    /**
     * What the office may do to this charge from the job card (Matt, 27 Nov:
     * "I need to be able to edit the quantity and delete as well"). Worked out
     * by the server, so the page never offers what the API would refuse.
     *
     *  • `edit` — `quantity` (a new count × the charge's own rate), `recalculate`
     *    (a percentage charge, re-worked from the job's price), or null.
     *  • `note` — why something is not offered, in words the office can act on.
     *
     * Defaulted (nothing offered) so a console updated before the API still parses.
     */
    changes: z
      .object({
        edit: z.enum(['quantity', 'recalculate']).nullable(),
        remove: z.boolean(),
        note: z.string().nullable(),
      })
      .default({ edit: null, remove: false, note: null }),
  })
  .meta({ id: 'JobCharge' });

/** M2.3 — the timeline of status changes, with timestamps and actors. */
export const JobEventSchema = z
  .object({
    id: ObjectIdSchema,
    at: IsoDateTimeSchema,
    label: NonEmptyStringSchema,
    actor: z.string(),
    status: JobStatusSchema.nullable(),
    detail: z.string().nullable(),
    /** M4.2 — status changes captured on the driver app carry a position. */
    latitude: z.number().nullable(),
    longitude: z.number().nullable(),
  })
  .meta({ id: 'JobEvent' });

/**
 * What a photo is evidence OF: the pickup itself, or one of the two exception
 * reports. The full story, and the one function that decides it, is
 * `photoPurpose` in `driver.ts`; the list lives here only because `JobPhoto`
 * below carries it and `driver.ts` already imports from this file.
 */
export const PHOTO_PURPOSES = ['job', 'futile', 'contamination'] as const;
export type PhotoPurpose = (typeof PHOTO_PURPOSES)[number];

export const JobPhotoSchema = z
  .object({
    id: ObjectIdSchema,
    /** Their protocol: front of site · pile before · pile after · site closed · cars on site. */
    caption: NonEmptyStringSchema,
    /**
     * Whether the photo is evidence for a contamination or could-not-collect
     * report, or an ordinary job photo — so the job card can say so on the
     * tile. The caption cannot: a phone may caption an evidence shot "Site
     * photo".
     *
     * Defaults to `job` when absent, so a screen built against this contract
     * still parses an API that has not been released with it yet.
     */
    purpose: z.enum(PHOTO_PURPOSES).default('job'),
    takenAt: IsoDateTimeSchema,
    takenBy: z.string(),
    latitude: z.number().nullable(),
    longitude: z.number().nullable(),
    /**
     * A short-lived URL for looking at the photograph, or null when there is
     * nothing to look at.
     *
     * ── Why this had to exist ─────────────────────────────────────────────
     * Without it the office could not see a single driver photo anywhere: the
     * approvals queue, the futile review and the job's own Photos tab all
     * rendered a grey icon and the caption. M2.7's argument is that the office
     * *sees the photo of the timber offcuts in the bag* and approves — and a
     * charge approved without its evidence is one that cannot be defended when
     * the builder disputes it.
     *
     * ── Why it is signed per read rather than stored ──────────────────────
     * Same reasoning as `DriverPhoto.url`: the bucket is private, and a signed
     * URL expires (`S3_URL_TTL_SECONDS`). Persisting one would write down a link
     * that works on the day it is saved and is dead whenever it is next needed.
     * Signing on read is a local HMAC — no network call — and is always valid
     * for the screen that asked.
     *
     * Null when the bytes are not confirmed in the bucket, or when signing
     * failed: a URL to an object that is not there renders as a broken image,
     * which reads as "the evidence is lost" rather than "still arriving".
     *
     * Defaults to null when absent, so a screen built against this contract
     * still parses an API that has not been released with it yet — the four
     * surfaces deploy separately.
     */
    url: z.string().nullable().default(null),
  })
  .meta({ id: 'JobPhoto' });

/**
 * What a file on the job's Documents tab is.
 *
 * `call-up` (Matthew, 1 Dec: *"I want to confirm that purchase orders and
 * call-up documents will make it into the Documents tab of the job card"*) is
 * the builder's call-up notice — the email that scheduled or moved the pickup.
 * Read off the call-up itself, never stored as a job document row.
 */
export const JOB_DOCUMENT_KINDS = [
  'purchase-order',
  'call-up',
  'swms',
  'risk-assessment',
  'weighbridge-docket',
  'other',
] as const;
export const JobDocumentKindSchema = z.enum(JOB_DOCUMENT_KINDS).meta({ id: 'JobDocumentKind' });
export type JobDocumentKind = z.infer<typeof JobDocumentKindSchema>;

export const JOB_DOCUMENT_KIND_LABELS: Record<JobDocumentKind, string> = {
  'purchase-order': 'Purchase order',
  'call-up': 'Call-up',
  swms: 'SWMS',
  'risk-assessment': 'Risk assessment',
  'weighbridge-docket': 'Weighbridge docket',
  other: 'Other',
};

export const JobDocumentSchema = z
  .object({
    id: ObjectIdSchema,
    name: NonEmptyStringSchema,
    kind: JobDocumentKindSchema,
    uploadedAt: IsoDateTimeSchema,
    uploadedBy: z.string(),
    /**
     * Null when the size is not known — the purchase order and call-up files
     * the extractor copied into storage (1 Dec) were never measured.
     */
    sizeKb: z.number().int().positive().nullable(),
    /**
     * A short-lived link for opening the file, or null when there is nothing
     * to open. Signed per read, like `JobPhoto.url`, because the bucket is
     * private and a stored link would be dead by the time anyone used it.
     *
     * Null on a document filed without a stored copy, when the stored copy is
     * gone, or when signing failed — a link to a missing object opens onto an
     * error page, which reads as "the file is lost" rather than "unavailable".
     *
     * Defaults to null when absent, so the console still parses an API that
     * has not been released with it yet.
     */
    url: z.string().nullable().default(null),
  })
  .meta({ id: 'JobDocument' });

/**
 * Who can see a comment on a job (M2.11, M8.6).
 *
 * ── Why `driver` is a visibility and not a chat product ───────────────────
 * M8.6 is explicit: *job-scoped comment threads plus push notification, rather
 * than a general chat product*. Full real-time chat (F20) is v1.1. Matt
 * confirmed the shape — *"it's between the office and the driver"* — so there is
 * no driver-to-driver and no group channel, and modelling it as a third
 * visibility on the job keeps the conversation attached to the job it is about.
 * That is better than chat for auditability, which is the point.
 *
 *  • `internal` — office only. The driver never sees it.
 *  • `driver`   — office ↔ the allocated driver. Pushes to their app.
 *  • `customer` — visible in the customer portal.
 */
export const COMMENT_VISIBILITIES = ['internal', 'driver', 'customer'] as const;
export const CommentVisibilitySchema = z
  .enum(COMMENT_VISIBILITIES)
  .meta({ id: 'CommentVisibility' });
export type CommentVisibility = z.infer<typeof CommentVisibilitySchema>;

export const COMMENT_VISIBILITY_LABELS: Record<CommentVisibility, string> = {
  internal: 'Internal',
  driver: 'Driver',
  customer: 'Customer',
};

export const JobCommentSchema = z
  .object({
    id: ObjectIdSchema,
    body: NonEmptyStringSchema,
    author: NonEmptyStringSchema,
    at: IsoDateTimeSchema,
    visibility: CommentVisibilitySchema,
    /**
     * M8.6 — a driver comment carries a push state, because "did they get it"
     * is the first question anyone asks about a message to someone on the road.
     * Null on internal and customer comments, which are not pushed to an app.
     */
    deliveredAt: IsoDateTimeSchema.nullable(),
    /** True when the driver wrote it, so the thread reads as a conversation. */
    fromDriver: z.boolean(),
    /**
     * True when the customer wrote it — a reply from the portal, on the
     * `customer` thread. Shown apart from the office's own posts for the same
     * reason driver replies are. Defaults to false for an API released before
     * customers could reply.
     */
    fromCustomer: z.boolean().default(false),
  })
  .meta({ id: 'JobComment' });

/** What the comment box submits. */
export const JobCommentDraftSchema = z
  .object({
    body: z
      .string()
      .trim()
      .min(1, 'Write something before posting')
      .max(2000, 'Keep a comment under 2000 characters'),
    visibility: CommentVisibilitySchema,
  })
  .meta({ id: 'JobCommentDraft' });

/**
 * M4.8b — where an assessment has got to in the five-step sequence.
 *
 * Declared in THIS module rather than beside the rest of the driver schemas,
 * because `driver.ts` imports from here and the reverse would be a cycle.
 */
export const SRA_STEP_STATES = ['pending', 'queued', 'uploaded', 'failed'] as const;
export const SraUploadStateSchema = z.enum(SRA_STEP_STATES).meta({ id: 'SraUploadState' });
export type SraUploadState = z.infer<typeof SraUploadStateSchema>;

/**
 * M4.3 — whether a recovered weight was measured or worked out.
 *
 * Matt, 56:11: *"we want to mark that weight as an **estimated** weight, not an
 * actual weight. So for jobs where they actually weigh, the driver weighs them,
 * in the job card, we want to record the weight of that job as an **actual**
 * weight. And in the jobs where it's calculated based off weighbridge total, we
 * want to record that as an estimated weight."*
 *
 * Carried as a field rather than inferred from `loadType` at read time: the
 * basis is a fact about the number that was stored, and a job whose load type is
 * corrected later must not silently restate a measurement as a guess.
 */
export const WEIGHT_BASES = ['actual', 'estimated'] as const;
export const WeightBasisSchema = z.enum(WEIGHT_BASES).meta({ id: 'WeightBasis' });
export type WeightBasis = z.infer<typeof WeightBasisSchema>;

/**
 * How a job's ACTUAL weight was measured (Matt, 16 Nov: "There need to be 2
 * different types of weighing methods — Crane Scale (for jobs weighed by crane
 * scales), Weighbridge (for jobs weighed by weighbridge only)").
 *
 * `weighbridge` only when the truck tipped off carrying that one job: then the
 * whole docket is its weight, measured. A share of a mixed load is an
 * estimate, and has no weighing method.
 */
export const WEIGHING_METHODS = ['crane-scale', 'weighbridge'] as const;
export const WeighingMethodSchema = z.enum(WEIGHING_METHODS).meta({ id: 'WeighingMethod' });
export type WeighingMethod = z.infer<typeof WeighingMethodSchema>;

/**
 * Where the kg a per-kg job is BILLED on came from (Matt, 27 Nov: "if we're
 * charging by the kilo, we're charging by real weight").
 *
 *  • `expected` — the kg it was booked at; a hand load until the weighbridge.
 *  • `crane-scale` — the bags, weighed on site. Actual.
 *  • `weighbridge` — the truck carried only this job: the whole docket. Actual.
 *  • `weighbridge-split` — its share of the docket left after the crane
 *    weights, by m². Estimated.
 *  • `office` — typed with Set kg. Never replaced by an automatic figure.
 */
export const BILLED_WEIGHT_SOURCES = [
  'expected',
  'crane-scale',
  'weighbridge',
  'weighbridge-split',
  'office',
] as const;
export const BilledWeightSourceSchema = z
  .enum(BILLED_WEIGHT_SOURCES)
  .meta({ id: 'BilledWeightSource' });
export type BilledWeightSource = z.infer<typeof BilledWeightSourceSchema>;

export const BILLED_WEIGHT_SOURCE_LABELS: Record<BilledWeightSource, string> = {
  expected: 'Expected',
  'crane-scale': 'Crane scale',
  weighbridge: 'Weighbridge',
  'weighbridge-split': 'Weighbridge split',
  office: 'Set by the office',
};

/**
 * When a billed kg is far enough from the expected kg to show in red (27 Nov):
 * at least 25% away AND at least 20 kg away. Both, so a 21 kg job weighed at
 * 23 kg is not red (10%, 2 kg) and neither is 200 → 240 kg (20%), while
 * 21 → 210 kg (a slipped digit) and 200 → 260 kg are.
 */
export const BIG_WEIGHT_DIFFERENCE = { fraction: 0.25, minimumKg: 20 } as const;

export function isBigWeightDifference(expectedKg: number | null, billedKg: number | null): boolean {
  if (expectedKg === null || billedKg === null || expectedKg <= 0) return false;
  const difference = Math.abs(billedKg - expectedKg);
  return (
    difference >= BIG_WEIGHT_DIFFERENCE.minimumKg &&
    difference >= expectedKg * BIG_WEIGHT_DIFFERENCE.fraction
  );
}

/**
 * What a per-kg job is billed on, and whether the office should look before
 * the invoice goes (27 Nov). Office only. Null on a job not charged per kg.
 */
export const WeightBillingSchema = z
  .object({
    /** The kg the invoice bills. Null when there is none — the invoice waits for Set kg. */
    kg: z.number().nonnegative().nullable(),
    /** Where `kg` came from. `expected` until the job is weighed. */
    source: BilledWeightSourceSchema,
    /** The kg it was booked at, for "(expected 200 kg)". */
    expectedKg: z.number().nonnegative().nullable(),
    /** A weighbridge split — an estimate, shown in red until the office checks it. */
    estimated: z.boolean(),
    /** Far from the expected kg — see `isBigWeightDifference`. Never on an office figure. */
    bigDifference: z.boolean(),
    /** Hand loaded and not yet over the weighbridge: billed on its expected kg for now. */
    waitingForWeighbridge: z.boolean(),
    /** Set kg may change it now: not cancelled, and the invoice billing it is unsent. */
    editable: z.boolean(),
  })
  .meta({ id: 'WeightBilling' });
export type WeightBilling = z.infer<typeof WeightBillingSchema>;

export const WEIGHT_BASIS_LABELS: Record<WeightBasis, string> = {
  actual: 'Actual',
  estimated: 'Estimated',
};

export const WEIGHT_BASIS_HINTS: Record<WeightBasis, string> = {
  actual: 'Weighed on the crane scale by the driver',
  estimated: 'Worked out from the weighbridge total, by job size',
};

/**
 * M4.8b — the PDF the assessment produces.
 *
 * Matt, 1:03:25: *"even if the PDF that it produces just gets attached to the
 * job card… once it generates the PDF, just attaches it to that job and **gives
 * the driver a copy** he can upload onto the builder's site."*
 *
 * Two destinations, not one: the office needs it filed against the job, and the
 * driver needs it in their hand at the fence because some builders only accept
 * it through their own portal.
 */
export const SraDocumentSchema = z
  .object({
    documentId: NonEmptyStringSchema,
    fileName: NonEmptyStringSchema,
    /** Null until generation finishes — the driver sees "preparing". */
    generatedAt: IsoDateTimeSchema.nullable(),
    pageCount: z.number().int().positive(),
    sizeBytes: z.number().int().nonnegative(),
  })
  .meta({ id: 'SraDocument' });
export type SraDocument = z.infer<typeof SraDocumentSchema>;

/**
 * M4.8 — the compliance record the office can READ BACK.
 *
 * ── Why this exists as its own block on the job ───────────────────────────
 * The driver already fills in a pre-start checklist and, on some sites, a Site
 * Risk Assessment. Both were write-only: the forms went into the outbox and
 * there was no screen anywhere in the console that showed whether they had been
 * done. For a Chain of Responsibility obligation that is the wrong way round —
 * the record's whole purpose is being produced when someone asks for it.
 *
 * ── Why it is NOT in the timeline ─────────────────────────────────────────
 * `events` answers "what happened, in order". This answers "was the obligation
 * met", which is a different question asked by different people at different
 * times — usually an auditor or a builder, months later. Burying it in a
 * chronological feed would mean scrolling to prove a negative.
 */
export const JobPreStartRecordSchema = z
  .object({
    completedAt: IsoDateTimeSchema,
    driverName: NonEmptyStringSchema,
    vehicleRego: z.string(),
    odometerKm: z.number().int().nonnegative(),
    /**
     * Only the items the driver marked FAIL, with their note.
     *
     * Deliberately not all fourteen: a wall of green ticks is noise, and the
     * office is looking for the one line that says the brakes felt soft. The
     * count of everything checked is `itemsChecked`.
     */
    failedItems: z.array(
      z.object({
        key: NonEmptyStringSchema,
        label: NonEmptyStringSchema,
        note: z.string(),
      }),
    ),
    itemsChecked: z.number().int().nonnegative(),
  })
  .meta({ id: 'JobPreStartRecord' });

export const JobRiskAssessmentRecordSchema = z
  .object({
    completedAt: IsoDateTimeSchema,
    driverName: NonEmptyStringSchema,
    /** Resolved to labels here — the office should not need the key table. */
    hazards: z.array(NonEmptyStringSchema),
    controls: z.array(NonEmptyStringSchema),
    note: z.string(),
    /** False means the driver judged the site unsafe and stopped. */
    safeToProceed: z.boolean(),
    swmsVersion: NonEmptyStringSchema,
    /** Scanned off the site fence. Null where the site has no QR sign. */
    builderPortalCode: z.string().nullable(),
    /** Step 5 of the five-step workflow — the handoff to the builder's portal. */
    uploadState: SraUploadStateSchema,
    /** The generated PDF, filed against this job. Null while it is being made. */
    document: SraDocumentSchema.nullable(),
  })
  .meta({ id: 'JobRiskAssessmentRecord' });

export const JobComplianceSchema = z
  .object({
    /**
     * Resolved from the account default and the site's override at the moment
     * the job was created — NOT read live.
     *
     * A job completed in March must still show the rule that applied in March;
     * re-deriving it from today's settings would silently rewrite history and
     * make a past job look non-compliant because a flag changed since.
     */
    riskAssessmentRequired: z.boolean(),
    riskAssessment: JobRiskAssessmentRecordSchema.nullable(),
    preStart: JobPreStartRecordSchema.nullable(),
  })
  .meta({ id: 'JobCompliance' });

/** The grid row. Kept deliberately flat — a list must not need a join to render. */
export const JobListItemSchema = z
  .object({
    id: ObjectIdSchema,
    /** M1.4 — continues the existing sequence from ~61,300. */
    jobNumber: z.number().int().positive(),
    status: JobStatusSchema,
    brandId: BrandIdSchema,
    accountId: ObjectIdSchema,
    accountName: NonEmptyStringSchema,
    builderName: z.string(),

    /* ── Where the job is ─────────────────────────────────────────────────
     *
     * The address lives ON the job. There is no Site record behind it.
     *
     * Matt, 0:29: *"sites is its own section and then jobs seem to be assigned
     * to a site. I don't really think that's necessary — the job should just
     * have the site on it as part of the details for the job."* And on why:
     * *"we don't ever really visit a site more than once… they build them, we go
     * there, we collect the stuff, we move on and someone moves into that"*
     * (3:28).
     *
     * He is describing greenfield housing. A site is a house being built; once
     * it is finished somebody lives there and it is never a pickup again. A
     * reusable Site record models a permanence this business does not have, and
     * the cost of pretending otherwise was a whole module to maintain, a foreign
     * key on every job, and an address that could be edited out from under a
     * completed job's own history.
     *
     * ⚠️ Nothing here is a lookup. Every field a driver or the board needs is
     * on the record, frozen at creation — which also means a job's address is
     * what it was on the day, not what somebody typed later.
     */

    /** The human name for the place — "Lot 214 (#46) Allambie Circuit". */
    siteName: NonEmptyStringSchema,
    /**
     * The lot number, where there is one.
     *
     * Load-bearing in a half-built estate: the street number does not exist yet
     * and the lot is how the site is identified on the ground.
     */
    lotNumber: z.string().nullable(),
    addressLine: NonEmptyStringSchema,
    suburb: NonEmptyStringSchema,
    postcode: z.string(),
    /**
     * Decides the rate (M6.3) — resolved from the chosen place, never typed.
     *
     * With no site to carry it, this comes off the suburb picker at booking. See
     * `PlaceSchema`.
     */
    zoneId: ZoneSchema,
    /** The zone's name, resolved server-side. */
    zoneLabel: NonEmptyStringSchema,
    /** The pin. Drives the dispatch map, route optimisation and navigation. */
    latitude: z.number(),
    longitude: z.number(),

    /* ── Getting a truck in ───────────────────────────────────────────────
     * Formerly on the site, now typed per job. Matt accepted the retyping as
     * the price of dropping the module (2:07).
     */
    accessNotes: z.string(),
    gateHours: z.string().nullable(),
    inductionRequired: z.boolean(),
    craneAvailable: z.boolean(),
    siteContactName: z.string().nullable(),
    siteContactMobile: z.string().nullable(),
    /**
     * Where this job's completion photos go, on top of the account's contacts.
     *
     * Matt, 14:16 — often the *builder's* supervisor, who has no login here. It
     * moved from the site to the job with everything else; the cost is that it
     * is retyped per booking rather than set once per address.
     */
    siteContactEmail: z.string().nullable(),
    /**
     * The customer's own reference — PO number, job number, whatever they use.
     *
     * ── One field, not two ────────────────────────────────────────────────
     * Matt, 9:08: *"customer reference and purchase order number… they're really
     * interchangeable. Either a customer gives us a purchase order number or
     * they'll give us a job reference number. **They are one and the same, we
     * don't need both of them.**"*
     *
     * ⚠️ Named `poNumber` and printed as the PO on the invoice, deliberately —
     * 9:56: *"it needs to be referenced as a PO number, like PO slash job
     * reference. Because if we don't list PO on the invoice, then sometimes I
     * have trouble getting paid."* Whatever the customer calls it, the builder's
     * accounts system is looking for a PO line, and an invoice without one does
     * not get paid.
     */
    poNumber: z.string().nullable(),
    /**
     * Who raised this pickup, as a name to show.
     *
     * Matt, 18:15: *"I don't mind the column. That will probably come in handy…
     * I just want to make sure site supervisors can submit their jobs and be
     * able to see the jobs they've submitted."*
     *
     * A denormalised name rather than a user id, because it has to survive the
     * person leaving: a job booked in 2026 by a supervisor who is off the
     * account by 2027 must still say who booked it. Null for the older jobs and
     * for anything that arrived by email or phone before this was recorded.
     */
    bookedByName: z.string().nullable(),
    /**
     * The user who raised it — the site supervisor's SCOPE.
     *
     * ⚠️ This is an authorisation field, not a display one. Until sites were
     * removed, a supervisor was scoped by the list of sites assigned to them
     * (M1.5): it is what stopped Clarendon's supervisor seeing Domaine's work.
     * With no site records there is nothing left to scope on, so the boundary
     * moves to "the jobs this person raised".
     *
     * Matt asked for exactly this visibility at 18:15 on the earlier call: *"I
     * just want to make sure site supervisors can submit their jobs and be able
     * to see the jobs they've submitted."*
     *
     * Null on anything booked before this existed, or keyed in by the office. A
     * null is invisible to every supervisor, which is the safe direction.
     */
    bookedByUserId: ObjectIdSchema.nullable(),
    /** How it reached us — a supervisor in the portal, or the office by phone. */
    bookedBySource: z.enum(['portal', 'office', 'call-up']).nullable(),
    readyDate: IsoDateSchema,
    /** M2.4a — ready date + 5 business days. */
    targetDate: IsoDateSchema,
    serviceLevel: ServiceLevelSchema,
    driverId: ObjectIdSchema.nullable(),
    driverName: z.string().nullable(),
    /**
     * Null when nobody has told us the area yet — which is not an edge case.
     *
     * Matt, 31:04: *"if you look at the **Wisdom PO**, it's a little different
     * because we're on a fixed price with them. So they don't actually give us
     * square metres… they just give us a line item."* A builder's supervisor
     * booking a pickup does not know it either (29:21).
     *
     * ⚠️ Null is not zero, and the difference is money. Zero prices the job at
     * the call-out fee alone, and it silently takes a hand-load stop out of the
     * m²-weighted tip-off split — handing its share of recovered tonnage to
     * everyone else on the run, on a figure that ends up on a diversion
     * certificate. Every consumer must branch on it rather than `?? 0`.
     */
    expectedAreaM2: z.number().nonnegative().nullable(),
    /**
     * The kg the job is charged on, where its freight item is priced per kg
     * (Matt, 16 Nov) — typed at booking or set by the office later, like the
     * m². Null until then; never the share of a truck's weighed load.
     */
    expectedWeightKg: z.number().nonnegative().nullable().default(null),
    recoveredWeightKg: z.number().nonnegative().nullable(),
    /** How that weight was arrived at. Null where there is no weight at all. */
    recoveredWeightBasis: WeightBasisSchema.nullable(),
    /** How an actual weight was measured (16 Nov). Null on an estimate, or none. */
    weighingMethod: WeighingMethodSchema.nullable().default(null),
    /**
     * The allowance the purchase order authorised, frozen at booking.
     *
     * ⚠️ This is the quantity the base invoice is priced on, so it must keep
     * matching the builder's order (Matt, 09:55). What the driver actually
     * found is `collectedBagCount`; the two are only equal by coincidence.
     */
    bagCount: z.number().int().nonnegative(),
    /**
     * What the driver counted on site. Null until the weights are captured.
     *
     * Anything over `bagCount` is charged separately and needs its own purchase
     * order (Matt, 08:28) — see the `extra-bags` charge code.
     */
    collectedBagCount: z.number().int().nonnegative().nullable(),
    /** What is being collected — the freight item's name as it reads today. */
    freightItemName: z.string(),
    /**
     * How many of the freight item (Matt, 6 Nov: *"two hook bins on site, they'd
     * get charged for two"*). Prices a set-price item — price × quantity — and
     * is always 1 on a plasterboard item, whose price is the m² or the weight
     * charge.
     */
    itemQuantity: z.number().int().positive(),
    /**
     * True when the item is priced at its own set price per zone — a hook bin —
     * so it is COUNTED, not measured: screens show "2 × Hook bin" where a
     * plasterboard job shows its m² (6 Nov).
     */
    setPriceItem: z.boolean(),
    /**
     * Null for a caller who may not see money — today the allocator (M1.5:
     * "the allocator sees the job, the site, the driver and the dates — never
     * what it is worth"). The server nulls it rather than the console hiding a
     * value it was sent; see `redactPricing` in `job.service.ts`.
     */
    totalExGst: MoneySchema.nullable(),
    invoiceStatus: JobInvoiceStatusSchema,
    hasPendingCharges: z.boolean(),
    completedAt: IsoDateTimeSchema.nullable(),
    createdAt: IsoDateTimeSchema,
  })
  .meta({ id: 'JobListItem' });

/**
 * One of a job's invoices, as the job card lists them (Matthew, 1 Dec: *"All
 * invoices should show in the job card … when a customer calls about their
 * job I can see all related invoices"*). The card named only the base
 * invoice, so an additional-charges invoice appeared nowhere on it.
 *
 * ⚠️ Kind and status are spelled out rather than imported from
 * `invoices.ts`: that file imports this one (`WeightBillingSchema`), and an
 * import back would be a cycle that leaves one side undefined at load. They
 * are the same values as `INVOICE_KINDS` and `INVOICE_STATUSES`, so the
 * console's shared labels and badges take them as they are.
 */
export const JobInvoiceSchema = z
  .object({
    id: ObjectIdSchema,
    invoiceNumber: z.number().int().positive(),
    /** The invoice's OWN brand, whose prefix it prints — "PGE-104234". */
    brandId: BrandIdSchema,
    kind: z.enum(['base', 'additional-charges']),
    /**
     * As stored, the way the Invoices screen shows it — so a draft reads
     * "Waiting for approval" here and there alike.
     */
    status: z.enum(['draft', 'awaiting-po', 'sent', 'paid', 'overdue', 'unknown']),
    totalIncGst: MoneySchema,
    /** The day it was raised. Null only on an imported invoice never dated. */
    issuedOn: IsoDateSchema.nullable(),
    /** When it went to the customer. Null while it waits. */
    sentAt: IsoDateTimeSchema.nullable(),
  })
  .meta({ id: 'JobInvoice' });
export type JobInvoice = z.infer<typeof JobInvoiceSchema>;

export const JobSchema = JobListItemSchema.extend({
  /** What is being collected — a reference into the freight items (Matt, 2 Nov). */
  freightItemId: FreightItemIdSchema,
  /**
   * REFERENCE → `runs._id` — the run this job is a stop on, or null while it
   * waits to be placed. Office-only, like this whole contract: the job page
   * offers "Add to run" only when it is null (Matt, 16 Nov).
   */
  runId: ObjectIdSchema.nullable().default(null),
  /**
   * REFERENCE → `ratecards._id` — the card this job's additional charges are
   * priced on (16 Nov): the card that priced it, else its account's. Lets the
   * Add charge window show this customer's own price.
   */
  chargeRateCardId: z.string().nullable().default(null),
  /**
   * True when the job's price is m² × rate — so it cannot be invoiced without
   * its m² (23 Oct). False on a fixed weight charge or a hook bin, where any
   * m² is kept for the record only.
   */
  areaPriced: z.boolean().default(true),
  /** True when the price is kg × rate (16 Nov) — it cannot be invoiced without its kg. */
  weightPriced: z.boolean().default(false),
  /** What a per-kg job is billed on, and where that came from (27 Nov). Null otherwise. */
  weightBilling: WeightBillingSchema.nullable().default(null),
  notes: z.string(),
  exceptionReason: ExceptionReasonSchema.nullable(),
  exceptionNote: z.string().nullable(),
  /** M4.2 — Arrived → Complete is the logged on-site duration. */
  arrivedAt: IsoDateTimeSchema.nullable(),
  onSiteMinutes: z.number().int().nonnegative().nullable(),
  charges: z.array(JobChargeSchema),
  events: z.array(JobEventSchema),
  photos: z.array(JobPhotoSchema),
  /**
   * Filed documents, then the files the job's purchase order and call-up
   * emails carried (Matthew, 1 Dec), oldest first. The purchase order's file
   * reaches only a caller who may see money — it states the order's value.
   */
  documents: z.array(JobDocumentSchema),
  comments: z.array(JobCommentSchema),
  /**
   * The BASE invoice's number and when it was raised. Every invoice of the
   * job is in `invoices` below — the job card lists those.
   */
  invoiceNumber: z.number().int().positive().nullable(),
  invoicedAt: IsoDateTimeSchema.nullable(),
  /**
   * Every invoice raised for the job, oldest first — waiting for approval and
   * awaiting PO included (Matthew, 1 Dec). Empty for a caller who may not see
   * money. Optional for a client built before it existed.
   */
  invoices: z.array(JobInvoiceSchema).optional(),
  /** Null for a caller who may not see money — see `totalExGst` above. */
  gst: MoneySchema.nullable(),
  totalIncGst: MoneySchema.nullable(),
  /** M4.8 — the safety record, readable by the office. */
  compliance: JobComplianceSchema,
}).meta({ id: 'Job' });

/** "Set m²" on the office job page — the figure a purchase order left out (23 Oct). */
/**
 * The job's public link (Matt, 16 Nov: "Show public job link in job card") —
 * the page anyone with the link can open: the job, its site and its photos.
 * The same link the invoice prints.
 */
export const PublicJobLinkSchema = z
  .object({ url: z.string().min(1) })
  .meta({ id: 'PublicJobLink' });
export type PublicJobLink = z.infer<typeof PublicJobLinkSchema>;

/**
 * "Resend" on an approved contamination or extra-bags charge (Matt, 16 Nov:
 * "I need an option to resend … additional charge job notifications").
 */
export const ChargeEmailResultSchema = z
  .object({
    sent: z.boolean(),
    /** Who it went to, partly hidden — "j***@clarendon.com.au". */
    to: z.string().nullable(),
    /** Why it was not sent, when it was not. */
    detail: z.string().nullable(),
  })
  .meta({ id: 'ChargeEmailResult' });
export type ChargeEmailResult = z.infer<typeof ChargeEmailResultSchema>;

/** "Set kg" on the office job page (Matt, 16 Nov) — the kg × rate charge. */
export const JobWeightUpdateSchema = z
  .object({
    expectedWeightKg: z
      .number()
      .positive('Enter the kg — more than 0')
      .max(1_000_000, 'That looks too large — check the figure')
      .refine(hasAtMostTwoDecimals, 'Use at most two decimal places'),
  })
  .meta({ id: 'JobWeightUpdate' });
export type JobWeightUpdate = z.infer<typeof JobWeightUpdateSchema>;

export const JobAreaUpdateSchema = z
  .object({
    expectedAreaM2: z
      .number()
      .positive('Enter the m² — more than 0')
      .max(100000, 'That looks too large — check the figure')
      .refine(hasAtMostTwoDecimals, 'Use at most two decimal places, e.g. 972.62'),
  })
  .meta({ id: 'JobAreaUpdate' });

export const JobAreaResultSchema = z
  .object({
    /** The job's price now, ex GST. */
    totalExGst: MoneySchema,
    /** Invoices raised because the job was waiting only for its m² (or kg). */
    invoiced: z.array(z.number().int().positive()),
    /** What still holds a completed job's invoice back, in words. */
    held: z.array(z.string()),
    /**
     * Of `invoiced`, the ones emailed and sent to Xero, and the ones left
     * waiting for the office to approve and send (27 Nov). Whatever is in
     * neither waits on a purchase order. Absent where nothing was billed.
     */
    sent: z.array(z.number().int().positive()).optional(),
    waiting: z.array(z.number().int().positive()).optional(),
  })
  .meta({ id: 'JobAreaResult' });

export type JobAreaUpdate = z.infer<typeof JobAreaUpdateSchema>;
export type JobAreaResult = z.infer<typeof JobAreaResultSchema>;

/** The most of one freight item a single pickup can carry — a sanity bound, not a rule. */
export const MAX_ITEM_QUANTITY = 50;

/** How many of a set-price freight item — a whole number from 1 (Matt, 6 Nov). */
export const ItemQuantitySchema = z
  .number({ error: 'Enter how many' })
  .int('Use a whole number, e.g. 2')
  .min(1, 'At least 1')
  .max(MAX_ITEM_QUANTITY, `At most ${String(MAX_ITEM_QUANTITY)} on one pickup — check the figure`);

/**
 * "Change quantity" on the office job page (6 Nov) — two hook bins found where
 * one was booked. Re-prices the job; refused once it is on an invoice.
 */
export const JobQuantityUpdateSchema = z
  .object({ itemQuantity: ItemQuantitySchema })
  .meta({ id: 'JobQuantityUpdate' });

export type JobQuantityUpdate = z.infer<typeof JobQuantityUpdateSchema>;

/**
 * A site contact's mobile — optional, but when given, a number the driver can
 * actually ring from the job screen. One rule for the office and the portal:
 * the portal form refused "12345" while the office form saved it.
 */
export const SiteContactMobileSchema = z
  .string()
  .trim()
  .max(20, 'A mobile number is at most 20 characters')
  .refine(
    (value) => value === '' || /^0\d{9}$/.test(normaliseMobile(value)),
    'Enter a 10-digit Australian number, e.g. 0412 345 678',
  );

/** Optional too — and when given, an address an email can actually reach. */
export const SiteContactEmailSchema = z
  .string()
  .trim()
  .max(160, 'Keep the email under 160 characters')
  .refine(
    (value) => value === '' || z.email().safeParse(value).success,
    'Enter a valid email address, or leave it blank',
  );

/**
 * "Edit site contact" on the office job page (Matt, 7 Dec: editable
 * recipients). The supervisor changes after booking; the pickup emails from
 * then on go to the new person. All blank clears it, and the emails then go
 * to the customer's contacts ticked "Pickup emails".
 */
export const JobSiteContactUpdateSchema = z
  .object({
    siteContactName: z.string().trim().max(80, 'Keep the contact name under 80 characters'),
    siteContactMobile: SiteContactMobileSchema,
    siteContactEmail: SiteContactEmailSchema,
  })
  .meta({ id: 'JobSiteContactUpdate' });

export type JobSiteContactUpdate = z.infer<typeof JobSiteContactUpdateSchema>;

/**
 * M2.1 — what the create-job form collects.
 *
 * ── The account is an id; the address is typed ────────────────────────────
 * The account still comes from a picker — that field being free text is exactly
 * why leads used to arrive disguised as jobs. The address does not, because
 * there is no longer a Site record to pick from (Matt, 0:29).
 *
 * ⚠️ The SUBURB is still a chosen value, not typed. It carries the zone that
 * prices the job and the coordinate that plots it, and neither can be guessed
 * from free text — see `PlaceSchema`. Everything else about the address is
 * genuinely free text, because it is a house that did not exist last year.
 */
export const JobDraftSchema = z
  .object({
    accountId: ObjectIdSchema,

    /* ── The address ──────────────────────────────────────────────────── */
    siteName: z
      .string()
      .trim()
      .min(1, 'Name the place — drivers navigate by it')
      .max(120, 'Keep the site name under 120 characters'),
    lotNumber: z.string().trim().max(30, 'A lot number is at most 30 characters'),
    addressLine: z
      .string()
      .trim()
      .min(1, 'Enter the street address')
      .max(160, 'Keep the address under 160 characters'),
    /** From the suburb picker. Supplies suburb, postcode, zone and the pin. */
    placeId: z.string().trim().min(1, 'Choose the suburb from the list'),
    builderName: z.string().trim().max(120, 'Keep the builder name under 120 characters'),

    /* ── Getting a truck in ───────────────────────────────────────────── */
    accessNotes: z.string().trim().max(1000, 'Keep access notes under 1000 characters'),
    /**
     * Matt, 7 Dec: taken off both booking forms. Still accepted (and stored) so
     * an older client keeps working; the forms no longer send it.
     */
    gateHours: z.string().trim().max(120, 'Keep gate hours under 120 characters').default(''),
    /**
     * ⚠️ IGNORED since 7 Dec — the job takes the CUSTOMER's "Induction required"
     * setting (`Account.inductionRequired`). Still accepted so an older client
     * does not fail validation.
     */
    inductionRequired: z.boolean().default(false),
    craneAvailable: z.boolean(),
    siteContactName: z.string().trim().max(80, 'Keep the contact name under 80 characters'),
    siteContactMobile: SiteContactMobileSchema,
    siteContactEmail: SiteContactEmailSchema,
    /**
     * PO number or job reference — one field. See `Job.poNumber`.
     *
     * ⚠️ IGNORED when `purchaseOrderId` is set. The confirmed order's own number
     * wins, because that is the number the builder's accounts system matches on
     * and a typed one can disagree with it by a character.
     */
    poNumber: z.string().trim().max(60, 'A PO or job reference is at most 60 characters'),
    /**
     * M2.12 — the confirmed purchase order this pickup is being booked against.
     *
     * ── Why an id and not the figures off the order ────────────────────────
     * Because the area PRICES the job (M6.3), and a caller that could send its
     * own area could name its own price. The server resolves the order and takes
     * the area, the bag allowance and the PO number from the stored record —
     * the same reason `placeId` is sent rather than a zone.
     *
     * Null for a booking with no purchase order behind it, which is every
     * contractor and most phone bookings.
     */
    purchaseOrderId: ObjectIdSchema.nullable().default(null),
    readyDate: IsoDateSchema,
    serviceLevel: ServiceLevelSchema,
    /** A reference into the freight items — the server refuses one that is switched off. */
    freightItemId: FreightItemIdSchema,
    /**
     * How many of a SET-PRICE item — two hook bins (Matt, 6 Nov). Must be 1 on a
     * plasterboard item, which is priced on its m² or weight charge instead;
     * the server refuses anything else rather than store a count nothing uses.
     */
    itemQuantity: ItemQuantitySchema.default(1),
    /**
     * ⚠️ IGNORED when `purchaseOrderId` is set — see that field.
     *
     * Zero means "nobody has told us yet", which is the fixed-price builder's
     * normal case, not an area of nothing (`Job.expectedAreaM2`).
     */
    expectedAreaM2: z.number().nonnegative().max(100000, 'That looks too large — check the figure'),
    /**
     * The kg, where the freight item is priced per kg (Matt, 16 Nov: "m2 or kg
     * is entered depending on what that Freight Item calls for"). Null — or
     * left out — when it is not.
     */
    expectedWeightKg: z
      .number()
      .nonnegative()
      .max(1_000_000, 'That looks too large — check the figure')
      .nullable()
      .optional(),
    /** ⚠️ IGNORED when `purchaseOrderId` is set — the order states the allowance. */
    bagCount: z.number().int().nonnegative().max(200, 'That looks too many — check the figure'),
    notes: z.string().trim().max(2000, 'Keep notes under 2000 characters'),
  })
  .meta({ id: 'JobDraft' });

/**
 * M2.12 — a confirmed purchase order, as the booking form offers it.
 *
 * ── Why the form shows the figures it cannot change ───────────────────────
 * The area and the bag allowance are resolved server-side from this record, so
 * the form does not send them. It still has to SHOW them, because somebody
 * choosing an order needs to see that they are choosing 823.41 m² — a picker
 * that silently changed the price would be worse than one that asked.
 */
export const BookablePurchaseOrderSchema = z
  .object({
    id: ObjectIdSchema,
    poNumber: NonEmptyStringSchema,
    accountId: ObjectIdSchema,
    accountName: NonEmptyStringSchema,
    receivedAt: z.iso.datetime(),
    lotNumber: z.string().nullable(),
    addressLine: z.string().nullable(),
    suburb: z.string().nullable(),
    postcode: z.string().nullable(),
    /**
     * ⚠️ Null on a fixed-price order, and that is a REAL answer — the builder
     * genuinely does not state an area (Matt, 31:04). The form must say "fixed
     * price" rather than render a zero.
     */
    expectedAreaM2: z.number().nullable(),
    bagAllowance: z.number().int().nullable(),
    siteSupervisorName: z.string().nullable(),
    siteSupervisorMobile: z.string().nullable(),
    /**
     * The supervisor's portal login, so a job booked against this order can be
     * scoped to them (Matt, 33:57). Null where nobody was provisioned.
     */
    siteSupervisorUserId: ObjectIdSchema.nullable(),
    amountExGst: MoneySchema.nullable(),
    /**
     * The job already booked against this order, if there is one.
     *
     * Present rather than filtered out: *"PO-88214 is on job 61,412"* is the
     * answer somebody hunting for it needs. Hiding the row makes them think the
     * extraction failed and key the order in by hand.
     */
    usedByJobNumber: z.number().int().positive().nullable(),
  })
  .meta({ id: 'BookablePurchaseOrder' });

/**
 * The freight items a booking cannot offer for one account, suburb and date
 * (23 Nov) — the Single Rate items the customer's rate card has no price for
 * in that zone. The booking form leaves them out of its list, so only what can
 * be booked is shown.
 *
 * Empty when nothing is ruled out — including a zone with no prices at all,
 * which the price estimate already explains on the suburb. Multi Rate items are
 * never here: the zone's own figures always price them.
 */
export const UnofferedItemsSchema = z
  .object({ freightItemIds: z.array(FreightItemIdSchema) })
  .meta({ id: 'UnofferedItems' });
export type UnofferedItems = z.infer<typeof UnofferedItemsSchema>;

/**
 * M2.1 / M6.9 — the price shown BEFORE saving.
 *
 * "Estimated $356.80 ex GST — Sydney zone, $220 service + 855 m² × $0.16." That
 * figure is real: it is invoice 104071, reproduced to the cent.
 *
 * ⚠️ The frontend never computes this. Pricing is a three-dimensional,
 * effective-dated lookup with per-component overrides, and it must match
 * TransVirtual to the cent (Risk 1) — so it is resolved server-side and the UI
 * only renders the answer. A second implementation in the browser would be a
 * second thing to keep correct.
 */
export const PricePreviewLineSchema = z
  .object({
    code: ChargeCodeSchema,
    description: NonEmptyStringSchema,
    quantity: z.number(),
    unitRate: MoneySchema,
    amount: MoneySchema,
  })
  .meta({ id: 'PricePreviewLine' });

export const PricePreviewSchema = z
  .object({
    zoneId: ZoneSchema,
    /** The zone's name, resolved server-side. */
    zoneLabel: NonEmptyStringSchema,
    rateCardLabel: NonEmptyStringSchema,
    lines: z.array(PricePreviewLineSchema),
    subtotalExGst: MoneySchema,
    gst: MoneySchema,
    totalIncGst: MoneySchema,
    /** Set when the estimate is provisional — e.g. rates not yet effective. */
    caveat: z.string().nullable(),
    /**
     * True only when a figure the price needs is missing — the kg on a per-kg
     * pickup, or an m² that comes off the purchase order (1 Dec live QA). The
     * caveat is always worded, so the office form read every estimate as
     * "Estimate is incomplete". Defaults false for an older API.
     */
    incomplete: z.boolean().default(false),
    /**
     * Whether the area moves this price — true when the weight charge is m² ×
     * rate. False on a fixed weight charge or a hook bin, where the booking
     * forms stop asking for m² (Matt, 21 Oct).
     */
    areaPriced: z.boolean(),
    /** Whether the kg moves this price — a `per-kg` weight charge (16 Nov). The forms then ask for kg. */
    weightPriced: z.boolean().default(false),
    /**
     * Out of area, shown BEFORE booking (25 Nov). Null: inside a zone.
     *  • `outside` — the charge the booking will add. Already in `lines` and
     *    the totals, so the estimate is what the job will cost.
     *  • `unknown` — outside every zone, but the road distance could not be
     *    worked out; nothing is added, and the office adds it by hand.
     */
    outOfArea: z
      .discriminatedUnion('kind', [
        z.object({
          kind: z.literal('outside'),
          km: z.number().int().positive(),
          zoneLabel: z.string(),
          amountExGst: MoneySchema,
        }),
        z.object({ kind: z.literal('unknown'), zoneLabel: z.string() }),
      ])
      .nullable()
      .default(null),
  })
  .meta({ id: 'PricePreview' });

export type JobCharge = z.infer<typeof JobChargeSchema>;
export type JobEvent = z.infer<typeof JobEventSchema>;
export type JobPhoto = z.infer<typeof JobPhotoSchema>;
export type JobDocument = z.infer<typeof JobDocumentSchema>;
export type JobComment = z.infer<typeof JobCommentSchema>;
export type JobCommentDraft = z.infer<typeof JobCommentDraftSchema>;

/**
 * An extra the OFFICE adds to a job (M6.5).
 *
 * ── Why this exists ───────────────────────────────────────────────────────
 * Every other charge on a job is raised by something that happened: a driver
 * reports contamination, a futile is confirmed, bags run over the order. The
 * settings screen has always let the office configure a price list, and the
 * dialog there says *"a charge created here is one the office applies to a
 * job"* — but nothing could apply one. A charge like an out-of-area fee had a
 * price, a code and no way of ever reaching an invoice.
 *
 * `code` is a type on the Settings list — a built-in or one the office added
 * (27 Nov). The API refuses a code that is not on the list, one that is
 * switched off, and the ones only a driver's report or the system raises.
 */
export const JobChargeDraftSchema = z
  .object({
    code: ChargeCodeSchema,
    /**
     * How many. `2 bags at $30 each, equalling $60` is the line Matt asked for,
     * and it is the only way a fixed charge varies.
     *
     * ⚠️ Ignored for a percentage charge, which is a proportion of the job and
     * has nothing to multiply.
     */
    quantity: z.number().int().positive('At least one').max(999, 'That is too many').default(1),
    /** Why it was added. Read by whoever approves it, and by the customer. */
    note: z.string().trim().max(500, 'Keep the note under 500 characters').optional(),
  })
  .meta({ id: 'JobChargeDraft' });

export type JobChargeDraft = z.infer<typeof JobChargeDraftSchema>;

/**
 * What adding a charge on the job page did (30 Nov live check): the charge, and
 * the invoice it went on, so the office is told where the money went.
 *
 * A charge that needs no approval, on a job whose invoice is still waiting,
 * goes onto that invoice there and then — it used to sit on the job only, and
 * the customer could be sent an invoice without it.
 */
export const JobChargeAddedSchema = JobChargeSchema.extend({
  /**
   * The invoice the charge went on straight away. Null when it went on none:
   * it needs approval first (it is billed when approved), the job is not
   * finished, or the job has no invoice yet.
   *
   * Defaulted so a console updated before the API still parses.
   */
  billedOn: z
    .object({
      id: ObjectIdSchema,
      /** As the customer's PDF names it — "PGE-104238". */
      label: z.string(),
      /** `additional-charges`: the job's first invoice had already gone out. */
      kind: z.enum(['base', 'additional-charges']),
      /** Raised for this charge, rather than an invoice it joined. */
      created: z.boolean(),
      /** Waiting for a purchase order, rather than for the office to approve it. */
      awaitingPo: z.boolean(),
    })
    .nullable()
    .default(null),
}).meta({ id: 'JobChargeAdded' });

export type JobChargeAdded = z.infer<typeof JobChargeAddedSchema>;

/* ── Changing a charge on the job card (Matt, 27 Nov) ────────────────────── */

/**
 * Charges MEASURED rather than counted — km by road, minutes on site. Their
 * quantity may carry two decimals; every other charge is a whole count.
 */
export const MEASURED_CHARGE_CODES: ReadonlySet<ChargeCode> = new Set<BuiltInChargeCode>([
  'out-of-area',
  'extra-load-time',
]);

/** The most of a counted charge — the same ceiling "Add charge" has. */
export const MAX_COUNTED_CHARGE_QUANTITY = 999;
/** The most km or minutes on one charge. */
export const MAX_MEASURED_CHARGE_QUANTITY = 9999;

/**
 * What is wrong with a new quantity for a charge of this code, or null.
 *
 * One rule for the dialog and the API: the server refuses exactly what the
 * screen warns about, in the same words.
 */
export function chargeQuantityProblem(code: ChargeCode, quantity: number): string | null {
  if (!Number.isFinite(quantity)) return 'Enter the new quantity';
  if (quantity <= 0) return 'More than 0 — to take the charge off, use Delete';
  if (MEASURED_CHARGE_CODES.has(code)) {
    if (quantity > MAX_MEASURED_CHARGE_QUANTITY) return 'Check the figure — at most 9,999';
    if (Math.abs(quantity * 100 - Math.round(quantity * 100)) > 1e-6) {
      return 'At most two decimals';
    }
    return null;
  }
  if (!Number.isInteger(quantity)) return 'A whole number — this charge is counted';
  if (quantity > MAX_COUNTED_CHARGE_QUANTITY) return 'That is too many — at most 999';
  return null;
}

/** Why — required on every change, kept on the job's timeline and the invoice's trail. */
const ChargeChangeReasonSchema = z
  .string({ error: 'Say why — it is kept with the change' })
  .trim()
  .min(3, 'Say why — it is kept with the change')
  .max(300, 'Keep the reason under 300 characters');

/**
 * The charge as the person saw it when they opened it. A change somebody else
 * made in the meantime is refused rather than silently written over.
 */
const SeenChargeSchema = z.object({
  quantity: z.number(),
  amount: MoneySchema,
});

/**
 * A new quantity for a charge, or — leaving `quantity` out — a percentage
 * charge re-worked from the job's price. The code-specific limits are
 * `chargeQuantityProblem`'s, applied by the service once it knows the charge.
 */
export const JobChargeChangeSchema = z
  .object({
    quantity: z
      .number({ error: 'Enter the new quantity' })
      .positive('More than 0 — to take the charge off, use Delete')
      .max(MAX_MEASURED_CHARGE_QUANTITY, 'Check the figure — at most 9,999')
      .optional(),
    reason: ChargeChangeReasonSchema,
    was: SeenChargeSchema,
  })
  .meta({ id: 'JobChargeChange' });
export type JobChargeChange = z.infer<typeof JobChargeChangeSchema>;

/** Taking a charge off a job. */
export const JobChargeRemoveSchema = z
  .object({
    reason: ChargeChangeReasonSchema,
    was: SeenChargeSchema,
  })
  .meta({ id: 'JobChargeRemove' });
export type JobChargeRemove = z.infer<typeof JobChargeRemoveSchema>;

const ChargeFiguresSchema = z.object({
  quantity: z.number(),
  unitRate: MoneySchema,
  amount: MoneySchema,
});

/** What a change or a removal did — enough for the toast to say it plainly. */
export const JobChargeChangeResultSchema = z
  .object({
    jobNumber: z.number().int(),
    description: z.string(),
    before: ChargeFiguresSchema,
    /** Null when the charge was taken off. */
    after: ChargeFiguresSchema.nullable(),
    /** The unsent invoice that was brought up to date with it, e.g. "PGE-104103". */
    invoiceLabel: z.string().nullable(),
  })
  .meta({ id: 'JobChargeChangeResult' });
export type JobChargeChangeResult = z.infer<typeof JobChargeChangeResultSchema>;

export type JobListItem = z.infer<typeof JobListItemSchema>;
export type Job = z.infer<typeof JobSchema>;
export type JobCompliance = z.infer<typeof JobComplianceSchema>;
export type JobPreStartRecord = z.infer<typeof JobPreStartRecordSchema>;
export type JobRiskAssessmentRecord = z.infer<typeof JobRiskAssessmentRecordSchema>;
export type JobDraft = z.infer<typeof JobDraftSchema>;
export type BookablePurchaseOrder = z.infer<typeof BookablePurchaseOrderSchema>;
export type PricePreviewLine = z.infer<typeof PricePreviewLineSchema>;
export type PricePreview = z.infer<typeof PricePreviewSchema>;
