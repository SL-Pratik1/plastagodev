import type { FreightItem, RateCardSummary } from '@plastago/shared';
import { pricedCards } from '@/features/zones/zone-pricing';

/**
 * Where a freight item is priced (20 Nov) — "Priced on 2 of 3 rate cards",
 * read from the rate cards already on screen, so no extra request.
 *
 * • A Single Rate item is offered on a card only where the card gives it a
 *   price above $0.00 in at least one zone of the prices in force today.
 * • A Multi Rate item is always priced: each zone's standard service and
 *   weight charge applies unless a card gives it its own.
 */
export interface ItemCoverage {
  /** Cards that offer it (Single Rate) or give it its own price (Multi Rate). */
  count: number;
  /** Cards with prices at all. */
  total: number;
}

export function itemCoverage(
  item: FreightItem,
  cards: readonly RateCardSummary[],
  today: string,
): ItemCoverage {
  const live = pricedCards(cards, today);
  const count = live.filter((card) =>
    card.zones.some((rate) =>
      item.pricing === 'set-price'
        ? rate.itemPrices.some(
            (price) => price.freightItemId === item.id && Number(price.price) > 0,
          )
        : rate.itemRates.some((own) => own.freightItemId === item.id),
    ),
  ).length;
  return { count, total: live.length };
}
