import type {
  FreightItem,
  RateCardSummary,
  RateSchedule,
  ZoneRate,
  ZoneSummary,
} from '@plastago/shared';
import { formatMoney } from '@/lib/format';

/**
 * Reading a rate card's prices (20 Nov) — which price list is in force, which
 * start later, which are history — by the same rule the server prices a job
 * with: a list covers a day when it started on or before it and has not ended.
 */

export function currentSchedule(card: RateCardSummary, today: string): RateSchedule | undefined {
  return card.schedules.find(
    (schedule) =>
      schedule.effectiveFrom <= today &&
      (schedule.effectiveTo === '' || schedule.effectiveTo >= today),
  );
}

/** Lists that start after today — the only ones that may be removed. */
export function laterSchedules(card: RateCardSummary, today: string): RateSchedule[] {
  return card.schedules
    .filter((schedule) => schedule.effectiveFrom > today)
    .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
}

/** Lists that have ended — read-only history, newest first. */
export function earlierSchedules(card: RateCardSummary, today: string): RateSchedule[] {
  const current = currentSchedule(card, today);
  return card.schedules
    .filter((schedule) => schedule !== current && schedule.effectiveFrom <= today)
    .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
}

/** The live zones this card has no price for in a list in force today or later. */
export function zonesMissing(
  card: RateCardSummary,
  zones: readonly ZoneSummary[],
  today: string,
): ZoneSummary[] {
  const live = card.schedules.filter(
    (schedule) => schedule.effectiveTo === '' || schedule.effectiveTo >= today,
  );
  if (live.length === 0) return [];
  return zones.filter(
    (zone) =>
      !zone.archived &&
      live.some((schedule) => !schedule.zones.some((rate) => rate.zoneId === zone.id)),
  );
}

/** A zone line's weight charge in words: "$0.15 / m²", "$0.20 / kg", "$160.00 fixed". */
export function weightChargeText(
  rate: Pick<ZoneRate, 'weightChargeKind' | 'fixedWeightCharge' | 'ratePerM2' | 'ratePerKg'>,
): string {
  if (rate.weightChargeKind === 'fixed')
    return `${formatMoney(rate.fixedWeightCharge ?? '0')} fixed`;
  if (rate.weightChargeKind === 'per-kg') return `$${rate.ratePerKg} / kg`;
  return `$${rate.ratePerM2} / m²`;
}

/**
 * The Single Rate items a price table shows as columns: every one switched on,
 * plus any switched-off one a list still prices, so history never loses a figure.
 */
export function singleRateColumns(
  items: readonly FreightItem[],
  schedules: readonly (RateSchedule | undefined)[],
): FreightItem[] {
  const priced = new Set(
    schedules.flatMap((schedule) =>
      (schedule?.zones ?? []).flatMap((rate) =>
        rate.itemPrices.map((price) => price.freightItemId),
      ),
    ),
  );
  return items.filter(
    (item) => item.pricing === 'set-price' && (!item.archived || priced.has(item.id)),
  );
}

/** "17 Sep 2026" from "2026-09-17". */
export function dayText(iso: string): string {
  const [year, month, day] = iso.split('-').map(Number);
  if (!year || !month || !day) return iso;
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('en-AU', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}
