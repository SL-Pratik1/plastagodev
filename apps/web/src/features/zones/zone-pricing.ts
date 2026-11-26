import type { RateCardSummary, ZoneSummary } from '@plastago/shared';

/**
 * Whether a zone is ready to book (20 Nov) — read from data the settings
 * screen already holds, so no extra request.
 *
 * A zone is priced on a card when every schedule of that card that is in
 * force today or starts later has a row for it. A card with no such schedule
 * at all has no prices for ANY zone; that is the card's problem, not the
 * zone's, so it is left out of the count here.
 */

/** The card's schedules in force today or starting later. */
function liveSchedules(card: RateCardSummary, today: string) {
  return card.schedules.filter(
    (schedule) => schedule.effectiveTo === '' || schedule.effectiveTo >= today,
  );
}

/** The cards that have prices at all — the ones a zone has to be priced on. */
export function pricedCards(cards: readonly RateCardSummary[], today: string): RateCardSummary[] {
  return cards.filter((card) => liveSchedules(card, today).length > 0);
}

/** The cards that still need a price for this zone. */
export function cardsMissingZone(
  zoneId: string,
  cards: readonly RateCardSummary[],
  today: string,
): RateCardSummary[] {
  return pricedCards(cards, today).filter((card) =>
    liveSchedules(card, today).some(
      (schedule) => !schedule.zones.some((rate) => rate.zoneId === zoneId),
    ),
  );
}

export interface ZoneHealth {
  /** Cards that still need a price for this zone. */
  missing: RateCardSummary[];
  /** Cards the zone has to be priced on. */
  total: number;
  hasArea: boolean;
  hasSuburbs: boolean;
  /** Bookable: priced on every card and has at least one suburb. */
  ready: boolean;
}

export function zoneHealth(
  zone: ZoneSummary,
  cards: readonly RateCardSummary[],
  today: string,
): ZoneHealth {
  const missing = cardsMissingZone(zone.id, cards, today);
  const total = pricedCards(cards, today).length;
  const hasSuburbs = zone.placeCount > 0;
  return {
    missing,
    total,
    hasArea: zone.pin !== null,
    hasSuburbs,
    // Priced on every card — and there is at least one card to be priced on.
    ready: total > 0 && missing.length === 0 && hasSuburbs,
  };
}

/** "12 km around Gosford", or null when the zone has no area. */
export function areaText(zone: ZoneSummary): string | null {
  if (!zone.pin) return null;
  const km = `${String(zone.pin.radiusKm)} km`;
  return zone.pinLabel ? `${km} around ${zone.pinLabel}` : `${km} around its pin`;
}
