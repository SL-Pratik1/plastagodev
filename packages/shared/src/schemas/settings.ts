import * as z from 'zod';
import {
  IsoDateSchema,
  IsoDateTimeSchema,
  MoneySchema,
  NonEmptyStringSchema,
  NonNegativeMoneySchema,
  ObjectIdSchema,
} from './primitives.js';
import {
  FreightItemIdSchema,
  FreightItemPriceSchema,
  FreightItemSchema,
  XeroAccountCodeSchema,
  XeroItemCodeSchema,
} from './freight-items.js';
import { BrandIdSchema, RateCardIdSchema, ZoneSchema, ZoneSlugSchema } from './party.js';

/**
 * Settings (W3), plus brands (M1.1), rate cards (M6) and invoice branding (M7.5).
 *
 * ── Editable versus displayed ─────────────────────────────────────────────
 * Some of what belongs on a settings screen is NOT a setting, and pretending
 * otherwise would be worse than leaving it out:
 *
 *  • **Rate schedules are effective-dated** (M6.2): pricing a job always uses the
 *    rates in force on that job's date, so "editing" a rate means issuing a new
 *    schedule, never overwriting the old one. The UI reflects that.
 *
 * The client's answer to the rest of that category was to drop it: read-only
 * facts earn no screen space. See the note where `general` used to be.
 *
 * ── The invoice-template trap ─────────────────────────────────────────────
 * Scope Call 1: **branding and content control are IN** (logo, colours, company
 * details, terms, bank details, footer, visible columns). **Template resolution
 * simplifies to per-customer assignment** — Matt: *"I don't need this level of
 * granularity."* Layout authoring is a pending decision (Risk 5), so this
 * contract has no concept of a layout, band or expression. That absence is the
 * design.
 */

/* ── Zone rates, which belong to a rate card (M6) ─────────────────────────── */

/**
 * How a zone line prices the job's second charge.
 *
 * Matt, 21 Oct: *"it's still a two-part charge"* — a service fee, then a weight
 * charge. `per-m2` is the expected area × the rate, as before. `fixed` is a set
 * amount that ignores the area, which is how Wisdom are charged ($190 + $112).
 */
/*
 * `per-kg` (Matt, 16 Nov: "By KG — EG Sydney: $220 + $0.16/kg") is the kg
 * typed on the job × the rate. Like m², the invoice waits until it is entered;
 * a share of a truck's weighed load is never billed.
 */
export const WEIGHT_CHARGE_KINDS = ['per-m2', 'fixed', 'per-kg'] as const;
export const WeightChargeKindSchema = z.enum(WEIGHT_CHARGE_KINDS).meta({ id: 'WeightChargeKind' });
export type WeightChargeKind = z.infer<typeof WeightChargeKindSchema>;

/**
 * A Multi Rate freight item's OWN figures in one zone (Matt, 16 Nov: "Each
 * Multi Rate Freight Item should have its own Service Charge based on Zone
 * [and] Weight Charge based on Zone"). An item with none is priced on the
 * zone's standard figures — the row's own `serviceCharge`, `ratePerM2` and
 * weight charge — exactly as every Multi Rate item was before.
 */
export const FreightItemRateSchema = z
  .object({
    freightItemId: FreightItemIdSchema,
    serviceCharge: MoneySchema,
    weightChargeKind: WeightChargeKindSchema,
    ratePerM2: MoneySchema,
    /** The rate per kg, on a `per-kg` charge (16 Nov). Zero otherwise. */
    ratePerKg: MoneySchema.default('0.00'),
    fixedWeightCharge: MoneySchema.nullable(),
  })
  .meta({ id: 'FreightItemRate' });
export type FreightItemRate = z.infer<typeof FreightItemRateSchema>;

export const ZoneRateSchema = z
  .object({
    zoneId: ZoneSchema,
    /** The zone's name, so a rate table renders without holding a zone map. */
    zoneLabel: NonEmptyStringSchema,
    /*
     * Deliberately permissive, unlike `ZoneRateInput` below.
     *
     * This is a RESPONSE shape. Tightening it would mean one bad stored row
     * fails the whole settings payload and blanks the screen, which is exactly
     * how a single malformed record can hide everything else. The refusal
     * belongs on the way in, where somebody can still be told about it.
     */
    serviceCharge: MoneySchema,
    ratePerM2: MoneySchema,
    /** The rate per kg, on a `per-kg` line (16 Nov). Zero otherwise. */
    ratePerKg: MoneySchema.default('0.00'),
    /** Whether the second charge is m² × `ratePerM2` or the flat `fixedWeightCharge`. */
    weightChargeKind: WeightChargeKindSchema,
    fixedWeightCharge: MoneySchema.nullable(),
    /**
     * Each set-price freight item's price in this zone — a hook bin, say
     * (Matt, 21 Oct; any item since 2 Nov). An item missing here is not
     * offered on this card in this zone.
     */
    itemPrices: z.array(FreightItemPriceSchema),
    /**
     * Multi Rate items with their own figures in this zone (16 Nov). An item
     * missing here is priced on the zone's standard figures above.
     */
    itemRates: z.array(FreightItemRateSchema).default([]),
  })
  .meta({ id: 'ZoneRate' });

/**
 * One effective-dated version of a card's rates (M6.2).
 *
 * ── Why the SCHEDULE is the versioned thing, not the card ─────────────────
 * A rate card is a commercial relationship — "Clarendon & Domaine" — and it
 * does not end when its prices change. What changes is the schedule of rates
 * under it. So a card has many schedules, exactly one of which is in force on
 * any given date, and a job is priced by the schedule covering ITS date.
 *
 * `effectiveTo` empty means open-ended, which is the normal case: a schedule
 * applies until a later one supersedes it. Issuing a new schedule closes the
 * previous one the day before the new one starts, so the windows tile the
 * calendar with no gap and no overlap.
 */
export const RateScheduleSchema = z
  .object({
    effectiveFrom: IsoDateSchema,
    /** Empty means open-ended — in force until something supersedes it. */
    effectiveTo: z.string(),
    zones: z.array(ZoneRateSchema),
  })
  .meta({ id: 'RateSchedule' });

/**
 * The rates as applied to one job, frozen at the moment it was priced (M6.2).
 *
 * ⚠️ This is what makes effective dating safe rather than merely stored. A
 * reprint, a credit note or a reissue reads THIS, and never asks the rate
 * tables again — so a schedule issued next March cannot move a figure on an
 * invoice the customer has already paid, even if the schedule that priced it
 * were later corrected or deleted.
 */
export const AppliedRateSchema = z
  .object({
    rateCardId: RateCardIdSchema,
    /** The card's name as it read when the job was priced. */
    rateCardLabel: NonEmptyStringSchema,
    zoneId: ZoneSchema,
    /**
     * The zone's name as it read when the job was priced.
     *
     * ⚠️ Frozen text, exactly like `rateCardLabel` above, and NOT re-resolved
     * from `zoneId`. Renaming a zone must never rewrite the description on an
     * invoice the customer has already paid.
     */
    zoneLabel: NonEmptyStringSchema,
    /** Which schedule priced it, so a dispute can be traced to a decision. */
    scheduleFrom: IsoDateSchema,
    serviceCharge: MoneySchema,
    ratePerM2: MoneySchema,
    /**
     * What priced the second charge: m² × rate, the card's fixed weight
     * charge, or a set-price freight item. `weightCharge` is that flat amount,
     * and null for `per-m2`. `hook-bin` is on jobs priced before 3 Nov, when
     * hook bins were the only set-price items.
     */
    weightChargeKind: z.enum(['per-m2', 'fixed', 'hook-bin', 'set-price', 'per-kg']),
    /** On `per-kg` (16 Nov), the rate per kg the job was priced at. */
    weightCharge: MoneySchema.nullable(),
  })
  .meta({ id: 'AppliedRate' });

/*
 * There is no `GeneralSettingsSchema`, and the settings payload has no
 * `general` block.
 *
 * It carried six values and the client wanted none of them on screen. Timezone,
 * data region and the retention floor were constants dressed as settings; the
 * zone list duplicated `pricing.rateCards`; and the two number sequences are
 * counters nobody may type. That left `slaBusinessDays` alone.
 *
 * ⚠️ `slaBusinessDays` and both sequences still EXIST — they are stored on the
 * settings singleton and are load-bearing:
 *
 *  • the SLA is every job's target date (M2.4a), read through
 *    `settingsRepository.slaBusinessDays()`
 *  • the sequences number every job and invoice (M1.4), taken through
 *    `settingsRepository.takeNextNumber()`
 *
 * What was removed is the *settings surface* over them — the read block, the
 * `PUT /settings/general` route and the screen. Changing the SLA is now a seed
 * or a migration, which is the trade the client accepted.
 */

/*
 * ── There is no notification-rules block, and no integrations block ────────
 *
 * Both were settings SURFACES over things that were configured elsewhere, and
 * neither was ever read:
 *
 *  • The per-event SMS/email matrix was never consulted by the sender.
 *    `outboundService` chooses a channel from the RECIPIENT's own
 *    `notifyByEmail` / `notifyBySms` (M8.4), which is the preference that
 *    actually belongs to a person rather than to the platform. A second,
 *    platform-wide switch that silently did nothing was worse than no switch.
 *  • The integrations board reported connection state for six services whose
 *    credentials live in the environment. It could not configure any of them,
 *    and its "test connection" button recorded an outcome rather than
 *    performing a check.
 *
 * ⚠️ The notification CENTRE (the bell, `notifications` + `outboundmessages`)
 * and all outbound email and SMS are untouched and still live — they are a
 * different domain entirely. Only the dead settings block is gone.
 *
 * Driver credential types went the same way. Driver licences, tickets and their
 * expiry tracking are still on the driver profile (`DriverCredentialSchema` in
 * `fleet.ts`); what was removed is the per-type reminder-lead-time register,
 * which nothing read.
 */

/* ── Pricing (M6) ─────────────────────────────────────────────────────────── */

/**
 * One additional charge priced differently on one card (Matt, 16 Nov:
 * "Additional Charges need to be on the rate card so they can be different
 * for different customers"). A charge with no row here costs its standard
 * price. `value` is read the same way as the standard: dollars for a fixed
 * charge, the percentage for a percentage one.
 */
export const RateCardServicePriceSchema = z
  .object({ code: NonEmptyStringSchema, value: MoneySchema })
  .meta({ id: 'RateCardServicePrice' });

export const RateCardSummarySchema = z
  .object({
    id: RateCardIdSchema,
    label: NonEmptyStringSchema,
    /**
     * The card every other card falls back to when it has no rate for a zone —
     * and the one card that can never be deleted (5 Nov: a flag on the record,
     * where it used to be the card whose id was `default`).
     */
    isDefault: z.boolean().default(false),
    accountCount: z.number().int().nonnegative(),
    /** M6.2 — rates are versioned; a job is priced by the date it ran. */
    effectiveFrom: z.string(),
    effectiveTo: z.string(),
    /**
     * The schedule in force TODAY, flattened for the screens that only want
     * current prices — the quote header, the customer detail page.
     *
     * Empty where a card has no schedule covering today, which is a real state
     * worth showing rather than hiding: a card whose only schedule starts next
     * month prices nothing until then, and falls back to `default`.
     */
    zones: z.array(ZoneRateSchema),
    /** Every schedule, newest first — the history the office audits against. */
    schedules: z.array(RateScheduleSchema),
    /**
     * Whether this card may be deleted. False for `default`, which is the
     * fallback every other card relies on, and for any card an account names.
     *
     * Computed by the server rather than inferred by the browser: the account
     * count is only part of it, and a UI that guessed would offer a delete that
     * comes back 409.
     */
    deletable: z.boolean(),
    /** This card's own prices for additional charges (16 Nov); the rest cost the standard. */
    servicePrices: z.array(RateCardServicePriceSchema).default([]),
  })
  .meta({ id: 'RateCardSummary' });

/* ── Writing rates (M6.1, M6.2) ───────────────────────────────────────────── */

/**
 * One zone's prices, as typed into the schedule form.
 *
 * ⚠️ `ratePerM2` carries FOUR decimal places, not two. It is a rate, not an
 * amount: rounding $0.1625 to $0.16 before multiplying by 823.41 m² loses real
 * money on every large job, and a month of them adds up to a reconciliation
 * nobody can explain.
 */
export const ZoneRateInputSchema = z
  .object({
    zoneId: ZoneSchema,
    /*
     * ⚠️ Non-negative. `MoneySchema` permits a leading minus, and a schedule
     * issued with `serviceCharge: "-220.00"` saved cleanly with a 201 — every
     * job priced on that card from its start date would then bill the customer
     * minus two hundred dollars. Nothing in v1 credits anybody (see
     * `XeroSyncState`), and because rates are effective-dated it would price
     * silently until somebody read an invoice.
     *
     * Zero stays legal: a card that charges no call-out is a real arrangement.
     */
    serviceCharge: NonNegativeMoneySchema,
    ratePerM2: NonNegativeMoneySchema,
    /** Used when `weightChargeKind` is `per-kg` (16 Nov); zero otherwise. */
    ratePerKg: NonNegativeMoneySchema.optional(),
    /*
     * Defaulted so a caller written before fixed pricing still issues a
     * per-m² schedule exactly as it did.
     */
    weightChargeKind: WeightChargeKindSchema.default('per-m2'),
    /** Required when `weightChargeKind` is `fixed`; ignored otherwise. */
    fixedWeightCharge: NonNegativeMoneySchema.nullable().default(null),
    /**
     * Set-price freight items offered in this zone, with their price. An item
     * left out — or at $0.00 — is not offered on this card here.
     */
    itemPrices: z
      .array(
        z.object({
          freightItemId: FreightItemIdSchema,
          price: NonNegativeMoneySchema,
        }),
      )
      .max(100)
      .default([]),
    /**
     * Multi Rate items with their own service and weight charge in this zone
     * (Matt, 16 Nov). An item left out is priced on this zone's standard.
     */
    itemRates: z
      .array(
        z.object({
          freightItemId: FreightItemIdSchema,
          serviceCharge: NonNegativeMoneySchema,
          weightChargeKind: WeightChargeKindSchema.default('per-m2'),
          ratePerM2: NonNegativeMoneySchema.default('0.00'),
          ratePerKg: NonNegativeMoneySchema.optional(),
          fixedWeightCharge: NonNegativeMoneySchema.nullable().default(null),
        }),
      )
      .max(100)
      .default([]),
  })
  .superRefine((rate, ctx) => {
    const rated = new Set<string>();
    rate.itemRates.forEach((itemRate, index) => {
      if (rated.has(itemRate.freightItemId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['itemRates', index, 'freightItemId'],
          message: 'That freight item has two prices in this zone',
        });
      }
      rated.add(itemRate.freightItemId);
      if (itemRate.weightChargeKind === 'fixed' && itemRate.fixedWeightCharge === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['itemRates', index, 'fixedWeightCharge'],
          message: 'Enter the fixed weight charge for this item',
        });
      }
    });
    const seen = new Set<string>();
    rate.itemPrices.forEach((itemPrice, index) => {
      if (seen.has(itemPrice.freightItemId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['itemPrices', index, 'freightItemId'],
          message: 'That freight item is priced twice in this zone',
        });
      }
      seen.add(itemPrice.freightItemId);
    });
    if (rate.weightChargeKind === 'fixed' && rate.fixedWeightCharge === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['fixedWeightCharge'],
        message: 'Enter the fixed weight charge for this zone',
      });
    }
  })
  .meta({ id: 'ZoneRateInput' });

/**
 * The zone rates on one schedule, as far as a schema can check them.
 *
 * A schedule missing a zone is not a half-finished schedule — it is a card that
 * silently falls back to `default` for that zone, which is how a builder ends
 * up invoiced at somebody else's rate.
 *
 * ── What moved, and why ───────────────────────────────────────────────────
 * This used to assert `.length(ZONES.length)` and that every member of `ZONES`
 * appeared. Neither is expressible now: the zone list is a collection, and a
 * contract package must not read one.
 *
 * ⚠️ COMPLETENESS IS STILL ENFORCED — it moved to
 * `settingsService.assertPricesEveryZone`, which checks the array against the
 * zones that actually exist and answers with a 422 naming each missing one.
 * That is a stronger check than this ever was: the old one counted to three and
 * would have passed a schedule pricing Sydney three times.
 */
const ZoneRatesSchema = z
  .array(ZoneRateInputSchema)
  .min(1, 'Price at least one zone')
  .refine((rates) => new Set(rates.map((rate) => rate.zoneId)).size === rates.length, {
    message: 'Each zone may appear only once',
  });

/**
 * A brand-new card, with its opening schedule. The server gives it a Mongo id
 * (5 Nov) — there is no id to type, and none to derive from the name.
 */
export const RateCardCreateSchema = z
  .object({
    /*
     * Worded, because unlabelled Zod answers an empty name with "Too small:
     * expected string to have >=1 characters" — raw validator output on a
     * screen whose other messages are written for the office.
     */
    label: z
      .string()
      .trim()
      .min(1, 'Name the rate card — the office picks it by this on a customer')
      .max(80, 'Keep the name under 80 characters'),
    effectiveFrom: IsoDateSchema,
    zones: ZoneRatesSchema,
  })
  .meta({ id: 'RateCardCreate' });

/**
 * A new schedule on an existing card — the ONLY way rates change (M6.2).
 *
 * There is deliberately no "update this schedule's prices" route. Editing a
 * rate in place would reprice every job already priced by it, and invoice
 * correctness is the highest-rated risk in the project.
 */
export const RateScheduleCreateSchema = z
  .object({
    effectiveFrom: IsoDateSchema,
    zones: ZoneRatesSchema,
  })
  .meta({ id: 'RateScheduleCreate' });

/** Renaming a card. Its rates are not reachable from here, by design. */
export const RateCardUpdateSchema = z
  .object({ label: NonEmptyStringSchema.max(80) })
  .meta({ id: 'RateCardUpdate' });

/**
 * A card's additional-charge prices, all at once (Matt, 16 Nov). `value: null`
 * — or a charge left out — means the standard price.
 */
export const RateCardServicePricesWriteSchema = z
  .object({
    prices: z
      .array(
        z.object({
          code: z.string().trim().min(1, 'A charge needs a code').max(40),
          value: MoneySchema.nullable(),
        }),
      )
      .max(100, 'That is more charges than exist'),
  })
  .meta({ id: 'RateCardServicePricesWrite' });

/** M6.5 — the chargeable extras, fixed and percentage. */
export const AdditionalServiceSettingSchema = z
  .object({
    code: NonEmptyStringSchema,
    label: NonEmptyStringSchema,
    kind: z.enum(['fixed', 'percentage']),
    /** A decimal string for fixed; a percentage figure for percentage. */
    value: NonEmptyStringSchema,
    requiresApproval: z.boolean(),
    driverRaisable: z.boolean(),
    /** Extra Load Time is `system` — hence *Created By: System* in the queue. */
    systemGenerated: z.boolean(),
    /** Xero (Matt, 16 Nov): the ledger account and item code its lines go with. */
    xeroAccountCode: z.string().nullable().default(null),
    xeroItemCode: z.string().nullable().default(null),
    /**
     * Whether this charge may be deleted (M6.5).
     *
     * False for the types the application looks up BY NAME — see
     * `SYSTEM_CHARGE_TYPES` — and, since 27 Nov, for any type already raised
     * on a job: its invoices name it, so it is switched off instead.
     */
    deletable: z.boolean(),
    /*
     * ── Worked out by the server (27 Nov) ─────────────────────────────────
     * So the screen never offers what the API would refuse. Defaulted so a
     * console updated before the API still parses the settings.
     */
    /** Switched on. Off: not offered on Add charge; charges already raised are untouched. */
    active: z.boolean().default(true),
    /** Whether the office may switch it off — false for the built-ins the system relies on. */
    canSwitchOff: z.boolean().default(true),
    /** "Needs approval" fixed on: the driver's and the system's charges always go to Approvals. */
    approvalLocked: z.boolean().default(false),
    /**
     * Offered on "Add charge" (the job's and the invoice's). False while
     * switched off, and for the types only a driver's report or the system raises.
     */
    addable: z.boolean().default(true),
    /** What the system does with this built-in, in the office's words. Null on the office's own types. */
    systemNote: z.string().nullable().default(null),
  })
  .meta({ id: 'AdditionalServiceSetting' });

/**
 * The built-in charge types some piece of code reaches for by name (27 Nov),
 * and so what the office may and may not do to each. Everything else on the
 * list — the fuel levies included — is an ordinary type: renamed, switched
 * off, or deleted while no job uses it.
 *
 *  • `canSwitchOff` — false where the system raises or prices it and would
 *    fail (or bill nothing) without it.
 *  • `alwaysNeedsApproval` — the driver's and the system's raises are ALWAYS
 *    pending (driver.repository), whatever the setting said; the tick is
 *    shown fixed on rather than as a box that changes nothing.
 *  • `addedByHand` — offered on "Add charge". Contamination and a futile
 *    pickup come with the driver's photos and a review; extra bags and extra
 *    load time are worked out by the system.
 *
 * None of these can be deleted: each is looked up by its code.
 */
export const SYSTEM_CHARGE_TYPES = {
  'recycling-bags': {
    canSwitchOff: false,
    alwaysNeedsApproval: false,
    addedByHand: true,
    note: 'Every booking prices its recycling bags from this charge, so it is always on.',
  },
  'extra-bags': {
    canSwitchOff: false,
    alwaysNeedsApproval: true,
    addedByHand: false,
    note: 'Added by the system when the driver counts more bags than the order allowed. It always goes to Approvals, and the customer is emailed once it is approved.',
  },
  contamination: {
    canSwitchOff: false,
    alwaysNeedsApproval: true,
    addedByHand: false,
    note: 'Raised by the driver from the phone, with photos. It always goes to Approvals, and the customer is emailed once it is approved.',
  },
  'futile-pickup': {
    canSwitchOff: false,
    alwaysNeedsApproval: true,
    addedByHand: false,
    note: 'Raised when the driver reports a futile pickup. It always goes to Approvals, and a futile job is billed only this fee.',
  },
  'out-of-area': {
    canSwitchOff: true,
    alwaysNeedsApproval: false,
    addedByHand: true,
    note: 'Bookings outside your zones add it automatically, per km by road. Switched off, they stop adding it.',
  },
  'extra-load-time': {
    canSwitchOff: false,
    alwaysNeedsApproval: false,
    addedByHand: false,
    note: 'Kept for time on site. Nothing bills it yet.',
  },
} as const satisfies Record<
  string,
  { canSwitchOff: boolean; alwaysNeedsApproval: boolean; addedByHand: boolean; note: string }
>;
export type SystemChargeCode = keyof typeof SYSTEM_CHARGE_TYPES;

export function systemChargeType(
  code: string,
): (typeof SYSTEM_CHARGE_TYPES)[SystemChargeCode] | null {
  return Object.prototype.hasOwnProperty.call(SYSTEM_CHARGE_TYPES, code)
    ? SYSTEM_CHARGE_TYPES[code as SystemChargeCode]
    : null;
}

/**
 * The built-ins "Add charge" in Settings can put back when one is missing
 * from the list — a database seeded before one existed. Extra load time is
 * left out: nothing bills it, and the list hides it.
 */
export const RESTORABLE_SYSTEM_CHARGE_CODES = [
  'recycling-bags',
  'extra-bags',
  'contamination',
  'futile-pickup',
  'out-of-area',
] as const satisfies readonly SystemChargeCode[];

/**
 * The charges the code reaches for by literal code, and so may never be
 * deleted.
 *
 * ⚠️ Each of these is looked up by name somewhere that would throw without it:
 *
 *  • `recycling-bags`  — priced into every quote (`pricingService.quote`)
 *  • `futile-pickup`   — raised when the office confirms a futile (M2.6)
 *  • `contamination`   — raised by a driver at the fence (M4.6)
 *  • `extra-bags`      — derived from bag count over the order's allowance
 *  • `extra-load-time` — derived from on-site duration
 *
 * Repricing them is exactly what the settings screen is for. Removing them is
 * a code change, so the API refuses it rather than letting an administrator
 * discover it through a 500 on a driver's phone.
 */
export const PROTECTED_SERVICE_CODES = [
  'recycling-bags',
  'futile-pickup',
  'contamination',
  'extra-bags',
  'extra-load-time',
] as const;

/**
 * A charge type's code, as it appears in a URL.
 *
 * Slug-shaped for the same reason a rate card id is: it is an identifier the
 * driver app and the invoice both carry, not a display string. Nobody types
 * one any more (27 Nov): the server makes `custom-…` from the name.
 */
export const ServiceCodeSchema = z
  .string()
  .trim()
  .min(1, 'A charge needs a code')
  .max(40, 'Keep the code short')
  .regex(/^[a-z0-9][a-z0-9-]*$/, 'Lowercase letters, digits and hyphens only')
  .meta({ id: 'ServiceCode' });

/**
 * The editable half of a charge.
 *
 * `kind` is absent on purpose: switching a $90 fixed charge into a 90%
 * percentage would silently reprice every future job by a factor of thousands.
 * Changing kind means retiring the charge and adding a new one, which is a
 * decision somebody has to make deliberately.
 */
export const AdditionalServiceUpdateSchema = z
  .object({
    /** Unique on the list, whatever the case (27 Nov) — the API answers 409 on a clash. */
    label: z
      .string({ error: 'Give the charge a name — it prints on the invoice' })
      .trim()
      .min(1, 'Give the charge a name — it prints on the invoice')
      .max(80, 'Keep the name to 80 characters'),
    /** Never negative: a charge that pays the customer is a credit note in Xero. */
    value: z
      .string({ error: 'Enter the price' })
      .trim()
      .regex(/^\d+(\.\d{1,4})?$/, 'Enter an amount like 90.00, or a percentage like 7.5'),
    requiresApproval: z.boolean({ error: 'Say whether it needs approval' }),
    /** Xero (Matt, 16 Nov). Left out: unchanged. Blank: none. */
    xeroAccountCode: XeroAccountCodeSchema.nullable().optional(),
    xeroItemCode: XeroItemCodeSchema.nullable().optional(),
  })
  .meta({ id: 'AdditionalServiceUpdate' });

/*
 * ── `driverRaisable` is no longer writable, and the control is gone ────────
 *
 * ⚠️ It was a checkbox over a value NOTHING read. The driver app offers a fixed
 * set of screens — report contamination, report futile — and decides what to
 * show from those screens existing, never from this flag. So ticking it changed
 * a database column and nothing else, while promising an administrator they had
 * just put a button on a driver's phone.
 *
 * The FIELD survives on the model and in the read contract: the seed sets it,
 * and removing a stored value is a migration rather than a schema edit. What is
 * gone is the ability to change it and the screen that offered to.
 */

/**
 * A new charge type (27 Nov: the office's own — "Skip hire", "Admin fee").
 *
 * `code` is LEFT OUT for one of the office's own: the server makes it from the
 * name, and it never changes when the type is renamed. It is given only to
 * put back a built-in the system relies on that is missing from the list.
 */
export const AdditionalServiceCreateSchema = AdditionalServiceUpdateSchema.extend({
  code: z
    .enum(RESTORABLE_SYSTEM_CHARGE_CODES, {
      error: 'Only a built-in charge can be put back — add your own with just a name',
    })
    .optional(),
  kind: z.enum(['fixed', 'percentage'], { error: 'Choose how it is charged' }),
})
  /*
   * `systemGenerated` is NOT settable. It means "derived by the application
   * from data the driver captured", which is a property of code that exists,
   * not a flag: ticking it on a hand-made charge would put *Created By: System*
   * on the approvals queue next to something a person invented.
   */
  .meta({ id: 'AdditionalServiceCreate' });

/** Switching a charge type on or off (27 Nov). */
export const AdditionalServiceActiveSchema = z
  .object({ active: z.boolean({ error: 'Say whether the charge is on or off' }) })
  .meta({ id: 'AdditionalServiceActive' });

/**
 * M7.5 — asking for somewhere to put the invoice logo.
 *
 * ── Why the bytes do not come through this API ────────────────────────────
 * The browser PUTs them straight to storage against a presigned URL, the same
 * way a driver's photos and a lead's attachments already do. Routing a logo
 * through Node would mean a body parser sized for images on every request this
 * service handles, to save one round trip on something done once a year.
 */
export const LogoUploadRequestSchema = z
  .object({
    /**
     * ⚠️ Raster or SVG both refused except for the three below.
     *
     * The renderer draws with `pdf-lib`, which embeds PNG and JPEG and nothing
     * else. Accepting an SVG here would store a file that silently fails to
     * appear on every invoice afterwards — the fallback is the company name in
     * text, so nobody would see an error, just a missing logo.
     */
    contentType: z.enum(['image/png', 'image/jpeg', 'image/jpg']),
    /**
     * Capped at 2 MB. A logo is a letterhead mark a few hundred pixels wide;
     * anything larger is a photograph somebody has picked by mistake, and it
     * would be embedded in every invoice PDF the business ever sends.
     */
    contentLength: z
      .number()
      .int()
      .positive()
      .max(2 * 1024 * 1024, 'A logo must be 2 MB or smaller'),
  })
  .meta({ id: 'LogoUploadRequest' });

export type LogoUploadRequest = z.infer<typeof LogoUploadRequestSchema>;

/**
 * M7.5 — a rendered sample of one invoice template.
 *
 * ⚠️ Drawn from INVENTED figures, never from a real invoice. A preview that
 * pulled the most recent invoice would put one customer's job, address and
 * amounts on screen for whoever happened to be editing a template.
 *
 * The URL is short-lived, like every other storage link.
 */
export const TemplatePreviewSchema = z
  .object({
    url: NonEmptyStringSchema,
    fileName: NonEmptyStringSchema,
  })
  .meta({ id: 'TemplatePreview' });

export type TemplatePreview = z.infer<typeof TemplatePreviewSchema>;

/* ── Zones (M6.3) ─────────────────────────────────────────────────────────── */

/**
 * One service area, as the settings screen reads it.
 *
 * ⚠️ `slug` is the human handle and `id` is the key. Five collections point at
 * the id; nothing joins on the slug. Renaming changes neither — only `label`.
 */
export const ZoneSummarySchema = z
  .object({
    id: ZoneSchema,
    slug: ZoneSlugSchema,
    label: NonEmptyStringSchema,
    displayOrder: z.number().int().nonnegative(),
    archived: z.boolean(),
    /**
     * What stands behind this zone. The screen shows these before it offers to
     * retire one, because retiring a zone nothing points at is housekeeping and
     * retiring one with fifty jobs behind it is a decision.
     */
    placeCount: z.number().int().nonnegative(),
    accountCount: z.number().int().nonnegative(),
    jobCount: z.number().int().nonnegative(),
    /**
     * Whether this zone may be retired. Computed by the server, never stored —
     * the same split as `RateCardSummary.deletable`, and for the same reason: a
     * UI that guessed would offer a retire that comes back 409.
     */
    archivable: z.boolean(),
    /**
     * The pin and radius its suburbs were last drawn from (6 Nov), so the
     * office can run it again — wider, or after new estates appear. Null until
     * the zone has been drawn from a pin.
     */
    pin: z.object({ latitude: z.number(), longitude: z.number(), radiusKm: z.number() }).nullable(),
    /**
     * The suburb nearest the pin — "Gosford" — so the screen can say "12 km
     * around Gosford" instead of two coordinates. Null when there is no pin.
     */
    pinLabel: z.string().nullable().default(null),
  })
  .meta({ id: 'ZoneSummary' });

export type ZoneSummary = z.infer<typeof ZoneSummarySchema>;

/**
 * A new service area.
 *
 * Since 20 Nov the screen sends a name only: the zone starts with no prices,
 * shows "Needs prices", and is priced card by card with `ZonePricesSetSchema`.
 * Copying another zone (with the two shifts) is still accepted for any caller
 * that sends it.
 */
export const ZoneCreateSchema = z
  .object({
    label: z
      .string()
      .trim()
      .min(1, 'Name the zone — it appears on every rate card and quote')
      .max(60, 'Keep the name under 60 characters'),
    /**
     * The zone whose prices this one starts from.
     *
     * A zone created with no prices prices NOTHING on any card, and the first
     * sign of it is a 503 on a booking form weeks later. Making the caller
     * nominate a source is what turns "add a zone" into a complete act — and
     * copying per card preserves each customer's negotiated discount instead of
     * flattening every card to one number.
     *
     * Null (20 Nov): no prices yet. The zone cannot be booked until each rate
     * card has its price — the quote refuses, naming the zone — and the
     * settings screen marks it "Needs prices" until then.
     */
    copyRatesFromZoneId: ZoneSchema.nullable().default(null),
    /*
     * ── What turns "add a zone" from eight steps into one ─────────────────
     * A copied zone is rarely priced identically to its source. Without these,
     * getting Central Coast to $250 when Sydney is $220 meant issuing a NEW
     * SCHEDULE on every rate card the business has — seven saves to correct one
     * number, each one a dated schedule nobody wanted.
     *
     * A SHIFT rather than a price, and that is the point: each card keeps its
     * own negotiated figure and moves by the same amount, so a customer on a
     * discount stays on it. An absolute price would flatten every card to one
     * number and quietly undo years of negotiation.
     *
     * Signed — a cheaper zone is `-15.00`. Omitted means copy verbatim, which
     * is the behaviour this had before and still the one-click default.
     *
     * ⚠️ The two are separate because they are different KINDS of number. A
     * service charge is dollars; a rate per m² is a few cents carried to four
     * decimals. One "+30" box would have to mean $30 on one and 30× on the
     * other.
     */
    adjustServiceCharge: MoneySchema.optional(),
    adjustRatePerM2: MoneySchema.optional(),
  })
  .meta({ id: 'ZoneCreate' });

export type ZoneCreate = z.infer<typeof ZoneCreateSchema>;

/** Renaming a zone. Its id, its slug and its rates are not reachable from here. */
export const ZoneUpdateSchema = z
  .object({
    label: z.string().trim().min(1, 'Name the zone').max(60, 'Keep the name under 60 characters'),
  })
  .meta({ id: 'ZoneUpdate' });

export type ZoneUpdate = z.infer<typeof ZoneUpdateSchema>;

/**
 * A zone's prices, set on one or more rate cards in one go (20 Nov) — what
 * "Set prices" on a new zone sends.
 *
 * Each `rate` is the same row "Change prices" sends for one zone, so every
 * rule on it (fixed needs its figure, an item priced once) is the same. The
 * server only fills a card's current and future prices where this zone has
 * none yet: it never overwrites a price and never writes into the past. A
 * zone that is already priced is changed with "Change prices", as before.
 */
export const ZonePricesSetSchema = z
  .object({
    cards: z
      .array(z.object({ rateCardId: RateCardIdSchema, rate: ZoneRateInputSchema }))
      .min(1, 'Price the zone on at least one rate card')
      .max(200)
      .refine((cards) => new Set(cards.map((card) => card.rateCardId)).size === cards.length, {
        message: 'Each rate card may appear only once',
      }),
  })
  .meta({ id: 'ZonePricesSet' });

export type ZonePricesSet = z.infer<typeof ZonePricesSetSchema>;

/** What "Set prices" did: the cards that gained a price for the zone. */
export const ZonePricesResultSchema = z
  .object({ pricedCardIds: z.array(RateCardIdSchema) })
  .meta({ id: 'ZonePricesResult' });

export type ZonePricesResult = z.infer<typeof ZonePricesResultSchema>;

/**
 * The whole list, in the order it should read.
 *
 * A whole-list PUT rather than a per-zone `displayOrder` PATCH: two PATCHes can
 * leave two zones claiming the same position, and the sort is then whatever
 * Mongo returns — which is the exact bug the old `ZONES.indexOf` prevented by
 * accident.
 */
export const ZoneOrderSchema = z
  .object({
    zoneIds: z.array(ZoneSchema).min(1, 'Send the whole list'),
  })
  .meta({ id: 'ZoneOrder' });

export type ZoneOrder = z.infer<typeof ZoneOrderSchema>;

export const PricingSettingsSchema = z
  .object({
    /**
     * The service areas, in display order (M6.3).
     *
     * First, because zones are the COLUMNS of everything below them: every rate
     * schedule prices one row per zone and the server refuses a partial one.
     */
    zones: z.array(ZoneSummarySchema),
    /**
     * What a pickup can collect (Matt, 2 Nov), archived included — the rate
     * table names the set-price ones as its price columns.
     */
    freightItems: z.array(FreightItemSchema),
    rateCards: z.array(RateCardSummarySchema),
    additionalServices: z.array(AdditionalServiceSettingSchema),
    /**
     * M6.8 — the flat per-job cost the margin figure assumes today.
     *
     * ⚠️ No longer shown on the settings screen, but very much still live: the
     * financial summary report (M9.6) computes every margin figure from it. It
     * is a seed-time value now, like the SLA.
     */
    assumedCostPerJob: MoneySchema,
  })
  .meta({ id: 'PricingSettings' });

/* ── Invoicing (M7) ───────────────────────────────────────────────────────── */

/**
 * Which of the shipped layouts a template draws with (M7.5).
 *
 * ── Why the LAYOUT is a fixed union and the template is a record ──────────
 * An administrator controls what a template says — its name, its brand, its
 * accent colour, which quantity columns print. They do not control where the
 * logo sits or how the table is ruled, because a layout is code: it is drawn
 * by the renderer, and a drag-and-drop designer is a product in its own right
 * and the single biggest scope trap in this project.
 *
 * So a template POINTS AT a layout. Adding a sixth layout is a deploy; adding
 * a sixth template is a click.
 */
export const INVOICE_LAYOUTS = ['standard', 'detailed', 'compact', 'rcti'] as const;
export const InvoiceLayoutSchema = z.enum(INVOICE_LAYOUTS).meta({ id: 'InvoiceLayout' });
export type InvoiceLayout = z.infer<typeof InvoiceLayoutSchema>;

export const INVOICE_LAYOUT_LABELS: Record<InvoiceLayout, string> = {
  standard: 'Standard',
  detailed: 'Detailed — job and site breakdown',
  compact: 'Compact — one page, totals led',
  rcti: 'RCTI — recipient created tax invoice',
};

export const INVOICE_LAYOUT_DESCRIPTIONS: Record<InvoiceLayout, string> = {
  standard: 'The everyday invoice: line items, totals, payment details.',
  detailed: 'Adds the job number, site address and collection date against each line.',
  compact: 'Totals and payment details first, lines condensed. For high-volume accounts.',
  rcti: 'The customer raises this one. Carries the RCTI wording the ATO requires.',
};

export const InvoiceTemplateSchema = z
  .object({
    /** A Mongo id since 5 Nov — it was a slug made from the name. */
    id: ObjectIdSchema,
    name: NonEmptyStringSchema,
    brandId: BrandIdSchema,
    /** Which quantity columns it prints — m² only, or m² and kg. */
    showsWeight: z.boolean(),
    /** Which shipped layout draws it. */
    layout: InvoiceLayoutSchema,
    /**
     * The heading rule and table accent, as `#rrggbb`.
     *
     * Per template rather than per brand: EasyLift and PlastaGo differ, but so
     * can two PlastaGo templates — a builder on an RCTI arrangement gets a
     * visibly different document on purpose, so nobody files it as an invoice.
     * A new template starts from its brand's colour; the screen fills it in.
     */
    accentColour: z.string(),
    assignedAccountCount: z.number().int().nonnegative(),
    /** False while any account still names it — deleting would strand them. */
    deletable: z.boolean(),
  })
  .meta({ id: 'InvoiceTemplate' });

/** A hex colour an administrator may type. `#` required, six digits. */
export const HexColourSchema = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/, 'Use a six-digit hex colour, e.g. #1a4d3a')
  .meta({ id: 'HexColour' });

export const InvoiceTemplateWriteSchema = z
  .object({
    name: NonEmptyStringSchema.max(80),
    brandId: BrandIdSchema,
    showsWeight: z.boolean(),
    layout: InvoiceLayoutSchema,
    accentColour: HexColourSchema,
  })
  .meta({ id: 'InvoiceTemplateWrite' });

export const InvoicingSettingsSchema = z
  .object({
    templates: z.array(InvoiceTemplateSchema),
    /** M7.2 — base invoice now, additional charges on their own PO later. */
    splitAdditionalCharges: z.boolean(),

    /*
     * ⚠️ The letterhead is not here any more.
     *
     * Company name, ABN, address, phone, email, logo, bank details, invoice
     * prefix, payment terms, footer and the GBCA badge all moved onto the BRAND
     * (Matt, 2 Nov) — one set per brand rather than one set shared by every
     * brand. See `brands.ts`.
     */

    /*
     * ── The certificate signature block (M9.5 · F52) ──────────────────────
     *
     * Lives here rather than in its own settings section because it is the same
     * branding decision as the logo and the ABN — the company as it appears on
     * a document it puts its name to. The Settings screen presents it under
     * "Invoicing & certificates" for that reason.
     *
     * A diversion certificate is evidence in somebody else's audit, so it is
     * signed. Both halves are optional and degrade the same way everything else
     * here does: no name prints no signature block at all, rather than a rule
     * with nothing above it.
     */

    /** Who signs — "Matt Ryan". Empty prints no signature block. */
    certificateSignatureName: z.string(),
    /** Their title, under the name. "Director". */
    certificateSignatureTitle: z.string(),
    /**
     * Storage key for a scanned signature image — NOT a URL, exactly like a
     * brand's logo key, and for the same reason.
     *
     * Optional even when a name is set: with no image the name prints over a
     * rule, which is what most of these documents carry anyway.
     */
    certificateSignatureKey: z.string(),
  })
  .meta({ id: 'InvoicingSettings' });

/**
 * What the settings SCREEN receives, as opposed to what it sends back.
 *
 * ── Why the read and the write are not the same shape ─────────────────────
 * `certificateSignatureUrl` is derived — a short-lived link minted from the
 * stored key so the screen can show the signature the certificates actually
 * print. It must not be part of the write: a client echoing back a URL that
 * expired ten minutes ago would be asking the server to store a dead link.
 *
 * So the write stays `InvoicingSettingsSchema` and this is read-only. The
 * server ignores the field if a client sends it, which is what Zod's default
 * stripping already does.
 */
/**
 * What happens to a job's invoice when the driver completes it (27 Nov).
 *
 * Matthew, at the 27 Nov show-and-tell: *"approve every invoice for now would
 * be the go."* So the invoice is raised and then WAITS — not emailed, not in
 * Xero — until the office checks it and presses Approve & send. The automatic
 * sending Matt asked for on 21 Oct is kept behind this switch, off, so it can
 * be turned back on later (Wendyll).
 *
 *  • `hold` — raised and waiting for approval. The default, and what an
 *    install that has never saved this reads as.
 *  • `automatic` — raised and sent straight away, as from 21 Oct.
 *
 * Neither changes Awaiting PO, or the holds for missing photos, m² or kg.
 */
export const INVOICE_SENDING_MODES = ['hold', 'automatic'] as const;
export const InvoiceSendingModeSchema = z
  .enum(INVOICE_SENDING_MODES, { error: 'Choose Hold for approval or Send automatically' })
  .meta({ id: 'InvoiceSendingMode' });
export type InvoiceSendingMode = z.infer<typeof InvoiceSendingModeSchema>;

export const INVOICE_SENDING_MODE_LABELS: Record<InvoiceSendingMode, string> = {
  hold: 'Hold for approval',
  automatic: 'Send automatically',
};

/** The Super Admin's choice: "When a job is completed: Hold / Send automatically". */
export const InvoiceSendingSettingSchema = z
  .object({ mode: InvoiceSendingModeSchema })
  .meta({ id: 'InvoiceSendingSetting' });
export type InvoiceSendingSetting = z.infer<typeof InvoiceSendingSettingSchema>;

/** The choice as the settings screen shows it — with who last changed it, and when. */
export const InvoiceSendingStateSchema = z
  .object({
    mode: InvoiceSendingModeSchema,
    /** Null until somebody changes it — `hold` is then the untouched default. */
    changedBy: z.string().nullable(),
    changedAt: IsoDateTimeSchema.nullable(),
  })
  .meta({ id: 'InvoiceSendingState' });
export type InvoiceSendingState = z.infer<typeof InvoiceSendingStateSchema>;

export const InvoicingSettingsReadSchema = InvoicingSettingsSchema.extend({
  /** Null when no signature has been uploaded, or when the stored one cannot be read. */
  certificateSignatureUrl: z.string().nullable(),
  /**
   * Read-only here: it has its own Super Admin endpoint
   * (`PUT /settings/invoicing/sending`), so the Workflow form's save — open
   * to operations too — can never change it. Defaulted so a console newer
   * than the API still reads the response.
   */
  sending: InvoiceSendingStateSchema.default({ mode: 'hold', changedBy: null, changedAt: null }),
}).meta({ id: 'InvoicingSettingsRead' });

export const SettingsSchema = z
  .object({
    pricing: PricingSettingsSchema,
    invoicing: InvoicingSettingsReadSchema,
  })
  .meta({ id: 'Settings' });

export type ZoneRate = z.infer<typeof ZoneRateSchema>;
export type RateSchedule = z.infer<typeof RateScheduleSchema>;
export type AppliedRate = z.infer<typeof AppliedRateSchema>;
export type RateCardSummary = z.infer<typeof RateCardSummarySchema>;
export type ZoneRateInput = z.infer<typeof ZoneRateInputSchema>;
export type RateCardCreate = z.infer<typeof RateCardCreateSchema>;
export type RateScheduleCreate = z.infer<typeof RateScheduleCreateSchema>;
export type RateCardUpdate = z.infer<typeof RateCardUpdateSchema>;
export type RateCardServicePrice = z.infer<typeof RateCardServicePriceSchema>;
export type RateCardServicePricesWrite = z.infer<typeof RateCardServicePricesWriteSchema>;
export type AdditionalServiceSetting = z.infer<typeof AdditionalServiceSettingSchema>;
export type AdditionalServiceCreate = z.infer<typeof AdditionalServiceCreateSchema>;
export type AdditionalServiceUpdate = z.infer<typeof AdditionalServiceUpdateSchema>;
export type AdditionalServiceActive = z.infer<typeof AdditionalServiceActiveSchema>;
export type PricingSettings = z.infer<typeof PricingSettingsSchema>;
export type InvoiceTemplate = z.infer<typeof InvoiceTemplateSchema>;
export type InvoiceTemplateWrite = z.infer<typeof InvoiceTemplateWriteSchema>;
export type InvoicingSettings = z.infer<typeof InvoicingSettingsSchema>;
export type Settings = z.infer<typeof SettingsSchema>;
