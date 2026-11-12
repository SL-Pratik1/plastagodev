import {
  type AppliedRate,
  type Money,
  type PricePreview,
  type PricePreviewLine,
  type RateCardId,
  type Zone,
} from '@plastago/shared';
import { AppError } from '../../lib/app-error.js';
import { todayInSydney } from '../../lib/business-day.js';
import { logger } from '../../lib/logger.js';
import { applyRate, centsToMoney, moneyToCents } from '../../lib/money.js';
import { freightItemRepository } from '../freight-items/freight-item.repository.js';
import { settingsRepository } from './settings.repository.js';

const log = logger.child({ module: 'pricing' });

/**
 * Pricing (M6).
 *
 * ── Why this is its own service rather than part of jobs ──────────────────
 * Three callers need the same answer: the office's create-job preview, the
 * customer portal's live quote, and the invoice that is eventually raised. If
 * each computed it, they would drift — and the way you find out is a customer
 * comparing the quote they were shown with the invoice they were sent.
 *
 * ⚠️ Every figure is computed in INTEGER CENTS and only formatted at the end
 * (§6A.10 #1). Nothing here touches a float, because these numbers must match
 * TransVirtual to the cent (Risk 1).
 */

export interface QuoteInput {
  rateCardId: RateCardId;
  zoneId: Zone;
  /**
   * Null on a fixed-price builder's job — the PO carries no area (Matt, 31:04).
   * Priced at the call-out fee alone, with a caveat saying so.
   */
  expectedAreaM2: number | null;
  bagCount: number;
  /**
   * What is being collected — a freight item's id (Matt, 2 Nov). A set-price
   * item (a hook bin, say) is priced at its price for the zone instead of the
   * weight charge.
   */
  freightItemId: string;
  /**
   * How many of the item (Matt, 6 Nov). A set-price item is priced at its
   * price × this; a plasterboard item's price is the m² or weight charge, and
   * the job service holds it to 1.
   */
  itemQuantity: number;
  /**
   * ⚠️ The date this job is priced AS AT — `YYYY-MM-DD`, M6.2.
   *
   * The job's ready date, not today. A pickup booked in September for an
   * October ready date is priced on October's schedule, which is what the
   * office quoted and what the invoice must say. Required rather than
   * defaulted, because a caller that forgot it would silently price on today's
   * rates and nobody would notice until a rate changed.
   */
  onDate: string;
}

/** GST is 10% in Australia and is not a setting anybody may change. */
const GST_DIVISOR = 10;

/**
 * A quote plus the rates that produced it.
 *
 * ── Why this is a separate return shape ───────────────────────────────────
 * `PricePreview` is what goes over the wire to the office's form and to the
 * customer portal, and it stays a presentation shape. The job that gets SAVED
 * needs something else: the rates as applied, to freeze onto the record so a
 * reprint or a credit note can never re-derive them (M6.2).
 *
 * Both come out of one computation on purpose. Two entry points that each
 * resolved a rate could disagree, and the way you find that out is a customer
 * comparing the quote they were shown with the invoice they were sent.
 */
export interface QuoteResult {
  preview: PricePreview;
  appliedRate: AppliedRate;
}

export const pricingService = {
  /**
   * What a job costs, as the office and the customer both see it.
   *
   * Returns a LINE-ITEMISED preview rather than a total, because "why is it
   * $416?" is the immediate next question — and a total with no breakdown is
   * how a quote becomes a phone call.
   */
  async quote(input: QuoteInput): Promise<PricePreview> {
    return (await this.quoteWithAppliedRate(input)).preview;
  },

  /**
   * The same computation, with the rates that produced it (M6.2).
   *
   * Used by job creation, which freezes `appliedRate` onto the record. Every
   * other caller wants `quote` above.
   */
  async quoteWithAppliedRate(input: QuoteInput): Promise<QuoteResult> {
    const rate = await settingsRepository.resolveRate(input.rateCardId, input.zoneId, input.onDate);

    if (!rate) {
      /*
       * A zone with no rate on any card is a configuration gap, not a user
       * error. Refusing beats guessing: a job priced at zero is one that gets
       * collected and never invoiced.
       *
       * ⚠️ Now also reachable when rates EXIST but none covers this date — a
       * job dated before the first schedule, most often a back-dated booking.
       * Same refusal, and the message names the date so the office can see
       * which schedule is missing rather than doubting the zone.
       */
      /*
       * ⚠️ The zone is NAMED, not identified. This message reaches an office
       * screen and, through the booking form, a builder's site supervisor —
       * "No rate is configured for 68f3a1c2b4e5d6f708192a3b" tells neither of
       * them anything they can act on. One extra read, on a failure path only.
       */
      const zoneLabel = (await settingsRepository.findZoneLabel(input.zoneId)) ?? 'that zone';

      /*
       * ⚠️ The back-dated case is the PERSON's to fix, so it is said to them.
       *
       * As a 503 it reached every screen as "a service is down / something
       * went wrong", and the sentence above never arrived — a supervisor who
       * picked last week saw an outage. When the zone IS priced from today,
       * the date is the problem: a 422 on `readyDate`, which the booking form
       * and both call-up dialogs put on the date field. A zone with no rate at
       * all is still a configuration gap and still refused as one.
       */
      const current = await settingsRepository.resolveRate(
        input.rateCardId,
        input.zoneId,
        todayInSydney(),
      );
      if (current && input.onDate < current.scheduleFrom) {
        throw AppError.validation(`No rate covers ${zoneLabel} on ${input.onDate}`, [
          {
            path: 'readyDate',
            message: `Rates for ${zoneLabel} start on ${current.scheduleFrom}. Pick that day or later, or ask the office to add an earlier rate.`,
          },
        ]);
      }

      throw AppError.dependencyUnavailable(
        `No rate is configured for ${zoneLabel} on ${input.onDate}. The office needs to set one before this can be priced.`,
      );
    }

    if (rate.rateCardId !== input.rateCardId) {
      log.warn(
        { requested: input.rateCardId, used: rate.rateCardId, zone: rate.zoneLabel },
        'rate card has no entry for this zone — fell back to the default card',
      );
    }

    const lines: PricePreviewLine[] = [];

    /*
     * Read whether or not it is switched off: re-pricing a job that already
     * has an item must keep working after the office stops offering it. A
     * NEW booking is held to "switched on" by the job service.
     */
    const item = await freightItemRepository.findById(input.freightItemId);
    if (!item) {
      throw AppError.validation('That freight item could not be found', [
        { path: 'freightItemId', message: 'Choose a freight item from the list' },
      ]);
    }
    const setPrice = item.pricing === 'set-price';

    /*
     * ── The call-out fee, charged once regardless of size ─────────────────
     *
     * ⚠️ Plasterboard only (Matt, 6 Nov). A set-price item — a hook bin, a
     * skip bin, a pallet of bricks — is ONE price with the service built in:
     * *"a 10 cubic metre hook bin here in Sydney is $1,500 flat rate… we don't
     * charge the 190 plus the 1500."* Only the jobs priced on m² or on a fixed
     * weight charge carry the service fee as well.
     */
    const serviceCents = setPrice ? 0 : moneyToCents(rate.serviceCharge);
    if (!setPrice) {
      lines.push({
        code: 'service-fee',
        /*
         * ⚠️ The zone's name is FROZEN into this string here, at quote time, and
         * this string is persisted onto the charge line and printed on the
         * invoice. Renaming a zone therefore never rewrites a line on an invoice
         * already raised — a reprint of a paid invoice stays byte-identical to
         * the document in the builder's AP system. That is the same freeze
         * `rateCardLabel` gets two fields below, and it is intended: nothing
         * backfills these, and no endpoint offers to.
         */
        description: `Service fee — ${rate.zoneLabel}`,
        quantity: 1,
        unitRate: rate.serviceCharge,
        amount: centsToMoney(serviceCents),
      });
    }

    /*
     * ── The second charge ─────────────────────────────────────────────────
     * Matt, 21 Oct: *"it's still a two-part charge"*. Which second charge
     * depends on what is collected and on the zone line:
     *
     *  • a set-price item (a hook bin, say) → its price for the zone ×
     *    how many, whatever the area — and the ONLY charge (see above);
     *  • a fixed line → the flat "Weight charge" (Wisdom's $112), whatever
     *    the area;
     *  • otherwise → m² × rate, where there is an area.
     */
    let weightCents = 0;
    let weightChargeKind: AppliedRate['weightChargeKind'] = 'per-m2';
    let weightCharge: Money | null = null;

    if (setPrice) {
      const price = await settingsRepository.itemPrice(rate.zoneRateId, item.id);
      /*
       * Empty or $0.00 means the card does not offer this item here — Matt:
       * *"if they're on the rate card as $0.00, then that's not an option for
       * that customer."* Refused rather than priced at the service fee alone,
       * which would collect a bin and invoice nothing for it.
       */
      if (price === null || moneyToCents(price) === 0) {
        throw AppError.validation(
          `${item.name} has no price on ${rate.label} in ${rate.zoneLabel}`,
          [
            {
              path: 'freightItemId',
              message: `${item.name} is not on this customer's rate card for ${rate.zoneLabel}. Choose another item, or ask a Super Admin or Operations to add its price.`,
            },
          ],
        );
      }

      // Whole cents × a whole count — exact, no rounding anywhere.
      weightCents = moneyToCents(price) * input.itemQuantity;
      weightChargeKind = 'set-price';
      // The unit price, as the rate card states it — the quantity is on the line.
      weightCharge = price;
      lines.push({
        code: 'freight-item',
        // Frozen onto the charge line and the invoice, like the zone's name.
        description: item.name,
        quantity: input.itemQuantity,
        unitRate: price,
        amount: centsToMoney(weightCents),
      });
    } else if (rate.weightChargeKind === 'fixed') {
      // The schema requires the amount on a fixed line; zero is a real
      // arrangement and prints as $0.00 rather than vanishing.
      const fixed = rate.fixedWeightCharge ?? '0';
      weightCents = moneyToCents(fixed);
      weightChargeKind = 'fixed';
      weightCharge = fixed;
      lines.push({
        code: 'weight-charge',
        // What Matt and the Wisdom purchase order both call it.
        description: 'Weight charge',
        quantity: 1,
        unitRate: fixed,
        amount: centsToMoney(weightCents),
      });
    } else if (input.expectedAreaM2 !== null && input.expectedAreaM2 > 0) {
      // `applyRate`, not multiplication: $0.16 has to survive at its own
      // precision or a month of jobs drifts.
      weightCents = applyRate(rate.ratePerM2, input.expectedAreaM2);
      lines.push({
        code: 'area-charge',
        description: 'Plasterboard recycling (per m²)',
        quantity: input.expectedAreaM2,
        unitRate: rate.ratePerM2,
        amount: centsToMoney(weightCents),
      });
    }

    const areaPriced = weightChargeKind === 'per-m2';

    /* ── Recycling bags ────────────────────────────────────────────────── */
    let bagCents = 0;
    if (input.bagCount > 0) {
      const bagRate = await settingsRepository.findAdditionalService('recycling-bags');
      if (bagRate) {
        bagCents = moneyToCents(bagRate.value) * input.bagCount;
        lines.push({
          code: 'recycling-bags',
          description: bagRate.label,
          quantity: input.bagCount,
          unitRate: bagRate.value,
          amount: centsToMoney(bagCents),
        });
      }
    }

    const subtotalCents = serviceCents + weightCents + bagCents;
    // Rounded once, at the end. Rounding each line then summing produces a
    // total that disagrees with its own breakdown by a cent or two.
    const gstCents = Math.round(subtotalCents / GST_DIVISOR);

    return {
      preview: {
        zoneId: input.zoneId,
        zoneLabel: rate.zoneLabel,
        rateCardLabel: rate.label,
        lines,
        subtotalExGst: centsToMoney(subtotalCents),
        gst: centsToMoney(gstCents),
        totalIncGst: centsToMoney(subtotalCents + gstCents),
        caveat:
          areaPriced && input.expectedAreaM2 === null
            ? 'The area comes from the purchase order, so this shows the call-out fee only. The final invoice will include it.'
            : 'Estimate on your agreed rates. Additional services raised on site — contamination, extra load time — are quoted and approved separately.',
        areaPriced,
      },
      /*
       * ⚠️ The card that was USED, not the one that was asked for. Where a
       * named card had no rate for this zone the figures above came from
       * `default`, and a snapshot naming the requested card would be a lie
       * about which schedule priced the job.
       */
      appliedRate: {
        rateCardId: rate.rateCardId,
        rateCardLabel: rate.label,
        zoneId: rate.zoneId,
        /** Frozen, like `rateCardLabel` — see the note on the service-fee line. */
        zoneLabel: rate.zoneLabel,
        scheduleFrom: rate.scheduleFrom,
        // As APPLIED: a set-price item carried no service fee, so the snapshot says $0.
        serviceCharge: setPrice ? centsToMoney(0) : rate.serviceCharge,
        ratePerM2: rate.ratePerM2,
        weightChargeKind,
        weightCharge,
      },
    };
  },

  /**
   * What one additional service costs (M6.5–M6.7).
   *
   * `percentage` services are computed against a base the caller supplies —
   * a fuel levy is a percentage of the job, not a fixed amount.
   */
  async priceAdditionalService(
    code: string,
    options?: { quantity?: number; baseAmount?: Money },
  ): Promise<{ label: string; amountExGst: Money; requiresApproval: boolean }> {
    const service = await settingsRepository.findAdditionalService(code);
    if (!service) throw AppError.notFound(`No additional service is configured for "${code}"`);

    const quantity = options?.quantity ?? 1;

    const cents =
      service.kind === 'fixed'
        ? moneyToCents(service.value) * quantity
        : // A percentage with no base is a configuration error the caller can
          // fix, not a silent zero on an invoice.
          applyPercentage(service.value, options?.baseAmount, code);

    return {
      label: service.label,
      amountExGst: centsToMoney(cents),
      requiresApproval: service.requiresApproval,
    };
  },
};

function applyPercentage(percentage: Money, base: Money | undefined, code: string): number {
  if (base === undefined) {
    throw AppError.badRequest(`"${code}" is a percentage service and needs an amount to apply to`);
  }
  // Percent → cents: base × pct ÷ 100, done in integers throughout.
  return Math.round((moneyToCents(base) * moneyToCents(percentage)) / 10_000);
}
