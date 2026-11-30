import { DRIVER_LIST_DEFAULTS, systemChargeType } from '@plastago/shared';
import type {
  InvoicingSettings,
  AdditionalServiceCreate,
  AdditionalServiceSetting,
  AdditionalServiceUpdate,
  BrandId,
  DriverListName,
  DriverListOption,
  DriverLists,
  InvoiceSendingMode,
  InvoiceTemplate,
  InvoiceTemplateWrite,
  Money,
  RateCardId,
  RateCardServicePrice,
  RateCardSummary,
  RateSchedule,
  FreightItemPrice,
  FreightItemRate,
  Settings,
  WeightChargeKind,
  Zone,
  ZoneRateInput,
  ZoneSummary,
} from '@plastago/shared';
import { Types, type ClientSession } from 'mongoose';
import { startOfSydneyDay, todayInSydney } from '../../lib/business-day.js';
import { getStorage } from '../../integrations/storage.js';
import { fromDecimal128, shiftMoney, toDecimal128 } from '../../lib/money.js';
import { withTransaction } from '../../lib/transaction.js';
import { AccountModel } from '../accounts/account.model.js';
import { PlaceModel } from '../places/place.model.js';
import { LocalityModel } from '../localities/locality.model.js';
import { LeadModel } from '../queues/lead.model.js';
/*
 * Four collections from other domains are READ here, never written.
 *
 * That is the same latitude `AccountModel` above already takes for the
 * accounts-per-card count, and the alternative is worse: routing "has this card
 * invoiced anything?" through the jobs service would make the settings domain
 * depend on a service that depends back on this repository for pricing.
 */
import { JobChargeModel, JobModel } from '../jobs/job.model.js';
import { rateCardForCharges } from '../jobs/job.repository.js';
import {
  AdditionalServiceModel,
  DriverListModel,
  InvoiceTemplateModel,
  RateCardModel,
  RateCardServicePriceModel,
  SEQUENCE_STARTS,
  SETTINGS_SINGLETON_ID,
  FreightItemPriceModel,
  FreightItemRateModel,
  SettingsModel,
  ZoneModel,
  ZoneRateModel,
} from './settings.model.js';
import { freightItemRepository } from '../freight-items/freight-item.repository.js';
import type { SequenceField } from './settings.model.js';

/**
 * Repository layer — the ONLY file in this domain that touches Mongoose
 * (§6A.3 #5).
 *
 * Settings are read on almost every request that prices something, so the reads
 * here are deliberately shaped to be cheap: the pricing lookup fetches one zone
 * rate by a compound index rather than loading the whole settings tree.
 */

/**
 * The scalars, before the lists are joined onto them.
 *
 * ── Why the presentation fields are optional here ────────────────────────
 * ⚠️ This describes what `.lean()` actually RETURNS, not what the Mongoose
 * schema declares. A lean read hands back the stored document verbatim:
 * Mongoose applies a `default` when a document is created, never when a read
 * finds a path missing.
 *
 * So every field added to the settings singleton after it was first written is
 * genuinely `undefined` until something writes it. Typing them as `string`
 * was a lie that TypeScript then had no reason to question — and it is what
 * let `undefined` reach the contract and take the settings screen down.
 *
 * The required ones below are safe because they were present from the first
 * seed and `seed:settings` writes them.
 */
interface RawSettings {
  slaBusinessDays: number;
  nextJobNumber: number;
  nextInvoiceNumber: number;
  splitAdditionalCharges: boolean;
  assumedCostPerJob: Types.Decimal128;

  /* Added after the first release — absent on an unmigrated document. */
  certificateSignatureName?: string;
  certificateSignatureTitle?: string;
  certificateSignatureKey?: string;
  /* 27 Nov — absent means `hold`. */
  invoiceSending?: InvoiceSendingMode;
  invoiceSendingChangedBy?: string | null;
  invoiceSendingChangedAt?: Date | null;
}

/** Hold for approval unless somebody chose otherwise — see `InvoiceSendingModeSchema`. */
function sendingModeOf(raw: { invoiceSending?: string | null } | null): InvoiceSendingMode {
  return raw?.invoiceSending === 'automatic' ? 'automatic' : 'hold';
}

interface RawRateCard {
  _id: Types.ObjectId;
  label: string;
  /** Absent on a row written before 5 Nov — reads as false. */
  isDefault?: boolean;
  effectiveFrom: Date;
  effectiveTo: Date | null;
}

/** One stored set-price item price (`freightitemprices`). */
interface RawItemPrice {
  zoneRateId: Types.ObjectId;
  freightItemId: Types.ObjectId;
  price: Types.Decimal128;
}

/** One stored Multi Rate item's own figures (`freightitemrates`, 16 Nov). */
interface RawItemRate {
  zoneRateId: Types.ObjectId;
  freightItemId: Types.ObjectId;
  serviceCharge: Types.Decimal128;
  weightChargeKind?: WeightChargeKind | null;
  ratePerM2: Types.Decimal128;
  ratePerKg?: Types.Decimal128 | null;
  fixedWeightCharge?: Types.Decimal128 | null;
}

interface RawZoneRate {
  _id: Types.ObjectId;
  /** REFERENCE → `ratecards._id`. Lean reads hand back the ObjectId. */
  rateCardId: Types.ObjectId;
  zoneId: Types.ObjectId;
  serviceCharge: Types.Decimal128;
  ratePerM2: Types.Decimal128;
  /**
   * Optional for the same reason as the window below: `.lean()` applies no
   * defaults, and every row written before fixed pricing has none of these.
   * Absent reads as `per-m2` and "not offered", which is what such a row priced.
   */
  weightChargeKind?: WeightChargeKind | undefined;
  fixedWeightCharge?: Types.Decimal128 | null | undefined;
  /** Per kg (16 Nov). Absent on every row written before — read as zero. */
  ratePerKg?: Types.Decimal128 | null | undefined;
  /**
   * ⚠️ OPTIONAL, and the type says so deliberately.
   *
   * Every row written before effective dating (M6.2) has no window at all, and
   * `.lean()` does not apply schema defaults — so on a database the migration
   * has not reached, this really is `undefined`. Declaring it `Date` let one
   * caller pass it straight into a write, where Mongoose rejected it as a
   * missing required field and "Add zone" answered 500 on every attempt.
   */
  effectiveFrom?: Date | undefined;
  effectiveTo: Date | null;
}

/**
 * Is this string shaped like an ObjectId at all?
 *
 * ⚠️ Guards every zone lookup that takes a value off the wire. `new
 * Types.ObjectId('sydney')` THROWS rather than returning null, so without this
 * a stale bookmark carrying the old slug would surface as a 500 instead of the
 * 404 it actually is.
 */
function isObjectId(value: string): boolean {
  return /^[0-9a-fA-F]{24}$/.test(value);
}

/**
 * The zone register, with everything the settings screen shows about each one.
 *
 * ── Why the counts are here and not on the screen ─────────────────────────
 * `archivable` is COMPUTED on read, never stored — the same split as
 * `RateCardSummary.deletable`, and for the same reason: a UI that re-derived the
 * rule would offer a retire that comes back 409. The counts it is derived from
 * are returned too, so the screen can say WHY rather than just disabling a
 * button.
 *
 * ⚠️ Jobs and leads are counted but deliberately do NOT block archiving. Both
 * are history: a job carries its own frozen `appliedRate` and never reads the
 * zone table again. Guarding on them would mean a zone with any past work could
 * never be retired — which is every zone anybody would want to retire.
 */
async function zoneSummaries(filter: Record<string, unknown> = {}): Promise<ZoneSummary[]> {
  const zones = await ZoneModel.find(filter).sort({ displayOrder: 1 }).lean<
    Array<{
      _id: Types.ObjectId;
      slug: string;
      label: string;
      displayOrder: number;
      archived: boolean;
      pinLatitude?: number | null;
      pinLongitude?: number | null;
      pinRadiusKm?: number | null;
      pinLabel?: string | null;
    }>
  >();

  if (zones.length === 0) return [];

  const ids = zones.map((zone) => zone._id);

  /*
   * Three grouped counts rather than three-per-zone: a handful of zones today,
   * but the settings screen already makes seven parallel reads and this is not
   * the place to add N more.
   */
  const [places, accounts, jobs] = await Promise.all([
    PlaceModel.aggregate<{ _id: Types.ObjectId; count: number }>([
      { $match: { zoneId: { $in: ids }, archived: false } },
      { $group: { _id: '$zoneId', count: { $sum: 1 } } },
    ]),
    AccountModel.aggregate<{ _id: Types.ObjectId; count: number }>([
      { $match: { primaryZoneId: { $in: ids } } },
      { $group: { _id: '$primaryZoneId', count: { $sum: 1 } } },
    ]),
    JobModel.aggregate<{ _id: Types.ObjectId; count: number }>([
      { $match: { zoneId: { $in: ids } } },
      { $group: { _id: '$zoneId', count: { $sum: 1 } } },
    ]),
  ]);

  const tally = (rows: Array<{ _id: Types.ObjectId; count: number }>) =>
    new Map(rows.map((row) => [row._id.toString(), row.count]));

  const placeCounts = tally(places);
  const accountCounts = tally(accounts);
  const jobCounts = tally(jobs);

  /*
   * A pin drawn before 20 Nov has no stored name. The nearest suburb is looked
   * up for those only — one indexed query each, and none once the zone's area
   * is drawn again (which stores it).
   */
  const unnamed = zones.filter(
    (zone) =>
      !zone.pinLabel &&
      typeof zone.pinLatitude === 'number' &&
      typeof zone.pinLongitude === 'number',
  );
  const nearestNames = new Map(
    await Promise.all(
      unnamed.map(
        async (zone) =>
          [
            zone._id.toString(),
            await nearestSuburbName(zone.pinLatitude as number, zone.pinLongitude as number),
          ] as const,
      ),
    ),
  );

  return zones.map((zone) => {
    const id = zone._id.toString();
    const placeCount = placeCounts.get(id) ?? 0;
    const accountCount = accountCounts.get(id) ?? 0;

    return {
      id,
      slug: zone.slug,
      label: zone.label,
      displayOrder: zone.displayOrder,
      archived: zone.archived,
      placeCount,
      accountCount,
      jobCount: jobCounts.get(id) ?? 0,
      /*
       * Already archived reads as not-archivable, so the screen offers Restore
       * instead. The "last zone standing" rule is NOT re-derived here — it needs
       * a count across the whole collection, and the service refuses it with a
       * sentence that explains itself.
       */
      archivable: !zone.archived && placeCount === 0 && accountCount === 0,
      // All three or nothing — a half-written pin is not one to offer again.
      pin:
        typeof zone.pinLatitude === 'number' &&
        typeof zone.pinLongitude === 'number' &&
        typeof zone.pinRadiusKm === 'number'
          ? { latitude: zone.pinLatitude, longitude: zone.pinLongitude, radiusKm: zone.pinRadiusKm }
          : null,
      pinLabel:
        typeof zone.pinRadiusKm === 'number'
          ? (zone.pinLabel ?? nearestNames.get(id) ?? null)
          : null,
    };
  });
}

/**
 * The suburb nearest a point, by name — "Gosford" — for a zone's area line.
 * Null when there is no suburb within 50 km (or the list is not loaded).
 */
export async function nearestSuburbName(
  latitude: number,
  longitude: number,
): Promise<string | null> {
  try {
    const [row] = await LocalityModel.aggregate<{ suburb: string }>([
      {
        $geoNear: {
          near: { type: 'Point', coordinates: [longitude, latitude] },
          distanceField: 'distance',
          maxDistance: 50_000,
          spherical: true,
        },
      },
      { $limit: 1 },
      { $project: { suburb: 1 } },
    ]);
    return row?.suburb ?? null;
  } catch {
    // A missing 2dsphere index must never cost the settings screen.
    return null;
  }
}

/**
 * `YYYY-MM-DD` from a stored date, read in Sydney rather than UTC.
 *
 * ⚠️ Takes `undefined`, and answers TODAY for it. That is not laxity — it is
 * the documented reading of a rate row written before effective dating (M6.2),
 * which has no window at all and is in force right now. Every caller here was
 * already passing one through on an unmigrated database; typing it truthfully
 * is what makes that visible instead of a lie the compiler was helping tell.
 */
function isoDay(value: Date | undefined): string {
  return todayInSydney(value);
}

/**
 * A stored figure moved by a signed adjustment, or left exactly as it was.
 *
 * ⚠️ Returns the ORIGINAL `Decimal128` when there is nothing to shift, rather
 * than a round-tripped one. `0.1625` through a string and back is a value a
 * careless formatter can round, and the copy path's whole contract is that an
 * unadjusted rate is byte-for-byte what the source zone charges.
 */
function shift(value: Types.Decimal128, delta: Money | undefined): Types.Decimal128 {
  if (delta === undefined || delta === '' || Number(delta) === 0) return value;

  /*
   * ⚠️ `value.toString()`, NOT `fromDecimal128`. That helper normalises to two
   * decimal places, which is right at the wire boundary and catastrophic here:
   * a rate of `0.1625` would arrive at `shiftMoney` as `0.16` and every job
   * priced in the new zone would be short by a sixteenth of a cent per m².
   */
  return toDecimal128(shiftMoney(value.toString(), delta));
}

/**
 * What pricing needs to quote one job, resolved for one account.
 *
 * A deliberately narrow shape: the pricing service must not be handed the whole
 * settings tree, because then every caller could reach past what it declared it
 * needed and the coupling would be invisible.
 */
export interface ResolvedRate {
  rateCardId: RateCardId;
  /**
   * The card's human name, for the quote header. Resolved here rather than by
   * the caller so a preview never has to show a slug to a customer.
   */
  label: string;
  zoneId: Zone;
  /**
   * The zone's human name, for the charge-line description.
   *
   * ⚠️ Resolved HERE and then frozen by the caller onto the job. It is not a
   * live join: renaming a zone must never rewrite a description on an invoice
   * that has already been raised.
   */
  zoneLabel: string;
  /** Charged once per job, regardless of size. */
  serviceCharge: string;
  /** Per square metre, at rate precision. */
  ratePerM2: string;
  /** Per kg, on a `per-kg` line (16 Nov). Zero otherwise. */
  ratePerKg: string;
  /** Whether the weight charge is m² × `ratePerM2` or `fixedWeightCharge`. */
  weightChargeKind: WeightChargeKind;
  fixedWeightCharge: string | null;
  /**
   * The stored row these figures came from. A set-price freight item's price
   * hangs off it (`itemPrice`), dated exactly as the row is.
   */
  zoneRateId: string;
  /**
   * Which schedule produced these figures (M6.2).
   *
   * Carried through to the job's frozen snapshot so "why was this $416?" is
   * answerable against a dated decision rather than against whatever the rate
   * tables happen to say when somebody asks.
   */
  scheduleFrom: string;
}

/**
 * The options every write to the settings singleton needs.
 *
 * ⚠️ Without `upsert` these were silent no-ops on a database whose singleton
 * had not been created yet: `updateOne` matched nothing, reported success and
 * changed nothing — so the settings screen saved with a 200 and came back
 * empty, and an uploaded logo was accepted and then never appeared. Nothing
 * reported an error at any layer, because a zero-match update is not one.
 *
 * `assumedCostPerJob` rides along on INSERT only. It is `required` with no
 * schema default, so an upsert that did not supply it would create a document
 * the model rejects on the next save. Zero reads as "not set yet", which is
 * what the read path's own fallback defaults already say.
 */
const SINGLETON_UPSERT = { upsert: true } as const;
const ON_FIRST_WRITE = { assumedCostPerJob: toDecimal128('0') };

export const settingsRepository = {
  /**
   * The whole settings tree, for the settings screen.
   *
   * Everything is fetched in parallel: these are independent collections and
   * doing them in sequence would make one screen several round trips deep.
   */
  async get(): Promise<Settings> {
    const [
      scalars,
      rateCards,
      zoneRates,
      zones,
      itemPrices,
      freightItems,
      additionalServices,
      templates,
      accountCounts,
      templateCounts,
      cardServicePrices,
      itemRates,
      chargedCodes,
    ] = await Promise.all([
      SettingsModel.findById(SETTINGS_SINGLETON_ID).lean<RawSettings>(),
      RateCardModel.find().sort({ _id: 1 }).lean<RawRateCard[]>(),
      ZoneRateModel.find().lean<RawZoneRate[]>(),
      zoneSummaries(),
      FreightItemPriceModel.find().lean<RawItemPrice[]>(),
      freightItemRepository.list(),
      AdditionalServiceModel.find().lean<Array<RawService & { _id: Types.ObjectId }>>(),
      InvoiceTemplateModel.find().sort({ _id: 1 }).lean(),
      countAccountsPerRateCard(),
      countAccountsPerTemplate(),
      RateCardServicePriceModel.find().lean<RawCardServicePrice[]>(),
      FreightItemRateModel.find().lean<RawItemRate[]>(),
      // Which types a job has been charged — those are switched off, never deleted (27 Nov).
      chargedServiceCodes(),
    ]);

    /** Each card's own additional-charge prices (16 Nov), by the charge's code. */
    const serviceCodes = new Map(
      additionalServices.map((service) => [String(service._id), service.code]),
    );
    const servicePricesByCard = new Map<string, RateCardServicePrice[]>();
    for (const row of cardServicePrices) {
      const code = serviceCodes.get(String(row.additionalServiceId));
      if (!code || code === UNBILLED_SERVICE_CODE) continue;
      const card = String(row.rateCardId);
      servicePricesByCard.set(card, [
        ...(servicePricesByCard.get(card) ?? []),
        { code, value: fromDecimal128(row.value) },
      ]);
    }

    /*
     * A settings document that does not exist yet — a brand-new install, before
     * the super-admin has configured anything.
     *
     * ── Why this no longer throws ────────────────────────────────────────
     * It used to, on the reasoning that inventing defaults would let a
     * misconfigured environment price real jobs. The instinct was right; the
     * blast radius was wrong. This is the read behind the SETTINGS SCREEN — the
     * one place the super-admin goes to fix exactly this — so throwing here
     * rendered a blank page with no explanation and no way forward. The first
     * thing a new operator does is the one thing that did not work.
     *
     * ⚠️ WHAT THIS DOES NOT RELAX: nothing here can price a job. Money comes
     * from `resolveRate`, which reads the rate-card collections and returns
     * null when they are empty, and the booking is refused with "no rate"
     * rather than priced at zero. The guard that matters is untouched.
     *
     * The screen knows it is looking at an unconfigured install from `rateCards`
     * being empty — no extra flag on the contract to keep in step.
     *
     * The numbers are the SCHEMA's own declared defaults, not new ones — the
     * same values Mongoose would write the moment the document is created, so
     * reading before the first save and reading after it agree.
     */
    const resolved: RawSettings = scalars ?? {
      slaBusinessDays: 5,
      nextJobNumber: SEQUENCE_STARTS.nextJobNumber,
      nextInvoiceNumber: SEQUENCE_STARTS.nextInvoiceNumber,
      splitAdditionalCharges: true,
      // No default in the schema either: a cost per job is a real figure
      // somebody has to supply, and zero reads as "not set yet" rather than
      // as a claim that jobs are free.
      assumedCostPerJob: toDecimal128('0'),
    };

    /*
     * Rates grouped first by card, then by the date their schedule starts.
     *
     * Two levels rather than one because a card now has a HISTORY: the screen
     * shows the schedule in force today at the top and the superseded ones
     * underneath, and both come out of this one query rather than one query per
     * card.
     */
    /*
     * Zone id → name and position, built once for the whole tree.
     *
     * ⚠️ Replaces `ZONES.indexOf`, which returned -1 for an unrecognised zone and
     * so sorted it to the TOP of every rate table. The fallback below sorts an
     * unknown zone LAST, which is what "I do not recognise this" should look
     * like.
     */
    const zoneNames = new Map(zones.map((zone) => [zone.id, zone.label]));
    const zoneOrder = new Map(zones.map((zone) => [zone.id, zone.displayOrder]));
    const orderOf = (id: string) => zoneOrder.get(id) ?? Number.MAX_SAFE_INTEGER;

    /** Each zone-rate row's set-price item prices (Matt, 2 Nov). */
    const pricesByRow = new Map<string, FreightItemPrice[]>();
    for (const itemPrice of itemPrices) {
      const row = itemPrice.zoneRateId.toHexString();
      pricesByRow.set(row, [
        ...(pricesByRow.get(row) ?? []),
        {
          freightItemId: itemPrice.freightItemId.toHexString(),
          price: fromDecimal128(itemPrice.price),
        },
      ]);
    }

    /** Each zone-rate row's Multi Rate items with their own figures (16 Nov). */
    const ratesByRow = new Map<string, FreightItemRate[]>();
    for (const itemRate of itemRates) {
      const row = itemRate.zoneRateId.toHexString();
      ratesByRow.set(row, [...(ratesByRow.get(row) ?? []), toItemRate(itemRate)]);
    }

    const schedulesByCard = new Map<string, Map<string, RateSchedule>>();
    for (const rate of zoneRates) {
      const card = String(rate.rateCardId);
      const byDate = schedulesByCard.get(card) ?? new Map<string, RateSchedule>();
      const from = isoDay(rate.effectiveFrom);

      const schedule = byDate.get(from) ?? {
        effectiveFrom: from,
        // Open-ended is the normal case: a schedule applies until superseded.
        effectiveTo: rate.effectiveTo ? isoDay(rate.effectiveTo) : '',
        zones: [],
      };
      schedule.zones.push({
        zoneId: rate.zoneId.toString(),
        /*
         * Named from the zone register rather than left as an id.
         *
         * A zone deleted out from under a rate row cannot happen — zones are
         * archived, never removed — so the fallback is for a database somebody
         * has edited by hand, and it says so rather than rendering a bare id.
         */
        zoneLabel: zoneNames.get(rate.zoneId.toString()) ?? 'Unknown zone',
        serviceCharge: fromDecimal128(rate.serviceCharge),
        ratePerM2: fromDecimal128(rate.ratePerM2),
        ...weightChargeOf(rate),
        itemPrices: pricesByRow.get(rate._id.toHexString()) ?? [],
        itemRates: ratesByRow.get(rate._id.toHexString()) ?? [],
      });

      byDate.set(from, schedule);
      schedulesByCard.set(card, byDate);
    }

    const today = todayInSydney();

    return {
      pricing: {
        zones,
        freightItems,
        rateCards: rateCards.map((card): RateCardSummary => {
          const cardId = String(card._id);
          const schedules = [...(schedulesByCard.get(cardId)?.values() ?? [])]
            /*
             * Zones sorted into the DECLARED order, not the order Mongo happened
             * to return. Without this the rate table's rows reorder between two
             * loads of the same screen, which reads as data changing when
             * nothing has.
             */
            .map((schedule) => ({
              ...schedule,
              zones: [...schedule.zones].sort((a, b) => orderOf(a.zoneId) - orderOf(b.zoneId)),
            }))
            // Newest first: the schedule somebody needs to see is the current
            // one, and history reads downwards from it.
            .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));

          const current = schedules.find(
            (schedule) =>
              schedule.effectiveFrom <= today &&
              (schedule.effectiveTo === '' || schedule.effectiveTo >= today),
          );

          const accountCount = accountCounts.get(cardId) ?? 0;
          const isDefault = card.isDefault === true;

          return {
            id: cardId,
            label: card.label,
            isDefault,
            accountCount,
            effectiveFrom: isoDay(card.effectiveFrom),
            effectiveTo: card.effectiveTo ? isoDay(card.effectiveTo) : '',
            /*
             * The CURRENT schedule's zones, flattened. Empty where no schedule
             * covers today — a real state worth showing rather than papering
             * over: a card whose only schedule starts next month prices nothing
             * until then and falls back to `default`.
             */
            zones: current?.zones ?? [],
            schedules,
            /*
             * `default` is never deletable — `resolveRate` falls back to it, so
             * removing it turns a priced job into a failed one. Neither is a
             * card an account names.
             */
            deletable: !isDefault && accountCount === 0,
            servicePrices: (servicePricesByCard.get(cardId) ?? []).sort((a, b) =>
              a.code.localeCompare(b.code),
            ),
          };
        }),
        /*
         * ⚠️ `extra-load-time` is filtered OUT, deliberately.
         *
         * The charge is seeded and protected from deletion, and its price was
         * editable on this screen — but nothing in the application ever raises
         * it. The driver's on-site minutes are captured and stored, and they
         * feed one dashboard median; no code turns them into a charge. So the
         * control was an invitation to set a price for work that is never
         * billed, which is worse than the charge not appearing at all.
         *
         * Hidden rather than deleted, and hidden HERE rather than in the web
         * app, so no surface can show it. The document stays exactly as it is:
         * when the derivation is built, deleting these four lines is the whole
         * of putting the control back.
         */
        additionalServices: additionalServices
          .filter((service) => service.code !== UNBILLED_SERVICE_CODE)
          .map(
            (service): AdditionalServiceSetting =>
              toService(service, chargedCodes.has(service.code)),
          )
          // By name, now the office names its own types (27 Nov) — not by code.
          .sort((a, b) => a.label.localeCompare(b.label, 'en-AU', { sensitivity: 'base' })),
        assumedCostPerJob: fromDecimal128(resolved.assumedCostPerJob),
      },
      invoicing: {
        templates: templates.map((template): InvoiceTemplate => {
          const id = String(template._id);
          const assignedAccountCount = templateCounts.get(id) ?? 0;

          return {
            id,
            name: template.name,
            brandId: String(template.brandId),
            showsWeight: template.showsWeight,
            /*
             * ⚠️ Coalesced, because `.lean()` does NOT apply schema defaults.
             *
             * Mongoose fills a default when a DOCUMENT is created, not when a
             * lean read finds the path missing. So a template row written
             * before `layout` and `accentColour` existed comes back without
             * them, `undefined` reaches the contract, and `SettingsSchema`
             * refuses the whole payload — which is what put "Something went
             * wrong" on the settings screen rather than a missing colour swatch.
             *
             * The migration backfills these; this makes the screen work
             * whether or not it has run yet.
             */
            layout: template.layout ?? 'standard',
            accentColour: template.accentColour ?? '#1a4d3a',
            /*
             * A real count now, not the hardcoded `0` this used to return.
             * The screen shows it, and the delete guard is derived from it —
             * a stub would have offered a delete that strands accounts.
             */
            assignedAccountCount,
            deletable: assignedAccountCount === 0,
          };
        }),
        splitAdditionalCharges: resolved.splitAdditionalCharges,
        /*
         * ⚠️ Coalesced, for the same reason as `layout` above: `.lean()`
         * returns the stored document, and a singleton written before these
         * existed does not have them. `undefined` reaching `z.string()` fails
         * the contract and takes the whole screen down.
         */
        certificateSignatureName: resolved.certificateSignatureName ?? '',
        certificateSignatureTitle: resolved.certificateSignatureTitle ?? '',
        certificateSignatureKey: resolved.certificateSignatureKey ?? '',
        /*
         * A link to the stored signature, so the screen can show what the
         * certificates actually print. Derived on read and never written back —
         * see the note on `InvoicingSettingsReadSchema`.
         */
        certificateSignatureUrl: await logoUrlFor(resolved.certificateSignatureKey ?? ''),
        // 27 Nov — never written by `saveInvoicing`; see `saveInvoiceSending`.
        sending: {
          mode: sendingModeOf(resolved),
          changedBy: resolved.invoiceSendingChangedBy ?? null,
          changedAt: resolved.invoiceSendingChangedAt
            ? resolved.invoiceSendingChangedAt.toISOString()
            : null,
        },
      },
    };
  },

  /**
   * When a job is completed: hold its invoice, or send it (27 Nov).
   *
   * A one-field read, like `slaBusinessDays`: completing a job needs this and
   * nothing else, and the full `get()` joins a dozen collections.
   */
  async invoiceSendingMode(): Promise<InvoiceSendingMode> {
    const row = await SettingsModel.findById(SETTINGS_SINGLETON_ID)
      .select({ invoiceSending: 1 })
      .lean<{ invoiceSending?: string | null }>();
    return sendingModeOf(row);
  },

  /** Saves the Super Admin's choice, and who made it. */
  async saveInvoiceSending(input: {
    mode: InvoiceSendingMode;
    userId: string;
    name: string;
  }): Promise<void> {
    await SettingsModel.updateOne(
      { _id: SETTINGS_SINGLETON_ID },
      {
        $setOnInsert: ON_FIRST_WRITE,
        $set: {
          invoiceSending: input.mode,
          invoiceSendingChangedBy: input.name,
          invoiceSendingChangedById: input.userId,
          invoiceSendingChangedAt: new Date(),
        },
      },
      SINGLETON_UPSERT,
    );
  },

  /**
   * The rate for one account in one zone ON ONE DATE — the hot path for every
   * quote (M6.2).
   *
   * ⚠️ `onDate` is not optional and must not be defaulted to today by callers
   * who "only want current prices". Pricing a job reads the rates in force on
   * THAT JOB'S date: a pickup booked in September for an October ready date is
   * priced on October's schedule, and a March invoice reissued in June has to
   * come back with March's figures. Defaulting to today is precisely the bug
   * effective dating exists to prevent.
   *
   * One indexed read per card, covered by `card_zone_resolve`, so this stays a
   * two-document fetch however many schedules accumulate.
   */
  async resolveRate(
    rateCardId: RateCardId,
    zoneId: Zone,
    onDate: string,
  ): Promise<ResolvedRate | null> {
    const rate = await findRateOn(rateCardId, zoneId, onDate);

    /*
     * Falling back to the default card is deliberate and narrow: a card that
     * genuinely has no entry for a zone should still price rather than fail a
     * booking mid-form. It is logged by the service, because a card missing a
     * zone is a configuration gap somebody needs to close.
     *
     * ⚠️ The fallback is resolved on the SAME date, not on today. A card with no
     * October schedule must fall back to what `default` charged in October.
     */
    const fallbackId = rate ? null : await defaultRateCardId();
    const resolved =
      rate ??
      (fallbackId === null || fallbackId === rateCardId
        ? null
        : await findRateOn(fallbackId, zoneId, onDate));

    if (!resolved) return null;

    // Two `_id` reads on collections with a handful of rows each. Cheap, and
    // they keep ids out of anything a customer sees.
    const [card, zone] = await Promise.all([
      RateCardModel.findById(resolved.rateCardId).lean<{ label: string }>(),
      ZoneModel.findById(resolved.zoneId).lean<{ label: string }>(),
    ]);

    return {
      rateCardId: String(resolved.rateCardId),
      // Never an id on a quote: a card cannot vanish under a rate row, so this
      // only fires on a database edited by hand.
      label: card?.label ?? 'Rate card',
      zoneId: resolved.zoneId.toString(),
      /*
       * ⚠️ The fallback is not cosmetic. This string is written into the
       * charge-line description and onto the invoice, so an id leaking here
       * would be printed and sent to a builder. A zone cannot actually vanish —
       * they are archived, never deleted — so this only fires on a database
       * edited by hand, and it says something a person can act on.
       */
      zoneLabel: zone?.label ?? 'Unknown zone',
      serviceCharge: fromDecimal128(resolved.serviceCharge),
      ratePerM2: fromDecimal128(resolved.ratePerM2),
      ...weightChargeOf(resolved),
      zoneRateId: resolved._id.toHexString(),
      scheduleFrom: isoDay(resolved.effectiveFrom),
    };
  },

  /**
   * A set-price freight item's price on one zone-rate row (Matt, 2 Nov) — the
   * row `resolveRate` found, so the price is the one in force on the job's
   * date. Null: the card does not offer the item in that zone.
   */
  async itemPrice(zoneRateId: string, freightItemId: string): Promise<string | null> {
    if (!isObjectId(zoneRateId) || !isObjectId(freightItemId)) return null;
    const row = await FreightItemPriceModel.findOne({
      zoneRateId: new Types.ObjectId(zoneRateId),
      freightItemId: new Types.ObjectId(freightItemId),
    }).lean<RawItemPrice>();
    return row ? fromDecimal128(row.price) : null;
  },

  /**
   * A Multi Rate item's OWN figures on one zone-rate row (Matt, 16 Nov) — the
   * row `resolveRate` found. Null: the item is priced on the row's standard
   * figures.
   */
  async itemRate(zoneRateId: string, freightItemId: string): Promise<FreightItemRate | null> {
    if (!isObjectId(zoneRateId) || !isObjectId(freightItemId)) return null;
    const row = await FreightItemRateModel.findOne({
      zoneRateId: new Types.ObjectId(zoneRateId),
      freightItemId: new Types.ObjectId(freightItemId),
    }).lean<RawItemRate>();
    return row ? toItemRate(row) : null;
  },

  /** Every Multi Rate item's own figures on one zone-rate row — for copying a row. */
  async itemRatesOf(zoneRateId: string): Promise<FreightItemRate[]> {
    if (!isObjectId(zoneRateId)) return [];
    const rows = await FreightItemRateModel.find({
      zoneRateId: new Types.ObjectId(zoneRateId),
    }).lean<RawItemRate[]>();
    return rows.map(toItemRate);
  },

  /** Every set-price item price on one zone-rate row — for copying a row's figures. */
  async itemPricesOf(zoneRateId: string): Promise<FreightItemPrice[]> {
    if (!isObjectId(zoneRateId)) return [];
    const rows = await FreightItemPriceModel.find({
      zoneRateId: new Types.ObjectId(zoneRateId),
    }).lean<RawItemPrice[]>();
    return rows.map((row) => ({
      freightItemId: row.freightItemId.toHexString(),
      price: fromDecimal128(row.price),
    }));
  },

  /**
   * The zones where this card charges a FIXED weight charge on `onDate`.
   *
   * One read for the card and `default` together, applying the same fallback
   * `resolveRate` does: a zone the card does not price is priced — and so
   * judged — on `default`.
   *
   * For one freight item when `freightItemId` is given (16 Nov): an item with
   * its own figures in a zone is fixed or not by ITS weight charge, whatever
   * the zone's standard is.
   */
  async fixedPriceZoneIds(
    rateCardId: RateCardId,
    onDate: string,
    freightItemId?: string,
  ): Promise<string[]> {
    const kinds = await zoneWeightKinds(rateCardId, onDate, freightItemId);
    return [...kinds].filter(([, kind]) => kind === 'fixed').map(([zone]) => zone);
  },

  /** The zones where a freight item is charged PER KG on `onDate` (16 Nov) — the forms ask for kg there. */
  async kgPricedZoneIds(
    rateCardId: RateCardId,
    onDate: string,
    freightItemId?: string,
  ): Promise<string[]> {
    const kinds = await zoneWeightKinds(rateCardId, onDate, freightItemId);
    return [...kinds].filter(([, kind]) => kind === 'per-kg').map(([zone]) => zone);
  },

  /** One additional service by code, for pricing a charge the driver raised. */
  async findAdditionalService(code: string): Promise<AdditionalServiceSetting | null> {
    const [service, charged] = await Promise.all([
      AdditionalServiceModel.findOne({ code }).lean<RawService>(),
      JobChargeModel.exists({ code }),
    ]);
    return service ? toService(service, charged !== null) : null;
  },

  /**
   * Every type on the list, hidden extra load time included — for the name
   * check (27 Nov) and for making a new type's code.
   */
  async allServiceNames(): Promise<Array<{ code: string; label: string; active: boolean }>> {
    const rows = await AdditionalServiceModel.find({}, { _id: 0, code: 1, label: 1, active: 1 }).lean<
      Array<{ code: string; label: string; active?: boolean }>
    >();
    return rows.map((row) => ({ code: row.code, label: row.label, active: isActive(row) }));
  },

  /** Whether any job charge carries this code — a code once used is never handed out again. */
  async codeEverCharged(code: string): Promise<boolean> {
    return (await JobChargeModel.exists({ code })) !== null;
  },

  /** Switch a type on or off (27 Nov). */
  async setAdditionalServiceActive(code: string, active: boolean): Promise<void> {
    await AdditionalServiceModel.updateOne({ code }, { $set: { active } });
  },

  /**
   * One additional service by code, priced for one rate card (Matt, 16 Nov):
   * the card's own price where it has one, the standard price otherwise.
   * `rateCardId` null — a job with no card to name — is the standard price.
   */
  async findAdditionalServiceForCard(
    code: string,
    rateCardId: string | null,
  ): Promise<AdditionalServiceSetting | null> {
    const [service, charged] = await Promise.all([
      AdditionalServiceModel.findOne({ code }).lean<RawService & { _id: Types.ObjectId }>(),
      JobChargeModel.exists({ code }),
    ]);
    if (!service) return null;
    const standard = toService(service, charged !== null);
    if (!rateCardId || !Types.ObjectId.isValid(rateCardId)) return standard;

    const own = await RateCardServicePriceModel.findOne({
      rateCardId: new Types.ObjectId(rateCardId),
      additionalServiceId: service._id,
    }).lean<RawCardServicePrice>();
    return own ? { ...standard, value: fromDecimal128(own.value) } : standard;
  },

  /**
   * Replace a card's additional-charge prices (16 Nov). A null value — or a
   * charge left out — goes back to the standard price. One transaction, so a
   * half-saved list can never price a job.
   */
  async setCardServicePrices(
    rateCardId: string,
    prices: ReadonlyArray<{ additionalServiceId: string; value: string }>,
    /**
     * Charges whose own price on this card stays as it is — the switched-off
     * ones (27 Nov), which the card's Charges tab does not show, so cannot send.
     */
    keepServiceIds: readonly string[] = [],
  ): Promise<void> {
    const card = new Types.ObjectId(rateCardId);
    const keep = keepServiceIds.map((id) => new Types.ObjectId(id));
    await withTransaction(async (session) => {
      await RateCardServicePriceModel.deleteMany(
        { rateCardId: card, ...(keep.length > 0 ? { additionalServiceId: { $nin: keep } } : {}) },
        { session },
      );
      if (prices.length > 0) {
        await RateCardServicePriceModel.insertMany(
          prices.map((price) => ({
            rateCardId: card,
            additionalServiceId: new Types.ObjectId(price.additionalServiceId),
            value: toDecimal128(price.value),
          })),
          { session },
        );
      }
    });
  },

  /**
   * The card a job's additional charges are priced on (16 Nov) — one rule,
   * kept with the job: see `rateCardForCharges`.
   */
  async chargeCardForJob(jobId: string): Promise<string | null> {
    return rateCardForCharges(jobId);
  },

  /** Every additional service's id, code and kind — what a card's prices are checked against. */
  async additionalServiceIndex(): Promise<
    Map<string, { id: string; kind: 'fixed' | 'percentage'; label: string; active: boolean }>
  > {
    const rows = await AdditionalServiceModel.find(
      {},
      { code: 1, kind: 1, label: 1, active: 1 },
    ).lean<
      Array<{
        _id: Types.ObjectId;
        code: string;
        kind: 'fixed' | 'percentage';
        label: string;
        active?: boolean;
      }>
    >();
    return new Map(
      rows
        // Never billed, so never priced per card — see the note in get().
        .filter((row) => row.code !== UNBILLED_SERVICE_CODE)
        .map((row) => [
          row.code,
          {
            id: row._id.toHexString(),
            kind: row.kind,
            label: row.label,
            active: isActive(row),
          },
        ]),
    );
  },

  /* ── Zones (M6.3) ──────────────────────────────────────────────────────── */

  /** Every zone, archived included — historical records still need their names. */
  async allZones(): Promise<ZoneSummary[]> {
    return zoneSummaries();
  },

  /**
   * The zones a new booking or a new schedule may use.
   *
   * ⚠️ Archived zones are excluded HERE and nowhere else. This is what
   * `assertPricesEveryZone` counts against, so retiring a zone stops it blocking
   * every future rate change while its historical rows keep resolving.
   */
  async activeZones(): Promise<ZoneSummary[]> {
    return zoneSummaries({ archived: false });
  },

  /**
   * One zone by id, ARCHIVED INCLUDED.
   *
   * ⚠️ The inclusion is load-bearing, not incidental. This is the existence
   * check behind the slug-duplicate refusal, and a retired zone still owns rate
   * rows in `zonerates` — reissuing its slug would hand a brand-new zone prices
   * nobody set. Do not "tidy" this into an active-only lookup.
   */
  /** Remember the pin a zone's suburbs were drawn from (6 Nov). */
  async setZonePin(
    id: string,
    pin: { latitude: number; longitude: number; radiusKm: number },
  ): Promise<void> {
    if (!isObjectId(id)) return;
    await ZoneModel.updateOne(
      { _id: new Types.ObjectId(id) },
      {
        $set: {
          pinLatitude: pin.latitude,
          pinLongitude: pin.longitude,
          pinRadiusKm: pin.radiusKm,
          // Named once, here, so the screen never has to look it up (20 Nov).
          pinLabel: await nearestSuburbName(pin.latitude, pin.longitude),
        },
      },
    );
  },

  async findZone(id: string): Promise<ZoneSummary | null> {
    if (!isObjectId(id)) return null;
    const [zone] = await zoneSummaries({ _id: new Types.ObjectId(id) });
    return zone ?? null;
  },

  /**
   * Just the name.
   *
   * Exists because the "no rate configured" refusal has to NAME the zone and is
   * otherwise holding only an id — and `findZone` above runs three grouped
   * counts nobody needs in order to write an error message.
   */
  async findZoneLabel(id: string): Promise<string | null> {
    if (!isObjectId(id)) return null;
    const zone = await ZoneModel.findById(new Types.ObjectId(id), { label: 1 }).lean<{
      label: string;
    }>();
    return zone?.label ?? null;
  },

  /** By slug, for the seeds and for the duplicate check on create. */
  async findZoneBySlug(slug: string): Promise<ZoneSummary | null> {
    const [zone] = await zoneSummaries({ slug });
    return zone ?? null;
  },

  /** The live zone ids, for the existence guards that replaced `enum: ZONES`. */
  async activeZoneIds(): Promise<string[]> {
    const rows = await ZoneModel.find({ archived: false }, { _id: 1 }).lean<
      Array<{ _id: Types.ObjectId }>
    >();
    return rows.map((row) => row._id.toString());
  },

  /** One past the highest, so a new zone lands at the end of every list. */
  /**
   * How many zones exist, archived included.
   *
   * ⚠️ Counts RETIRED zones too, and must. A retired zone still owns its rate
   * rows, so a register that looks empty but is not is precisely the case where
   * a second unpriced zone must still be refused.
   */
  async countZones(): Promise<number> {
    return ZoneModel.countDocuments({});
  },

  async nextZoneDisplayOrder(): Promise<number> {
    const last = await ZoneModel.findOne({}, { displayOrder: 1 })
      .sort({ displayOrder: -1 })
      .lean<{ displayOrder: number }>();
    return (last?.displayOrder ?? -1) + 1;
  },

  /**
   * A new zone, with every rate row copied from an existing one (M6.3).
   *
   * ── Why the rates are copied rather than typed ────────────────────────────
   * A zone with no rates prices nothing on any card, so every job in it falls
   * back to `default` — which has no rates for it either — and the booking is
   * refused with a 503 the office cannot act on. Asking an administrator to type
   * seven cards × N schedules of figures before the zone works is not a form
   * anybody completes correctly. So they nominate a zone to copy, and the
   * per-card discounts come with it: Clarendon's Sydney row becomes Clarendon's
   * new-zone row, Tier 4's becomes Tier 4's, and the commercial shape of the
   * price list survives.
   *
   * ── Why EVERY schedule and not just the open one ──────────────────────────
   * ⚠️ `resolveRate` reads the row whose window contains the JOB'S date, not
   * today's. Copying only the open row leaves every earlier date unpriced in the
   * new zone — so a back-dated booking, or an invoice reissued for March, fails
   * with "no rate is configured" on a zone the screen shows as fully priced.
   * Copying the whole history makes the new zone's windows tile the calendar
   * exactly as the source zone's do.
   *
   * ── Index safety ─────────────────────────────────────────────────────────
   * `card_zone_open_unique` holds because the SOURCE obeys it: at most one open
   * row per card, so at most one copy per card is open. `card_zone_from_unique`
   * holds because the zone id is brand new by construction — which is exactly
   * why the caller's duplicate check must see archived zones too.
   *
   * ── Parent first, and what `compensate` undoes ────────────────────────────
   * The zone is written BEFORE its rates, per the house rule in
   * `lib/transaction.ts`: on a standalone mongod a failure between the two
   * leaves a zone with no rates — visible on the settings screen and fixable —
   * rather than rate rows pointing at a zone nobody can see. The compensation
   * removes both, because a HALF-copied zone is the one state worse than
   * either: it would price correctly on some cards and 503 on others.
   *
   * ⚠️ `Decimal128` values are carried across verbatim, never through a string.
   * These figures must match TransVirtual to the cent (Risk 1), and `0.1625` is
   * a rate a round trip can round.
   */
  async createZoneCopyingRates(input: {
    slug: string;
    label: string;
    displayOrder: number;
    /** Null for the very first zone — there is nothing to copy. */
    copyRatesFromZoneId: string | null;
    /** Signed shifts applied to every copied row. See `ZoneCreateSchema`. */
    adjustServiceCharge?: Money | undefined;
    adjustRatePerM2?: Money | undefined;
  }): Promise<{ id: string; rowsCopied: number }> {
    const id = new Types.ObjectId();

    return withTransaction(
      async (session) => {
        await ZoneModel.create(
          [
            {
              _id: id,
              slug: input.slug,
              label: input.label,
              displayOrder: input.displayOrder,
              archived: false,
            },
          ],
          session ? { session } : {},
        );

        // No source means the first zone on an empty register: nothing to copy,
        // and no card that could be left half-priced by the absence.
        const source =
          input.copyRatesFromZoneId === null
            ? []
            : await ZoneRateModel.find({
                zoneId: new Types.ObjectId(input.copyRatesFromZoneId),
              })
                .session(session ?? null)
                .lean<RawZoneRate[]>();

        if (source.length > 0) {
          const copies = await ZoneRateModel.insertMany(
            source.map((row) => ({
              rateCardId: row.rateCardId,
              zoneId: id,
              /*
               * Verbatim Decimal128 when nothing is being shifted — see the
               * warning above. A shift is the one reason to touch the figure,
               * and it goes through `shiftMoney`, which works in
               * ten-thousandths so a four-decimal rate survives it.
               *
               * ⚠️ Applied to EVERY copied row, history included. The shift is
               * a statement about the relationship between two zones — "the
               * Central Coast runs $30 dearer than Sydney" — so a history that
               * tiles the source's shape is the only one that can be true. The
               * alternative, shifting only the current row, invents a price
               * change on a date when this zone did not exist.
               */
              serviceCharge: shift(row.serviceCharge, input.adjustServiceCharge),
              ratePerM2: shift(row.ratePerM2, input.adjustRatePerM2),
              /*
               * The fixed weight charge comes across verbatim (and the
               * set-price item prices, below). Dropping them would turn a fixed-price card into
               * a per-m² one in the new zone, and the first booking there
               * would be invoiced on the wrong basis.
               */
              weightChargeKind: row.weightChargeKind ?? 'per-m2',
              fixedWeightCharge: row.fixedWeightCharge ?? null,
              ratePerKg: row.ratePerKg ?? null,
              /*
               * The window, unchanged. This is what makes the new zone's
               * history tile exactly as the source's does.
               *
               * ⚠️ Except on an UNMIGRATED row, which has no window at all —
               * every rate written before M6.2 predates effective dating, and a
               * lean read hands those back with `effectiveFrom` undefined. It
               * is required on the model, so passing it through failed the
               * whole insert and "Add zone" answered 500 on a database the
               * migration had not reached.
               *
               * Today, because that is precisely what the READ already reports
               * for the same row — `isoDay(undefined)` resolves to today — so
               * the copy says the same thing the settings screen does rather
               * than inventing a second answer.
               */
              effectiveFrom: row.effectiveFrom ?? startOfSydneyDay(todayInSydney()),
              effectiveTo: row.effectiveTo,
            })),
            session ? { session, ordered: true } : { ordered: true },
          );

          /*
           * And each copied row's set-price item prices, against its copy —
           * verbatim, for the reason the fixed weight charge is: a card that
           * offers a hook bin in the source zone offers it in the new one.
           */
          const copyOf = new Map(
            source.map((row, index) => [row._id.toHexString(), copies[index]?._id]),
          );
          const prices = await FreightItemPriceModel.find({
            zoneRateId: { $in: source.map((row) => row._id) },
          })
            .session(session ?? null)
            .lean<RawItemPrice[]>();
          const copiedPrices = prices.flatMap((itemPrice) => {
            const to = copyOf.get(itemPrice.zoneRateId.toHexString());
            return to
              ? [{ zoneRateId: to, freightItemId: itemPrice.freightItemId, price: itemPrice.price }]
              : [];
          });
          if (copiedPrices.length > 0) {
            await FreightItemPriceModel.insertMany(copiedPrices, session ? { session } : {});
          }

          // And each Multi Rate item's own figures (16 Nov), verbatim, for the same reason.
          const rates = await FreightItemRateModel.find({
            zoneRateId: { $in: source.map((row) => row._id) },
          })
            .session(session ?? null)
            .lean<RawItemRate[]>();
          const copiedRates = rates.flatMap((itemRate) => {
            const to = copyOf.get(itemRate.zoneRateId.toHexString());
            return to
              ? [
                  {
                    zoneRateId: to,
                    freightItemId: itemRate.freightItemId,
                    serviceCharge: itemRate.serviceCharge,
                    weightChargeKind: itemRate.weightChargeKind ?? 'per-m2',
                    ratePerM2: itemRate.ratePerM2,
                    ratePerKg: itemRate.ratePerKg ?? null,
                    fixedWeightCharge: itemRate.fixedWeightCharge ?? null,
                  },
                ]
              : [];
          });
          if (copiedRates.length > 0) {
            await FreightItemRateModel.insertMany(copiedRates, session ? { session } : {});
          }
        }

        return { id: id.toString(), rowsCopied: source.length };
      },
      {
        label: 'settings.createZone',
        compensate: async () => {
          await deleteItemPricesOf({ zoneId: id });
          await ZoneRateModel.deleteMany({ zoneId: id });
          await ZoneModel.deleteOne({ _id: id });
        },
      },
    );
  },

  async renameZone(id: string, label: string): Promise<void> {
    await ZoneModel.updateOne({ _id: new Types.ObjectId(id) }, { $set: { label } });
  },

  /**
   * The whole list, renumbered 0..n.
   *
   * One `bulkWrite` rather than n updates: the intermediate states of a reorder
   * are not states anybody should be able to read, and `displayOrder` carries no
   * unique index precisely so this rewrite is representable.
   */
  async reorderZones(orderedIds: readonly string[]): Promise<void> {
    await ZoneModel.bulkWrite(
      orderedIds.map((id, index) => ({
        updateOne: {
          filter: { _id: new Types.ObjectId(id) },
          update: { $set: { displayOrder: index } },
        },
      })),
    );
  },

  async setZoneArchived(id: string, archived: boolean): Promise<void> {
    await ZoneModel.updateOne({ _id: new Types.ObjectId(id) }, { $set: { archived } });
  },

  async countActiveZones(): Promise<number> {
    return ZoneModel.countDocuments({ archived: false });
  },

  /* What stands behind a zone. All four are read for the settings screen. */
  async countPlacesInZone(id: string): Promise<number> {
    return PlaceModel.countDocuments({ zoneId: new Types.ObjectId(id), archived: false });
  },

  async countAccountsInZone(id: string): Promise<number> {
    return AccountModel.countDocuments({ primaryZoneId: new Types.ObjectId(id) });
  },

  async countJobsInZone(id: string): Promise<number> {
    return JobModel.countDocuments({ zoneId: new Types.ObjectId(id) });
  },

  async countLeadsInZone(id: string): Promise<number> {
    return LeadModel.countDocuments({ zoneId: new Types.ObjectId(id) });
  },

  /* ── Invoice templates (M7.5) ──────────────────────────────────────────── */

  async findInvoiceTemplate(id: string): Promise<{ id: string; name: string } | null> {
    if (!isObjectId(id)) return null;
    const template = await InvoiceTemplateModel.findById(id).lean<{
      _id: Types.ObjectId;
      name: string;
    }>();
    return template ? { id: template._id.toHexString(), name: template.name } : null;
  },

  /**
   * A template with this name, ignoring case — the guard that keeps two
   * templates from sharing a name now that the name is no longer the id.
   */
  async findInvoiceTemplateByName(name: string): Promise<{ id: string } | null> {
    const template = await InvoiceTemplateModel.findOne({ name: name.trim() })
      .collation({ locale: 'en', strength: 2 })
      .select({ _id: 1 })
      .lean<{ _id: Types.ObjectId }>();
    return template ? { id: template._id.toHexString() } : null;
  },

  async countAccountsOnTemplate(id: string): Promise<number> {
    if (!isObjectId(id)) return 0;
    return AccountModel.countDocuments({ invoiceTemplateId: new Types.ObjectId(id) });
  },

  /** A new template; Mongo gives it its id (5 Nov). */
  async createInvoiceTemplate(input: InvoiceTemplateWrite): Promise<string> {
    const created = await InvoiceTemplateModel.create({ ...input });
    return created._id.toHexString();
  },

  async updateInvoiceTemplate(id: string, input: InvoiceTemplateWrite): Promise<void> {
    if (!isObjectId(id)) return;
    await InvoiceTemplateModel.updateOne({ _id: new Types.ObjectId(id) }, { $set: { ...input } });
  },

  async deleteInvoiceTemplate(id: string): Promise<void> {
    if (!isObjectId(id)) return;
    await InvoiceTemplateModel.deleteOne({ _id: new Types.ObjectId(id) });
  },

  /**
   * The template an invoice should print on, resolved for one account.
   *
   * ── Why the fallback is by BRAND and not just "the first one" ────────────
   * An account with no template named still has to render, and rendering it on
   * whichever row sorted first would put an EasyLift invoice on PlastaGo
   * letterhead. Falling back within the brand keeps the letterhead right even
   * when nobody has chosen; only a brand with no templates at all returns null,
   * and that is a configuration gap the caller reports rather than papers over.
   */
  async resolveTemplateFor(
    accountTemplateId: string | null,
    brandId: BrandId,
  ): Promise<InvoiceTemplate | null> {
    const settings = await this.get();
    const templates = settings.invoicing.templates;

    /*
     * ⚠️ The customer's chosen template only where it is THIS invoice's brand
     * (6 Nov). The brand now comes from the freight item, so a PlastaGo
     * customer's brick pickup is a BrickGo invoice — and their PlastaGo
     * template must not put PlastaGo letterhead on it. Otherwise the brand's own.
     */
    const named =
      accountTemplateId === null
        ? undefined
        : templates.find(
            (template) => template.id === accountTemplateId && template.brandId === brandId,
          );

    return named ?? templates.find((template) => template.brandId === brandId) ?? null;
  },

  /* ── Rate cards (M6.1) ─────────────────────────────────────────────────── */

  async findRateCard(
    id: RateCardId,
  ): Promise<{ id: RateCardId; label: string; effectiveFrom: string; isDefault: boolean } | null> {
    if (!isObjectId(id)) return null;
    const card = await RateCardModel.findById(id).lean<RawRateCard>();
    if (!card) return null;
    return {
      id: card._id.toHexString(),
      label: card.label,
      effectiveFrom: isoDay(card.effectiveFrom),
      isDefault: card.isDefault === true,
    };
  },

  /**
   * A card with this name, ignoring case — the guard that keeps two cards from
   * sharing a name now that the name is no longer the id (5 Nov).
   */
  async findRateCardByLabel(label: string): Promise<{ id: RateCardId } | null> {
    const card = await RateCardModel.findOne({ label: label.trim() })
      .collation({ locale: 'en', strength: 2 })
      .select({ _id: 1 })
      .lean<{ _id: Types.ObjectId }>();
    return card ? { id: card._id.toHexString() } : null;
  },

  /** The fallback card's id, or null on an install with none marked. */
  async defaultRateCardId(): Promise<RateCardId | null> {
    return defaultRateCardId();
  },

  /**
   * Marks a card as the fallback — only while none is (one at most; the
   * partial unique index enforces it). For setup scripts on an empty install.
   */
  async markDefaultRateCard(id: RateCardId): Promise<boolean> {
    if (!isObjectId(id) || (await defaultRateCardId()) !== null) return false;
    const result = await RateCardModel.updateOne(
      { _id: new Types.ObjectId(id) },
      { $set: { isDefault: true } },
    );
    return result.modifiedCount === 1;
  },

  /** Every card id that exists, for validating an account's selection. */
  async rateCardIds(): Promise<string[]> {
    const cards = await RateCardModel.find()
      .select({ _id: 1 })
      .lean<Array<{ _id: Types.ObjectId }>>();
    return cards.map((card) => card._id.toHexString());
  },

  /** How many accounts name this card. Blocks a delete that would orphan them. */
  async countAccountsOnRateCard(id: RateCardId): Promise<number> {
    if (!isObjectId(id)) return 0;
    return AccountModel.countDocuments({ rateCardId: new Types.ObjectId(id) });
  },

  /**
   * The ready date of the EARLIEST job this card has invoiced, or null.
   *
   * ⚠️ The guard that stops a back-dated schedule disagreeing with a document
   * in a builder's accounts payable system. Read off the job's own frozen
   * snapshot rather than by joining through accounts, because an account may
   * have been moved to a different card since — the question is which jobs this
   * card actually PRICED, not which accounts point at it today.
   *
   * `not-invoiced` and `awaiting-po` are excluded: nothing has left the
   * building for those, so re-pricing them is a correction rather than a
   * contradiction.
   */
  async earliestInvoicedDateOnCard(id: RateCardId): Promise<string | null> {
    if (!isObjectId(id)) return null;
    const earliest = await JobModel.findOne({
      'appliedRate.rateCardId': new Types.ObjectId(id),
      invoiceStatus: { $in: ['invoiced', 'paid'] },
    })
      .sort({ readyDate: 1 })
      .select({ readyDate: 1 })
      .lean<{ readyDate: string }>();

    return earliest?.readyDate ?? null;
  },

  /**
   * How many job charges carry this code.
   *
   * Blocks deleting a charge that is already on somebody's invoice — the row
   * would keep its code and lose its name, so a reprinted invoice would show a
   * slug where a description belongs.
   */
  async countChargesWithCode(code: string): Promise<number> {
    return JobChargeModel.countDocuments({ code });
  },

  /**
   * The start dates of every schedule on a card, ascending.
   *
   * The service needs these to reject an overlapping or duplicate window, and
   * one small projected read beats loading the rate rows themselves.
   */
  async scheduleStarts(id: RateCardId): Promise<string[]> {
    const rows = await ZoneRateModel.find({ rateCardId: id })
      .select({ effectiveFrom: 1 })
      .lean<Array<{ effectiveFrom: Date }>>();

    const unique = new Set(rows.map((row) => isoDay(row.effectiveFrom)));
    return [...unique].sort();
  },

  /**
   * Create a card and its opening schedule as one unit.
   *
   * ⚠️ The card is written FIRST and the rates second, so a failure between the
   * two leaves a card with no schedule — which prices nothing and falls back to
   * `default` — rather than orphan rate rows pointing at a card that does not
   * exist. Of the two partial states that is the recoverable one: the
   * administrator sees the card and issues its schedule again.
   */
  async createRateCard(input: {
    label: string;
    effectiveFrom: string;
    zones: readonly ZoneRateInput[];
  }): Promise<RateCardId> {
    const card = await RateCardModel.create({
      label: input.label,
      effectiveFrom: startOfSydneyDay(input.effectiveFrom),
      effectiveTo: null,
    });
    const id = card._id.toHexString();

    await insertSchedule(id, input.effectiveFrom, input.zones);
    return id;
  },

  async renameRateCard(id: RateCardId, label: string): Promise<void> {
    await RateCardModel.updateOne({ _id: id }, { $set: { label } });
  },

  /**
   * Issue a new schedule (M6.2) — the only way a rate ever changes.
   *
   * ── Why the previous schedule is closed rather than replaced ──────────────
   * The open row's window is narrowed to end the day before the new one starts,
   * and the new rows are inserted alongside it. Nothing that priced a job is
   * mutated, so a job priced last March still resolves to March's row and its
   * frozen snapshot still matches what the rate tables say.
   *
   * The close happens BEFORE the insert because `card_zone_open_unique` allows
   * only one open row per card and zone — doing it the other way round would
   * hit a duplicate key. That ordering also means a failure between the two
   * leaves the card with a closed schedule and no successor, which prices
   * nothing and falls back to `default`: visible, and safer than two rows both
   * claiming today.
   */
  /**
   * Where a card has no price for a zone (20 Nov) — the windows in force today
   * or starting later that lack a row for it, and how many such windows the
   * card has at all. A zone created without prices lacks every one; a card
   * with no prices at all has none to fill.
   */
  async zoneRateGaps(
    rateCardId: RateCardId,
    zoneId: string,
  ): Promise<{ windows: number; gaps: Array<{ from: Date; to: Date | null }> }> {
    if (!isObjectId(rateCardId) || !isObjectId(zoneId)) return { windows: 0, gaps: [] };
    const today = startOfSydneyDay(todayInSydney());
    const windows = await ZoneRateModel.aggregate<{
      _id: { from: Date; to: Date | null };
      zones: Types.ObjectId[];
    }>([
      {
        $match: {
          rateCardId: new Types.ObjectId(rateCardId),
          $or: [{ effectiveTo: null }, { effectiveTo: { $gte: today } }],
        },
      },
      {
        $group: {
          _id: { from: '$effectiveFrom', to: '$effectiveTo' },
          zones: { $addToSet: '$zoneId' },
        },
      },
      { $sort: { '_id.from': 1 } },
    ]);
    const zone = new Types.ObjectId(zoneId);
    return {
      windows: windows.length,
      gaps: windows
        .filter((window) => !window.zones.some((id) => id.equals(zone)))
        .map((window) => ({ from: window._id.from, to: window._id.to ?? null })),
    };
  },

  /**
   * "Set prices" for a zone (20 Nov): one row per gap from `zoneRateGaps`, each
   * with its window's own dates, so the card's windows still tile and removing
   * a later schedule reopens this row with the rest. Nothing existing is
   * touched and nothing is written into a past window.
   */
  async fillZoneRates(
    rateCardId: RateCardId,
    rate: ZoneRateInput,
    gaps: ReadonlyArray<{ from: Date; to: Date | null }>,
    session?: ClientSession,
  ): Promise<void> {
    for (const gap of gaps) {
      await insertZoneRows(rateCardId, [rate], gap.from, gap.to, session);
    }
  },

  async issueSchedule(
    id: RateCardId,
    effectiveFrom: string,
    zones: readonly ZoneRateInput[],
  ): Promise<void> {
    const from = startOfSydneyDay(effectiveFrom);
    /** The last instant of the day before — 23:59:59.999 in Sydney. */
    const endOfPreviousDay = new Date(from.getTime() - 1);

    /*
     * ⚠️ The new schedule may be going in BEFORE an existing one, not only
     * after it — back-dating a rate that was keyed wrong is a legitimate fix,
     * and the service allows it while nothing has been invoiced.
     *
     * So this cannot simply "close whatever is open and append". Doing that
     * left the later schedule open AND opened a second one, which
     * `card_zone_open_unique` rejects outright — the whole write would fail
     * with a duplicate-key error the caller cannot read. Found in QA by
     * reasoning through the index rather than by a test, because the in-memory
     * fake does not enforce indexes.
     *
     * The rule that holds in both directions: a schedule runs until the day
     * before the NEXT one starts, and only the last schedule is open-ended.
     */
    const next = await ZoneRateModel.findOne({ rateCardId: id, effectiveFrom: { $gt: from } })
      .sort({ effectiveFrom: 1 })
      .select({ effectiveFrom: 1 })
      .lean<{ effectiveFrom: Date }>();

    /*
     * Cut the window that currently covers this date, if there is one: it now
     * ends the day before. Narrowed to rows starting BEFORE the new one, so a
     * later schedule is never touched, and to rows still running ON that date
     * — open, or bounded by a later schedule — so a window that already ended
     * keeps its dates.
     *
     * ⚠️ Not only open rows (QA, 26 Nov). Going in between two schedules, the
     * window covering the date is already bounded by the later one; leaving it
     * alone made it overlap the new schedule, and Price history showed
     * "23 Nov to 25 Nov" beside "25 Nov to 25 Nov".
     */
    await ZoneRateModel.updateMany(
      {
        rateCardId: id,
        effectiveFrom: { $lt: from },
        $or: [{ effectiveTo: null }, { effectiveTo: { $gte: from } }],
      },
      { $set: { effectiveTo: endOfPreviousDay } },
    );

    await insertSchedule(
      id,
      effectiveFrom,
      zones,
      // Open-ended only when nothing follows it. Otherwise bounded to the day
      // before the next schedule, so the windows tile with no gap or overlap.
      next ? new Date(next.effectiveFrom.getTime() - 1) : null,
    );
  },

  /**
   * Delete a card and every schedule under it.
   *
   * Only reachable once the service has established that no account names it
   * and it is not `default`. Jobs are unaffected: each carries its own frozen
   * rate snapshot, so an invoice reprinted after this still shows the figures it
   * was raised on.
   */
  async deleteRateCard(id: RateCardId): Promise<void> {
    await deleteItemPricesOf({ rateCardId: id });
    // Its own additional-charge prices go with it (16 Nov).
    await RateCardServicePriceModel.deleteMany({ rateCardId: id });
    await ZoneRateModel.deleteMany({ rateCardId: id });
    await RateCardModel.deleteOne({ _id: id });
  },

  /* ── Additional services (M6.5) ────────────────────────────────────────── */

  /**
   * `code` is the one the service settled on — made from the name for the
   * office's own type, or the built-in being put back (27 Nov).
   */
  async createAdditionalService(
    input: Omit<AdditionalServiceCreate, 'code'> & { code: string },
    origin: { driverRaisable: boolean; systemGenerated: boolean },
  ): Promise<void> {
    await AdditionalServiceModel.create({
      code: input.code,
      label: input.label,
      kind: input.kind,
      value: toDecimal128(input.value),
      requiresApproval: input.requiresApproval,
      xeroAccountCode: blankToNull(input.xeroAccountCode),
      xeroItemCode: blankToNull(input.xeroItemCode),
      /*
       * Neither of these is settable from a request.
       *
       * `systemGenerated` means "derived by code that exists" — see the note on
       * the create schema. `driverRaisable` is false for the office's own
       * types because the driver app decides what it offers from the screens
       * it ships, never from this column; a new charge therefore reaches no
       * phone, which is the truth rather than a default. A built-in put back
       * gets the values it was seeded with.
       */
      driverRaisable: origin.driverRaisable,
      systemGenerated: origin.systemGenerated,
      active: true,
    });
  },

  async updateAdditionalService(code: string, input: AdditionalServiceUpdate): Promise<void> {
    await AdditionalServiceModel.updateOne(
      { code },
      {
        $set: {
          label: input.label,
          value: toDecimal128(input.value),
          requiresApproval: input.requiresApproval,
          // Left out of the request: unchanged (16 Nov).
          ...(input.xeroAccountCode !== undefined
            ? { xeroAccountCode: blankToNull(input.xeroAccountCode) }
            : {}),
          ...(input.xeroItemCode !== undefined
            ? { xeroItemCode: blankToNull(input.xeroItemCode) }
            : {}),
          // `driverRaisable` is deliberately absent — see the create above.
        },
      },
    );
  },

  async deleteAdditionalService(code: string): Promise<void> {
    const service = await AdditionalServiceModel.findOne({ code }, { _id: 1 }).lean();
    if (!service) return;
    // Every card's own price for it goes too (16 Nov) — a price for nothing.
    await RateCardServicePriceModel.deleteMany({ additionalServiceId: service._id });
    await AdditionalServiceModel.deleteOne({ _id: service._id });
  },

  /**
   * Take the next number in a sequence, atomically.
   *
   * ⚠️ One round trip that both reads and reserves. Reading then writing would
   * hand the same job number to two simultaneous bookings, and M1.4 is explicit
   * that these continue from TransVirtual and must never collide.
   *
   * ── Why this is a pipeline update and not a plain `$inc` ──────────────────
   * Because a plain `$inc` is wrong the first time a NEW sequence is added to a
   * settings document that already exists. `$inc` on a missing field creates it
   * at 1 and reports no previous value, so the caller both fails AND leaves the
   * sequence restarted at 1.
   *
   * Harmless for run numbers, which start at 1 anyway. Not harmless for
   * invoices: M1.4 says they continue from ~104,100 and must NEVER restart,
   * because three years of numbers are quoted in builders' AP systems. Found in
   * QA when `nextRunNumber` was added to an already-seeded document — the first
   * run creation after deploy returned a 500.
   *
   * `$ifNull` folds the seed default into the same atomic update, so a missing
   * field starts where it is supposed to and there is no window in which two
   * callers could both initialise it.
   */
  async takeNextNumber(field: SequenceField): Promise<number> {
    const start = SEQUENCE_STARTS[field];

    const reserve = (): Promise<Record<string, number> | null> =>
      SettingsModel.findOneAndUpdate(
        { _id: SETTINGS_SINGLETON_ID },
        [{ $set: { [field]: { $add: [{ $ifNull: [`$${field}`, start] }, 1] } } }],
        {
          // `before` so the caller gets the number it reserved rather than the one
          // after it — off-by-one here is a permanently skipped invoice number.
          returnDocument: 'before',
          projection: { [field]: 1 },
          // Mongoose 9 requires opting in before it will send an array as an
          // aggregation pipeline; without it the driver rejects the update.
          updatePipeline: true,
        },
      ).lean<Record<string, number>>();

    let updated = await reserve();

    if (!updated) {
      /*
       * No settings document yet — a brand-new database, not a broken one.
       *
       * This used to refuse the booking and say to run `seed:settings`. That
       * script REFUSES to run with NODE_ENV=production, so on a fresh
       * production database the instruction could not be followed and the
       * first job anyone raised returned a 500. An install can create its own
       * singleton; it should not need a script to exist.
       *
       * ⚠️ A PLAIN update, deliberately — NOT the pipeline above. Mongoose
       * applies schema defaults on an upsert-insert only for a non-pipeline
       * update, so this writes a COMPLETE document: `slaBusinessDays`,
       * `defaultPaymentTermsDays`, `splitAdditionalCharges` and every sequence.
       * A pipeline upsert would write `_id` and this one sequence alone, and
       * `get()` would then hand `undefined` to fields its contract declares
       * required — which is what takes the settings screen down.
       *
       * `assumedCostPerJob` is stated because it has no schema default: a cost
       * per job is a real figure somebody supplies, and zero reads as "not set
       * yet" rather than as a claim that jobs are free. The same value `get()`
       * already falls back to.
       */
      try {
        await SettingsModel.updateOne(
          { _id: SETTINGS_SINGLETON_ID },
          { $setOnInsert: { assumedCostPerJob: toDecimal128('0') } },
          { upsert: true },
        );
      } catch (error) {
        /*
         * Two first bookings at once: both find no document, both insert, and
         * the loser gets a duplicate key on `_id`. The document it wanted now
         * exists, which is all this step was for, so the reserve below can
         * proceed. Anything else is a real failure and still throws.
         */
        const code = (error as { code?: unknown } | null)?.code;
        if (code !== 11000) throw error;
      }

      updated = await reserve();
    }

    /*
     * Still nothing means the document was created and then disappeared between
     * two round trips. Not a state a caller can do anything about — and
     * returning `start` here would hand the SAME number to every booking that
     * followed, which is the one outcome worse than a failed booking.
     */
    if (!updated) {
      throw new Error(`Could not reserve ${field} — the settings document is missing`);
    }

    // Undefined here means the field was missing and the pipeline above has just
    // initialised it, so the number this caller reserved is the sequence's start.
    return updated[field] ?? start;
  },

  /**
   * M2.4a — the SLA, on its own.
   *
   * There is no `saveGeneral` counterpart: the settings screen no longer offers
   * the SLA, so this value changes by seed or migration only.
   *
   * A one-field read rather than `get()` because the three callers that price a
   * target date need this number and nothing else — handing a job service the
   * whole settings tree is how a domain quietly starts depending on the
   * invoice footer.
   */
  async slaBusinessDays(): Promise<number> {
    const scalars = await SettingsModel.findById(SETTINGS_SINGLETON_ID)
      .select({ slaBusinessDays: 1 })
      .lean<{ slaBusinessDays: number }>();

    /*
     * Same fallback as `get()`, and the same reasoning: this is a PROMISED DATE,
     * not a price. A brand-new install has no settings document yet, and
     * refusing to say when a pickup is due — on the very first booking, before
     * anyone has had a chance to set the number — is a worse answer than the
     * schema default that document would be created with anyway.
     *
     * Five business days is that schema default, not a figure invented here.
     */
    return scalars?.slaBusinessDays ?? 5;
  },

  /**
   * Save the invoicing block.
   *
   * ── Why the list is written out rather than spread ────────────────────────
   * `$set: input` would also write `templates` and `certificateSignatureUrl`,
   * which are not scalars on this document — one is its own collection and the
   * other is a derived link. Naming each field is what keeps a read-shaped
   * object from being written back verbatim.
   *
   * The letterhead is not here: it moved to the brand (2 Nov).
   */
  async saveInvoicing(input: InvoicingSettings): Promise<void> {
    await SettingsModel.updateOne(
      { _id: SETTINGS_SINGLETON_ID },
      {
        $setOnInsert: ON_FIRST_WRITE,
        $set: {
          splitAdditionalCharges: input.splitAdditionalCharges,
          /*
           * ⚠️ The signature KEY is absent from this write on purpose.
           *
           * It follows the logo's arrangement exactly: the browser PUTs the
           * image to storage first, and only a successful upload changes what
           * the certificates print. Including it here would let a stale form
           * post blank the signature of a document already being issued.
           */
          certificateSignatureName: input.certificateSignatureName,
          certificateSignatureTitle: input.certificateSignatureTitle,
        },
      },
      SINGLETON_UPSERT,
    );
  },

  /**
   * M9.5 — point the certificates at a signature image, or take it away.
   *
   * Separate from `saveInvoicing` because the bytes and the record are written
   * at different moments: the browser PUTs the image to storage first, and only
   * a successful upload should change what the certificates print. (The logo
   * that used to sit beside this moved to the brand, 2 Nov.)
   */
  async setCertificateSignatureKey(key: string): Promise<void> {
    await SettingsModel.updateOne(
      { _id: SETTINGS_SINGLETON_ID },
      { $setOnInsert: ON_FIRST_WRITE, $set: { certificateSignatureKey: key } },
      SINGLETON_UPSERT,
    );
  },

  /** The stored signature key, or an empty string. */
  async certificateSignatureKey(): Promise<string> {
    const row = await SettingsModel.findById(SETTINGS_SINGLETON_ID)
      .select({ certificateSignatureKey: 1 })
      .lean<{ certificateSignatureKey?: string }>();
    return row?.certificateSignatureKey ?? '';
  },

  /** Every driver list, each falling back to its built-in options until first saved. */
  async driverLists(): Promise<DriverLists> {
    const rows =
      await DriverListModel.find().lean<{ _id: DriverListName; options: DriverListOption[] }[]>();
    const lists: DriverLists = { ...DRIVER_LIST_DEFAULTS };
    for (const row of rows) {
      lists[row._id] = row.options.map(({ key, label, active }) => ({ key, label, active }));
    }
    return lists;
  },

  async saveDriverList(
    name: DriverListName,
    options: readonly DriverListOption[],
    updatedBy: { userId: string | null; name: string },
  ): Promise<void> {
    const updatedById =
      updatedBy.userId && Types.ObjectId.isValid(updatedBy.userId)
        ? new Types.ObjectId(updatedBy.userId)
        : null;
    await DriverListModel.updateOne(
      { _id: name },
      { $set: { options, updatedById, updatedBy: updatedBy.name } },
      { upsert: true },
    );
  },

  /**
   * Remove one rate schedule — the undo for a start date keyed wrong.
   *
   * ── Why the previous schedule has to be reopened ──────────────────────────
   * Issuing this one CLOSED the schedule before it, at the day before this
   * start. Deleting the row without undoing that close would leave the card
   * with a gap: every job dated after the old schedule's new end would price
   * against nothing, and `resolveRate` would refuse the booking with "no rate
   * covers this date" — on a card that looks complete on screen.
   *
   * So the previous schedule is re-extended to whatever this one was bounded
   * by, which is `null` when this was the last. That restores exactly the
   * state that existed before it was issued.
   */
  async deleteSchedule(id: RateCardId, effectiveFrom: string): Promise<boolean> {
    const from = startOfSydneyDay(effectiveFrom);

    const doomed = await ZoneRateModel.find({ rateCardId: id, effectiveFrom: from })
      .select({ effectiveTo: 1 })
      .lean<Array<{ effectiveTo: Date | null }>>();

    /*
     * Read BEFORE the delete, because the window this schedule occupied is what
     * the previous one has to be re-extended to. One row per zone, all sharing
     * the same window, so the first answers for all three.
     */
    const vacatedEnd = doomed[0]?.effectiveTo;
    if (vacatedEnd === undefined) return false;

    await deleteItemPricesOf({ rateCardId: id, effectiveFrom: from });
    await ZoneRateModel.deleteMany({ rateCardId: id, effectiveFrom: from });

    /*
     * The row that ran up to the day before this one. Reopened to this
     * schedule's own end so the windows tile exactly as they did before.
     */
    const previous = await ZoneRateModel.findOne({
      rateCardId: id,
      effectiveFrom: { $lt: from },
    })
      .sort({ effectiveFrom: -1 })
      .select({ effectiveFrom: 1 })
      .lean<{ effectiveFrom: Date }>();

    if (previous) {
      await ZoneRateModel.updateMany(
        { rateCardId: id, effectiveFrom: previous.effectiveFrom },
        { $set: { effectiveTo: vacatedEnd } },
      );
    }

    return true;
  },

  /** Seeds the platform. Idempotent, so it is safe to run on every deploy. */
  async seed(data: {
    /**
     * Matched by LABEL (5 Nov): a card has a Mongo id now, minted on first
     * insert, so the label is the seed's only stable handle. `key` is the
     * seed's own name for the card, used by `zoneRates` below.
     */
    rateCards: Array<{ key: string; label: string; effectiveFrom: Date; isDefault?: boolean }>;
    /**
     * The zones themselves, written BEFORE the rates below.
     *
     * Keyed on `slug`, because that is the only stable handle a seed has — the
     * `_id` is minted by Mongo on first insert and must survive a re-run.
     */
    zones: Array<{ slug: string; label: string; displayOrder: number }>;
    zoneRates: Array<{
      /** The `key` of one of `rateCards` above. */
      rateCardKey: string;
      zoneId: Zone;
      serviceCharge: string;
      ratePerM2: string;
      /** Which schedule these figures open. `YYYY-MM-DD`. */
      effectiveFrom: string;
    }>;
    /*
     * `deletable` is omitted: it is COMPUTED on read from the protected-code
     * list, not stored. A seed that had to supply it would be asserting a
     * policy the read already owns, and the two would drift.
     */
    /** Xero codes are optional here: the seed and the TransVirtual import carry none. */
    additionalServices: Array<
      Pick<
        AdditionalServiceSetting,
        | 'code'
        | 'label'
        | 'kind'
        | 'value'
        | 'requiresApproval'
        | 'driverRaisable'
        | 'systemGenerated'
      > &
        Partial<Pick<AdditionalServiceSetting, 'xeroAccountCode' | 'xeroItemCode'>>
    >;
    /*
     * `assignedAccountCount` and `deletable` are counted on read, so the seed
     * does not state them — the same split as `deletable` on a charge above.
     */
    /** Matched by NAME, for the same reason as the cards. */
    invoiceTemplates: Array<Omit<InvoiceTemplate, 'id' | 'assignedAccountCount' | 'deletable'>>;
    assumedCostPerJob: string;
  }): Promise<{ rateCardIds: Record<string, RateCardId> }> {
    /*
     * Zones first, and awaited on their own before anything below runs.
     *
     * ⚠️ Parent before children, the same rule `lib/transaction.ts` states: a
     * seed that died between the two leaves zones with no rates — visible on
     * the settings screen and fixable there — rather than rate rows referencing
     * a zone nobody can see.
     *
     * `$setOnInsert` on every field: the seed INSTALLS a zone, it does not own
     * one. Re-running must not rename a zone the office has since renamed, or
     * drag it back to the position it was seeded in.
     */
    await Promise.all(
      data.zones.map((zone) =>
        ZoneModel.updateOne(
          { slug: zone.slug },
          {
            $setOnInsert: {
              label: zone.label,
              displayOrder: zone.displayOrder,
              archived: false,
            },
          },
          { upsert: true },
        ),
      ),
    );

    // `$setOnInsert` so re-running never resets a sequence that has already
    // issued numbers, or overwrites a setting the office has since changed.
    await SettingsModel.updateOne(
      { _id: SETTINGS_SINGLETON_ID },
      { $setOnInsert: { assumedCostPerJob: toDecimal128(data.assumedCostPerJob) } },
      { upsert: true },
    );

    /*
     * Cards one at a time, because the rate rows need their ids. `$setOnInsert`
     * on everything: the seed installs a card, it does not own one, so a re-run
     * never renames a card the office renamed. Only one card may be the
     * fallback, so `isDefault` is set only while no card has it yet.
     */
    const rateCardIds: Record<string, RateCardId> = {};
    let hasDefault = (await defaultRateCardId()) !== null;
    for (const card of data.rateCards) {
      const makeDefault = card.isDefault === true && !hasDefault;
      const stored = await RateCardModel.findOneAndUpdate(
        { label: card.label },
        {
          $setOnInsert: {
            label: card.label,
            effectiveFrom: card.effectiveFrom,
            effectiveTo: null,
            isDefault: makeDefault,
          },
        },
        { upsert: true, new: true, projection: { _id: 1 } },
      ).lean<{ _id: Types.ObjectId }>();
      if (!stored) throw new Error(`rate card "${card.label}" was not written`);
      rateCardIds[card.key] = stored._id.toHexString();
      if (makeDefault) hasDefault = true;
    }

    await Promise.all([
      /*
       * Keyed on the START DATE as well as the card and zone, because a rate
       * row is a schedule VERSION now. Without `effectiveFrom` in the filter,
       * re-running the seed after an administrator had issued a new schedule
       * would upsert the seeded figures on top of the newest row and quietly
       * undo a price change.
       *
       * `$setOnInsert` on `effectiveTo` for the same reason: the seed opens a
       * schedule, and re-running must not reopen one that has since been closed.
       */
      ...data.zoneRates.map((rate) =>
        ZoneRateModel.updateOne(
          {
            rateCardId: new Types.ObjectId(cardIdOf(rateCardIds, rate.rateCardKey)),
            zoneId: rate.zoneId,
            effectiveFrom: startOfSydneyDay(rate.effectiveFrom),
          },
          {
            $set: {
              serviceCharge: toDecimal128(rate.serviceCharge),
              ratePerM2: toDecimal128(rate.ratePerM2),
            },
            $setOnInsert: { effectiveTo: null },
          },
          { upsert: true },
        ),
      ),
      ...data.additionalServices.map((service) =>
        AdditionalServiceModel.updateOne(
          { code: service.code },
          {
            $set: {
              label: service.label,
              kind: service.kind,
              value: toDecimal128(service.value),
              requiresApproval: service.requiresApproval,
              driverRaisable: service.driverRaisable,
              systemGenerated: service.systemGenerated,
            },
          },
          { upsert: true },
        ),
      ),
      ...data.invoiceTemplates.map((template) =>
        InvoiceTemplateModel.updateOne(
          { name: template.name },
          {
            /*
             * ⚠️ `$setOnInsert`, not `$set`.
             *
             * Every one of these is editable on the settings screen, so
             * re-running the seed after an administrator renamed a template or
             * changed its accent colour must not quietly undo that. The seed
             * INSTALLS the five templates; it does not own them afterwards.
             */
            $setOnInsert: {
              name: template.name,
              brandId: template.brandId,
              showsWeight: template.showsWeight,
              layout: template.layout,
              accentColour: template.accentColour,
            },
          },
          { upsert: true },
        ),
      ),
    ]);

    return { rateCardIds };
  },
};

/** The id the seed gave a card, by its seed key. */
function cardIdOf(ids: Record<string, RateCardId>, key: string): RateCardId {
  const id = ids[key];
  if (!id) throw new Error(`seed: no rate card with the key "${key}"`);
  return id;
}

/**
 * The card every other card falls back to (`isDefault`) — the one the old code
 * named `default`. One indexed read; null on an install with none marked.
 */
async function defaultRateCardId(): Promise<RateCardId | null> {
  const card = await RateCardModel.findOne({ isDefault: true })
    .select({ _id: 1 })
    .lean<{ _id: Types.ObjectId }>();
  return card ? card._id.toHexString() : null;
}

/** How many accounts each rate card prices. One grouped query, not one per card. */
async function countAccountsPerRateCard(): Promise<Map<string, number>> {
  const rows = await AccountModel.aggregate<{ _id: unknown; count: number }>([
    { $group: { _id: '$rateCardId', count: { $sum: 1 } } },
  ]);
  // The group key is the ObjectId itself — keyed by its hex, as the cards are.
  return new Map(rows.map((row) => [String(row._id), row.count]));
}

/**
 * How many accounts each invoice template is assigned to (M7.5).
 *
 * ⚠️ Accounts with a null `invoiceTemplateId` are EXCLUDED, not bucketed under
 * the brand default they will actually render with. The count exists to answer
 * "can this template be deleted?", and an account that merely falls back to a
 * template is not stranded when it disappears — one that names it is.
 */
async function countAccountsPerTemplate(): Promise<Map<string, number>> {
  const rows = await AccountModel.aggregate<{ _id: unknown; count: number }>([
    { $match: { invoiceTemplateId: { $ne: null } } },
    { $group: { _id: '$invoiceTemplateId', count: { $sum: 1 } } },
  ]);

  return new Map(rows.filter((row) => row._id !== null).map((row) => [String(row._id), row.count]));
}

/**
 * The one rate row whose window contains `onDate`.
 *
 * ── Why the query is written this way ─────────────────────────────────────
 * Both bounds are INCLUSIVE, and `effectiveTo: null` has to be treated as
 * "no upper bound" rather than as a comparable value — a plain `$gte` on a null
 * field matches nothing in Mongo, which would silently make every open-ended
 * schedule invisible and send every job to the `default` fallback.
 *
 * `$lte` on `effectiveFrom` against the START of the Sydney day means a job
 * dated exactly on a schedule's first day gets the new schedule, which is what
 * "effective from 1 October" means to the person who typed it.
 *
 * The sort is defensive: `card_zone_open_unique` already makes two matching
 * rows impossible, but if a migration ever left one behind, taking the latest
 * start is the same answer a human would give.
 */
async function findRateOn(
  rateCardId: RateCardId,
  zoneId: Zone,
  onDate: string,
): Promise<RawZoneRate | null> {
  /*
   * ⚠️ Not an id at all — answer "no rate" rather than throwing.
   *
   * Mongoose casts this value into the query, and `new ObjectId('sydney')`
   * throws. A caller holding a stale zone deserves the 503 that says no rate is
   * configured, which the office can act on, rather than a 500 that says
   * nothing.
   */
  if (!isObjectId(zoneId) || !isObjectId(rateCardId)) return null;
  const zoneObjectId = new Types.ObjectId(zoneId);

  const at = startOfSydneyDay(onDate);

  return ZoneRateModel.findOne({
    rateCardId: new Types.ObjectId(rateCardId),
    zoneId: zoneObjectId,
    effectiveFrom: { $lte: at },
    $or: [{ effectiveTo: null }, { effectiveTo: { $gte: at } }],
  })
    .sort({ effectiveFrom: -1 })
    .lean<RawZoneRate>();
}

/**
 * The rows for one schedule.
 *
 * `effectiveTo` is a parameter rather than always `null` because a back-dated
 * schedule is bounded by the one that follows it — see the note in
 * `issueSchedule`. Only the newest schedule is genuinely open-ended.
 */
async function insertSchedule(
  rateCardId: RateCardId,
  effectiveFrom: string,
  zones: readonly ZoneRateInput[],
  effectiveTo: Date | null = null,
): Promise<void> {
  await insertZoneRows(rateCardId, zones, startOfSydneyDay(effectiveFrom), effectiveTo);
}

/**
 * Zone rows for one window of one card, with their item prices and item rates.
 * A whole schedule is one call; "Set prices" on a new zone (20 Nov) is one call
 * per window it fills, with that window's own dates.
 */
async function insertZoneRows(
  rateCardId: RateCardId,
  zones: readonly ZoneRateInput[],
  from: Date,
  effectiveTo: Date | null,
  session?: ClientSession,
): Promise<void> {
  const options = session ? { session } : {};

  const rows = await ZoneRateModel.insertMany(
    zones.map((rate) => {
      const fixed = rate.weightChargeKind === 'fixed';
      return {
        rateCardId,
        zoneId: rate.zoneId,
        serviceCharge: toDecimal128(rate.serviceCharge),
        // A fixed line never multiplies, so its m² rate is stored as zero
        // rather than as a figure nothing reads and somebody might trust.
        ratePerM2: toDecimal128(rate.weightChargeKind === 'per-m2' ? rate.ratePerM2 : '0'),
        // Per kg (16 Nov) — kept only on a per-kg line, like the m² rate on a per-m² one.
        ratePerKg: toDecimal128(rate.weightChargeKind === 'per-kg' ? (rate.ratePerKg ?? '0') : '0'),
        weightChargeKind: rate.weightChargeKind,
        fixedWeightCharge:
          fixed && rate.fixedWeightCharge !== null ? toDecimal128(rate.fixedWeightCharge) : null,
        effectiveFrom: from,
        effectiveTo,
      };
    }),
    options,
  );

  // Each zone's set-price item prices, against the row just written for it.
  const itemPrices = zones.flatMap((rate, index) => {
    const row = rows[index];
    return row
      ? rate.itemPrices.map((itemPrice) => ({
          zoneRateId: row._id,
          freightItemId: new Types.ObjectId(itemPrice.freightItemId),
          price: toDecimal128(itemPrice.price),
        }))
      : [];
  });
  if (itemPrices.length > 0) await FreightItemPriceModel.insertMany(itemPrices, options);

  // Each zone's Multi Rate items with their own figures (16 Nov), likewise.
  const itemRates = zones.flatMap((rate, index) => {
    const row = rows[index];
    return row
      ? rate.itemRates.map((itemRate) => {
          const fixed = itemRate.weightChargeKind === 'fixed';
          return {
            zoneRateId: row._id,
            freightItemId: new Types.ObjectId(itemRate.freightItemId),
            serviceCharge: toDecimal128(itemRate.serviceCharge),
            weightChargeKind: itemRate.weightChargeKind,
            // As on the zone row: a fixed charge never multiplies, so no m² rate is kept.
            ratePerM2: toDecimal128(
              itemRate.weightChargeKind === 'per-m2' ? itemRate.ratePerM2 : '0',
            ),
            ratePerKg: toDecimal128(
              itemRate.weightChargeKind === 'per-kg' ? (itemRate.ratePerKg ?? '0') : '0',
            ),
            fixedWeightCharge:
              fixed && itemRate.fixedWeightCharge !== null
                ? toDecimal128(itemRate.fixedWeightCharge)
                : null,
          };
        })
      : [];
  });
  if (itemRates.length > 0) await FreightItemRateModel.insertMany(itemRates, options);
}

/**
 * Removes the item prices hanging off the zone-rate rows a filter names — the
 * Single Rate prices and, since 16 Nov, the Multi Rate items' own figures.
 */
async function deleteItemPricesOf(rows: Record<string, unknown>): Promise<void> {
  const found = await ZoneRateModel.find(rows)
    .select({ _id: 1 })
    .lean<Array<{ _id: Types.ObjectId }>>();
  if (found.length === 0) return;
  const ids = found.map((row) => row._id);
  await FreightItemPriceModel.deleteMany({ zoneRateId: { $in: ids } });
  await FreightItemRateModel.deleteMany({ zoneRateId: { $in: ids } });
}

/**
 * How each zone charges the second charge on `onDate` — m², fixed or per kg —
 * for one freight item when given (its own figures win), applying the same
 * fallback to `default` that `resolveRate` does. What the forms read to know
 * whether to ask for m² or kg.
 */
async function zoneWeightKinds(
  rateCardId: RateCardId,
  onDate: string,
  freightItemId?: string,
): Promise<Map<string, WeightChargeKind>> {
  if (!isObjectId(rateCardId)) return new Map();
  const at = startOfSydneyDay(onDate);
  const fallbackId = await defaultRateCardId();
  const cards = [
    rateCardId,
    ...(fallbackId !== null && fallbackId !== rateCardId ? [fallbackId] : []),
  ];
  const rows = await ZoneRateModel.find(
    {
      rateCardId: { $in: cards.map((id) => new Types.ObjectId(id)) },
      effectiveFrom: { $lte: at },
      $or: [{ effectiveTo: null }, { effectiveTo: { $gte: at } }],
    },
    { _id: 1, rateCardId: 1, zoneId: 1, weightChargeKind: 1, effectiveFrom: 1 },
  )
    .sort({ effectiveFrom: -1 })
    .lean<Array<Pick<RawZoneRate, '_id' | 'rateCardId' | 'zoneId' | 'weightChargeKind'>>>();

  // The item's own weight charge on each of those rows, where it has one.
  const itemKind = new Map<string, WeightChargeKind>();
  if (freightItemId && isObjectId(freightItemId) && rows.length > 0) {
    const itemRates = await FreightItemRateModel.find(
      {
        zoneRateId: { $in: rows.map((row) => row._id) },
        freightItemId: new Types.ObjectId(freightItemId),
      },
      { zoneRateId: 1, weightChargeKind: 1 },
    ).lean<Array<Pick<RawItemRate, 'zoneRateId' | 'weightChargeKind'>>>();
    for (const itemRate of itemRates) {
      itemKind.set(itemRate.zoneRateId.toHexString(), itemRate.weightChargeKind ?? 'per-m2');
    }
  }

  const own = new Map<string, WeightChargeKind>();
  const fallback = new Map<string, WeightChargeKind>();
  for (const row of rows) {
    const into = String(row.rateCardId) === rateCardId ? own : fallback;
    const zone = row.zoneId.toString();
    const kind = itemKind.get(row._id.toHexString()) ?? row.weightChargeKind ?? 'per-m2';
    // Newest first, so the first row seen for a zone is the one in force.
    if (!into.has(zone)) into.set(zone, kind);
  }

  return new Map(
    [...new Set([...own.keys(), ...fallback.keys()])].map((zone) => [
      zone,
      own.get(zone) ?? fallback.get(zone) ?? 'per-m2',
    ]),
  );
}

/** A stored Multi Rate item's own figures, as the contract has them. */
function toItemRate(row: RawItemRate): FreightItemRate {
  return {
    freightItemId: row.freightItemId.toHexString(),
    serviceCharge: fromDecimal128(row.serviceCharge),
    weightChargeKind: row.weightChargeKind ?? 'per-m2',
    ratePerM2: fromDecimal128(row.ratePerM2),
    ratePerKg:
      row.ratePerKg === null || row.ratePerKg === undefined
        ? '0.00'
        : fromDecimal128(row.ratePerKg),
    fixedWeightCharge:
      row.fixedWeightCharge === null || row.fixedWeightCharge === undefined
        ? null
        : fromDecimal128(row.fixedWeightCharge),
  };
}

/**
 * A stored row's weight charge, as strings.
 *
 * Rows written before fixed pricing carry neither field, and read as per-m² —
 * exactly what they priced.
 */
function weightChargeOf(row: RawZoneRate): {
  weightChargeKind: WeightChargeKind;
  fixedWeightCharge: string | null;
  ratePerKg: string;
} {
  const read = (value: Types.Decimal128 | null | undefined) =>
    value === null || value === undefined ? null : fromDecimal128(value);

  return {
    weightChargeKind: row.weightChargeKind ?? 'per-m2',
    fixedWeightCharge: read(row.fixedWeightCharge),
    // Rows from before 16 Nov have none — zero, which no per-m² or fixed line reads.
    ratePerKg: read(row.ratePerKg) ?? '0.00',
  };
}

/** One stored charge as the contract describes it. */
/** A blank Xero code is no code. */
function blankToNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

/** A card's own price for one additional charge (16 Nov), as stored. */
interface RawCardServicePrice {
  rateCardId: Types.ObjectId;
  additionalServiceId: Types.ObjectId;
  value: Types.Decimal128;
}

/** One additional service, as stored. */
interface RawService {
  code: string;
  label: string;
  kind: 'fixed' | 'percentage';
  value: Types.Decimal128;
  requiresApproval: boolean;
  driverRaisable: boolean;
  systemGenerated: boolean;
  xeroAccountCode?: string | null;
  xeroItemCode?: string | null;
  /** Absent on a record written before 27 Nov — which is ON. */
  active?: boolean;
}

/**
 * Whether a type is switched on. A missing field is on (27 Nov), and a
 * built-in the system cannot do without is on whatever is stored.
 */
function isActive(service: { code: string; active?: boolean }): boolean {
  const system = systemChargeType(service.code);
  if (system && !system.canSwitchOff) return true;
  return service.active !== false;
}

/**
 * `charged` — whether any job carries this type. Such a type is part of
 * somebody's invoice, so it is switched off rather than deleted (27 Nov).
 */
function toService(service: RawService, charged: boolean): AdditionalServiceSetting {
  const code = service.code;
  const system = systemChargeType(code);
  const active = isActive(service);

  return {
    code,
    label: service.label,
    kind: service.kind,
    value: fromDecimal128(service.value),
    /*
     * ⚠️ Fixed on for the driver's and the system's types: their raises are
     * always pending whatever is stored, so reporting the stored `false` would
     * tell the office a contamination charge bills straight away.
     */
    requiresApproval: system?.alwaysNeedsApproval === true ? true : service.requiresApproval,
    driverRaisable: service.driverRaisable,
    systemGenerated: service.systemGenerated,
    xeroAccountCode: service.xeroAccountCode ?? null,
    xeroItemCode: service.xeroItemCode ?? null,
    /*
     * The built-ins the application looks up by literal code cannot be
     * removed — deleting one breaks a driver's workflow or a booking rather
     * than shortening a list. Their price and name remain fully editable.
     */
    deletable: system === null && !charged,
    active,
    canSwitchOff: system?.canSwitchOff ?? true,
    approvalLocked: system?.alwaysNeedsApproval ?? false,
    addable: active && !service.systemGenerated && (system?.addedByHand ?? true),
    systemNote: system?.note ?? null,
  };
}

/** Every code some job charge carries — from the `code_raised` index, not the charges. */
async function chargedServiceCodes(): Promise<Set<string>> {
  const codes = await JobChargeModel.distinct('code');
  return new Set(codes.map(String));
}

/**
 * The charge whose price is settable but which nothing ever raises.
 *
 * ⚠️ Not a general "hidden charges" mechanism, and deliberately a single
 * constant rather than a list: a second entry here would mean somebody was
 * hiding a control instead of fixing it. See the note where it is filtered.
 */
const UNBILLED_SERVICE_CODE = 'extra-load-time';

/**
 * A short-lived link to the stored logo, or null.
 *
 * Never throws. A logo that cannot be read is a gap on a settings screen, and
 * failing the whole settings request over it would take down pricing, rate
 * cards and invoicing with it — for a thumbnail.
 */
async function logoUrlFor(key: string): Promise<string | null> {
  if (key.trim() === '') return null;

  try {
    return await getStorage().presignDownload(key);
  } catch {
    return null;
  }
}
