import type { WeightChargeKind, ZoneRate, ZoneRateInput } from '@plastago/shared';

/*
 * The zone price form, as typed — shared by "Change prices" (a whole
 * schedule) and "Set prices" (one new zone on every card, 20 Nov), so the two
 * can never accept different precision or drift on what a row sends.
 */
/**
 * One zone line as typed — every figure a string, blanks allowed until submit.
 *
 * Matt, 21 Oct: the second charge is either per m² or a fixed amount, and hook
 * bins carry a set price per zone — any set-price freight item since 2 Nov. A
 * blank item box means the card does not offer that item.
 */
export interface ZoneRateRow {
  zoneId: string;
  serviceCharge: string;
  weightChargeKind: WeightChargeKind;
  ratePerM2: string;
  /** Per kg (16 Nov), on a per-kg line. */
  ratePerKg: string;
  fixedWeightCharge: string;
  /** Freight item id → its price as typed. */
  itemPrices: Record<string, string>;
  /**
   * Multi Rate item id → its own figures as typed (Matt, 16 Nov). `standard`
   * — or no entry — means the item is priced on this zone's figures above.
   */
  itemRates: Record<string, ItemRateRow>;
}

/** One Multi Rate item's own figures in a zone, as typed. */
export interface ItemRateRow {
  kind: 'standard' | WeightChargeKind;
  serviceCharge: string;
  ratePerM2: string;
  ratePerKg: string;
  fixedWeightCharge: string;
}

/** The box a weight charge's figure is typed in, by its kind. */
export function weightFigureOf(row: {
  kind?: string;
  weightChargeKind?: string;
  ratePerM2: string;
  ratePerKg: string;
  fixedWeightCharge: string;
}): string {
  const kind = row.kind ?? row.weightChargeKind;
  if (kind === 'fixed') return row.fixedWeightCharge;
  if (kind === 'per-kg') return row.ratePerKg;
  return row.ratePerM2;
}

/** A row seeded from a stored rate, or blank where there is none. */
export function rowFrom(zoneId: string, rate: ZoneRate | undefined): ZoneRateRow {
  return {
    zoneId,
    serviceCharge: rate?.serviceCharge ?? '',
    weightChargeKind: rate?.weightChargeKind ?? 'per-m2',
    ratePerM2: rate && rate.weightChargeKind === 'per-m2' ? rate.ratePerM2 : '',
    ratePerKg: rate && rate.weightChargeKind === 'per-kg' ? rate.ratePerKg : '',
    fixedWeightCharge: rate?.fixedWeightCharge ?? '',
    itemPrices: Object.fromEntries(
      (rate?.itemPrices ?? []).map((itemPrice) => [itemPrice.freightItemId, itemPrice.price]),
    ),
    itemRates: Object.fromEntries(
      (rate?.itemRates ?? []).map((itemRate) => [
        itemRate.freightItemId,
        {
          kind: itemRate.weightChargeKind,
          serviceCharge: itemRate.serviceCharge,
          ratePerM2: itemRate.weightChargeKind === 'per-m2' ? itemRate.ratePerM2 : '',
          ratePerKg: itemRate.weightChargeKind === 'per-kg' ? itemRate.ratePerKg : '',
          fixedWeightCharge: itemRate.fixedWeightCharge ?? '',
        },
      ]),
    ),
  };
}

/** What the server is sent for one row. Only the active weight charge travels. */
export function toZoneRateInput(row: ZoneRateRow): ZoneRateInput {
  const fixed = row.weightChargeKind === 'fixed';
  return {
    zoneId: row.zoneId,
    serviceCharge: row.serviceCharge.trim(),
    weightChargeKind: row.weightChargeKind,
    ratePerM2: row.weightChargeKind === 'per-m2' ? row.ratePerM2.trim() : '0',
    ratePerKg: row.weightChargeKind === 'per-kg' ? row.ratePerKg.trim() : '0',
    fixedWeightCharge: fixed ? row.fixedWeightCharge.trim() : null,
    // A blank box is "not offered", so it is not sent at all.
    itemPrices: Object.entries(row.itemPrices).flatMap(([freightItemId, price]) =>
      price.trim() === '' ? [] : [{ freightItemId, price: price.trim() }],
    ),
    // "Standard" is the zone's own figures, so it is not sent at all.
    itemRates: Object.entries(row.itemRates).flatMap(([freightItemId, itemRate]) => {
      if (itemRate.kind === 'standard') return [];
      const itemFixed = itemRate.kind === 'fixed';
      return [
        {
          freightItemId,
          serviceCharge: itemRate.serviceCharge.trim(),
          weightChargeKind: itemRate.kind,
          ratePerM2: itemRate.kind === 'per-m2' ? itemRate.ratePerM2.trim() : '0',
          ratePerKg: itemRate.kind === 'per-kg' ? itemRate.ratePerKg.trim() : '0',
          fixedWeightCharge: itemFixed ? itemRate.fixedWeightCharge.trim() : null,
        },
      ];
    }),
  };
}

/**
 * Strips everything but digits and a single decimal point as the person types.
 *
 * `inputMode="decimal"` is only a mobile-keyboard hint — it does not stop a
 * physical keyboard (or a paste) from putting a space or a second `.` into the
 * middle of the amount, which then only surfaces as a rejected submit.
 */
export function sanitizeAmountInput(raw: string): string {
  const digitsAndDot = raw.replace(/[^\d.]/g, '');
  const firstDot = digitsAndDot.indexOf('.');
  if (firstDot === -1) return digitsAndDot;
  return digitsAndDot.slice(0, firstDot + 1) + digitsAndDot.slice(firstDot + 1).replace(/\./g, '');
}

/**
 * Client-side check on a zone grid.
 *
 * Duplicated deliberately with the server's, which is the authority. This one
 * exists so the person typing gets told at the field rather than after a round
 * trip that clears nothing.
 */
export function zoneRateErrors(
  zones: readonly ZoneRateRow[],
  labels: ReadonlyMap<string, string>,
  itemNames: ReadonlyMap<string, string>,
): string | null {
  /*
   * ⚠️ A new check, and it only became possible to fail once zones were data.
   *
   * The grid used to be built from `ZONES`, so it could not be empty. It can be
   * now — a dialog opened before the register answered, or a deployment with no
   * zones at all — and an empty array passes every loop below, so the form would
   * happily post a schedule that prices nothing.
   */
  if (zones.length === 0) {
    return 'There are no zones to price — add one on this tab before issuing rates';
  }

  const nameOf = (zoneId: string) => labels.get(zoneId) ?? 'That zone';
  const amount = /^\d+(\.\d{1,4})?$/;

  for (const zone of zones) {
    const fixed = zone.weightChargeKind === 'fixed';
    const weight = weightFigureOf(zone);

    if (zone.serviceCharge.trim() === '' || weight.trim() === '') {
      return `Every zone needs both figures — ${nameOf(zone.zoneId)} is incomplete`;
    }
    if (!amount.test(zone.serviceCharge.trim())) {
      return `${nameOf(zone.zoneId)}'s service charge is not a valid amount`;
    }
    if (!amount.test(weight.trim())) {
      return fixed
        ? `${nameOf(zone.zoneId)}'s fixed weight charge is not a valid amount`
        : zone.weightChargeKind === 'per-kg'
          ? `${nameOf(zone.zoneId)}'s rate per kg is not a valid amount`
          : `${nameOf(zone.zoneId)}'s rate per m² is not a valid amount`;
    }
    for (const [freightItemId, typed] of Object.entries(zone.itemPrices)) {
      const price = typed.trim();
      if (price !== '' && !amount.test(price)) {
        const item = itemNames.get(freightItemId) ?? 'freight item';
        return `${nameOf(zone.zoneId)}'s ${item} price is not a valid amount`;
      }
    }
    for (const [freightItemId, itemRate] of Object.entries(zone.itemRates)) {
      if (itemRate.kind === 'standard') continue;
      const item = itemNames.get(freightItemId) ?? 'freight item';
      const itemWeight = weightFigureOf(itemRate);
      if (itemRate.serviceCharge.trim() === '' || itemWeight.trim() === '') {
        return `${item} in ${nameOf(zone.zoneId)} needs both figures, or set it back to Standard`;
      }
      if (!amount.test(itemRate.serviceCharge.trim()) || !amount.test(itemWeight.trim())) {
        return `${item} in ${nameOf(zone.zoneId)} has a figure that is not a valid amount`;
      }
    }
  }
  return null;
}
