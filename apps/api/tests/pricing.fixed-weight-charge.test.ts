import { ZoneRateInputSchema, hasAtMostTwoDecimals, pickupName } from '@plastago/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FREIGHT } from './helpers/fake-freight-items.js';

/**
 * Fixed prices on a rate card (show-and-tell, 21 Oct 2026), and set-price
 * freight items (Matt, 2 Nov).
 *
 * Matt: *"it's still a two-part charge"* — a service fee, then a weight charge
 * that is either m² × rate or a fixed amount per zone (Wisdom: $190 + $112).
 * Hook bins — and any set-price freight item since 2 Nov — are a set price per
 * zone. These tests pin the three ways the second charge is priced, and what
 * reaches the job and its invoice.
 */

type Rate = {
  rateCardId: string;
  label: string;
  zoneId: string;
  zoneLabel: string;
  serviceCharge: string;
  ratePerM2: string;
  weightChargeKind: 'per-m2' | 'fixed';
  fixedWeightCharge: string | null;
  zoneRateId: string;
  scheduleFrom: string;
};

const SYDNEY = '000000000000000000000001';
const ROW = '0000000000000000000000c1';
const SKIP_BIN = '0000000000000000000000b1';

let rate: Rate;
/** The set-price item prices on `ROW`: item id → price. */
let itemPrices: Map<string, string>;

vi.mock('../src/domains/settings/settings.repository.js', () => ({
  settingsRepository: {
    resolveRate: () => Promise.resolve(rate),
    itemPrice: (zoneRateId: string, freightItemId: string) =>
      Promise.resolve(zoneRateId === ROW ? (itemPrices.get(freightItemId) ?? null) : null),
    findZoneLabel: () => Promise.resolve('Sydney'),
    findAdditionalService: () =>
      Promise.resolve({ code: 'recycling-bags', label: 'Recycling bags', value: '30.00' }),
  },
}));

const freight = vi.hoisted(() => ({ fake: null as null | { items: Map<string, unknown> } }));

vi.mock('../src/domains/freight-items/freight-item.repository.js', async () => {
  const { createFakeFreightItemRepository } = await import('./helpers/fake-freight-items.js');
  const fake = createFakeFreightItemRepository();
  freight.fake = fake;
  return { freightItemRepository: fake.repository };
});

const { pricingService } = await import('../src/domains/settings/pricing.service.js');

function quote(overrides: Partial<Parameters<typeof pricingService.quote>[0]> = {}) {
  return pricingService.quoteWithAppliedRate({
    rateCardId: '6a000000000000000000a150',
    zoneId: SYDNEY,
    expectedAreaM2: 823.41,
    bagCount: 0,
    freightItemId: FREIGHT.bagged,
    itemQuantity: 1,
    onDate: '2026-10-22',
    ...overrides,
  });
}

beforeEach(() => {
  rate = {
    rateCardId: '6a000000000000000000a150',
    label: 'Wisdom Homes',
    zoneId: SYDNEY,
    zoneLabel: 'Sydney',
    serviceCharge: '190.00',
    ratePerM2: '0.16',
    weightChargeKind: 'per-m2',
    fixedWeightCharge: null,
    zoneRateId: ROW,
    scheduleFrom: '2026-10-01',
  };
  // 5 m³ offered; 10 m³ not on this card at all; 15 m³ at $0.00.
  itemPrices = new Map([
    [FREIGHT.hookBin5, '350.00'],
    [FREIGHT.hookBin15, '0.00'],
  ]);
});

describe('a per-m² zone line', () => {
  it('charges the service fee plus m² × rate, as before', async () => {
    const { preview, appliedRate } = await quote();

    expect(preview.lines.map((line) => [line.code, line.amount])).toEqual([
      ['service-fee', '190.00'],
      ['area-charge', '131.75'],
    ]);
    expect(preview.subtotalExGst).toBe('321.75');
    expect(preview.areaPriced).toBe(true);
    expect(appliedRate).toMatchObject({ weightChargeKind: 'per-m2', weightCharge: null });
  });

  it('prices hand load the same way — both are the plasterboard rate', async () => {
    const { preview } = await quote({ freightItemId: FREIGHT.handLoad });

    expect(preview.subtotalExGst).toBe('321.75');
  });
});

describe('a fixed zone line', () => {
  beforeEach(() => {
    rate.weightChargeKind = 'fixed';
    rate.fixedWeightCharge = '112.00';
    rate.ratePerM2 = '0';
  });

  it('charges the service fee plus the fixed "Weight charge", whatever the area', async () => {
    const small = await quote({ expectedAreaM2: 10 });
    const large = await quote({ expectedAreaM2: 2_000 });

    for (const { preview } of [small, large]) {
      expect(preview.lines).toEqual([
        expect.objectContaining({ code: 'service-fee', amount: '190.00' }),
        {
          code: 'weight-charge',
          description: 'Weight charge',
          quantity: 1,
          unitRate: '112.00',
          amount: '112.00',
        },
      ]);
      expect(preview.subtotalExGst).toBe('302.00');
    }
  });

  it('needs no area, and does not say the area is missing', async () => {
    const { preview } = await quote({ expectedAreaM2: null });

    expect(preview.subtotalExGst).toBe('302.00');
    expect(preview.areaPriced).toBe(false);
    expect(preview.caveat).not.toMatch(/call-out fee only/);
  });

  it('freezes the fixed amount onto the job', async () => {
    const { appliedRate } = await quote();

    expect(appliedRate).toMatchObject({ weightChargeKind: 'fixed', weightCharge: '112.00' });
  });

  it('still adds the recycling bags on top', async () => {
    const { preview } = await quote({ bagCount: 2 });

    expect(preview.subtotalExGst).toBe('362.00');
  });
});

describe('a set-price item — a hook bin (Matt, 6 Nov: one flat price)', () => {
  it('charges only the item’s set price for the zone — no service fee on top', async () => {
    const { preview, appliedRate } = await quote({ freightItemId: FREIGHT.hookBin5 });

    expect(preview.lines.map((line) => [line.code, line.description, line.amount])).toEqual([
      ['freight-item', 'Hook bin 5 m³', '350.00'],
    ]);
    expect(preview.subtotalExGst).toBe('350.00');
    expect(preview.gst).toBe('35.00');
    expect(preview.totalIncGst).toBe('385.00');
    expect(preview.areaPriced).toBe(false);
    // The snapshot records what was APPLIED — no service fee.
    expect(appliedRate).toMatchObject({
      weightChargeKind: 'set-price',
      weightCharge: '350.00',
      serviceCharge: '0.00',
    });
  });

  it('charges the price × the quantity — two hook bins cost two', async () => {
    const { preview } = await quote({ freightItemId: FREIGHT.hookBin5, itemQuantity: 2 });

    expect(preview.lines).toEqual([
      {
        code: 'freight-item',
        description: 'Hook bin 5 m³',
        quantity: 2,
        unitRate: '350.00',
        amount: '700.00',
      },
    ]);
    expect(preview.subtotalExGst).toBe('700.00');
    expect(preview.totalIncGst).toBe('770.00');
  });

  it('keeps the exact cents at any quantity', async () => {
    itemPrices.set(FREIGHT.hookBin5, '333.33');

    const { preview } = await quote({ freightItemId: FREIGHT.hookBin5, itemQuantity: 3 });

    expect(preview.subtotalExGst).toBe('999.99');
    expect(preview.gst).toBe('100.00');
  });

  it('ignores the m², the card’s fixed weight charge and its service fee', async () => {
    rate.weightChargeKind = 'fixed';
    rate.fixedWeightCharge = '112.00';

    const { preview } = await quote({ freightItemId: FREIGHT.hookBin5, expectedAreaM2: 900 });

    expect(preview.subtotalExGst).toBe('350.00');
  });

  it('still adds recycling bags asked for on top', async () => {
    const { preview } = await quote({ freightItemId: FREIGHT.hookBin5, bagCount: 2 });

    expect(preview.lines.map((line) => line.code)).toEqual(['freight-item', 'recycling-bags']);
    expect(preview.subtotalExGst).toBe('410.00');
  });

  it('refuses an item the card does not offer, naming the field', async () => {
    await expect(quote({ freightItemId: FREIGHT.hookBin10 })).rejects.toMatchObject({
      status: 422,
      issues: [{ path: 'freightItemId' }],
    });
  });

  /* Matt: *"if they're on the rate card as $0.00, then that's not an option."* */
  it('treats a $0.00 item as not offered', async () => {
    await expect(quote({ freightItemId: FREIGHT.hookBin15 })).rejects.toMatchObject({
      status: 422,
    });
  });
});

describe('plasterboard keeps its two-part charge (Matt, 6 Nov)', () => {
  it('per m²: service fee + m² × rate', async () => {
    const { preview, appliedRate } = await quote({});

    expect(preview.lines.map((line) => line.code)).toEqual(['service-fee', 'area-charge']);
    expect(appliedRate.serviceCharge).toBe('190.00');
  });

  it('fixed weight charge: service fee + the weight charge', async () => {
    rate.weightChargeKind = 'fixed';
    rate.fixedWeightCharge = '112.00';

    const { preview } = await quote({});

    expect(preview.lines.map((line) => [line.code, line.amount])).toEqual([
      ['service-fee', '190.00'],
      ['weight-charge', '112.00'],
    ]);
  });
});

describe('a freight item the office added (Matt, 2 Nov)', () => {
  beforeEach(() => {
    freight.fake?.items.set(SKIP_BIN, {
      id: SKIP_BIN,
      name: 'Skip bin 6 m³',
      pricing: 'set-price',
      role: null,
      archived: false,
    });
    itemPrices.set(SKIP_BIN, '275.00');
  });

  it('is priced at its own set price, under its own name, with no service fee', async () => {
    const { preview } = await quote({ freightItemId: SKIP_BIN });

    expect(preview.lines).toHaveLength(1);
    expect(preview.lines.at(-1)).toMatchObject({
      code: 'freight-item',
      description: 'Skip bin 6 m³',
      amount: '275.00',
    });
    expect(preview.subtotalExGst).toBe('275.00');
  });

  it('still prices once switched off — a job that has it can be re-priced', async () => {
    freight.fake?.items.set(SKIP_BIN, {
      id: SKIP_BIN,
      name: 'Skip bin 6 m³',
      pricing: 'set-price',
      role: null,
      archived: true,
    });

    const { preview } = await quote({ freightItemId: SKIP_BIN });

    expect(preview.subtotalExGst).toBe('275.00');
  });

  it('refuses an item that does not exist, naming the field', async () => {
    await expect(quote({ freightItemId: '0000000000000000000000dd' })).rejects.toMatchObject({
      status: 422,
      issues: [{ path: 'freightItemId' }],
    });
  });
});

describe('writing a zone line', () => {
  it('keeps an older caller working — no kind means per m², no items', () => {
    const parsed = ZoneRateInputSchema.parse({
      zoneId: SYDNEY,
      serviceCharge: '220.00',
      ratePerM2: '0.16',
    });

    expect(parsed).toMatchObject({
      weightChargeKind: 'per-m2',
      fixedWeightCharge: null,
      itemPrices: [],
    });
  });

  it('refuses a fixed line with no amount', () => {
    const result = ZoneRateInputSchema.safeParse({
      zoneId: SYDNEY,
      serviceCharge: '190.00',
      ratePerM2: '0',
      weightChargeKind: 'fixed',
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['fixedWeightCharge']);
  });

  it('refuses a negative item price', () => {
    expect(
      ZoneRateInputSchema.safeParse({
        zoneId: SYDNEY,
        serviceCharge: '190.00',
        ratePerM2: '0.16',
        itemPrices: [{ freightItemId: FREIGHT.hookBin5, price: '-10.00' }],
      }).success,
    ).toBe(false);
  });

  it('refuses the same item priced twice in one zone', () => {
    const result = ZoneRateInputSchema.safeParse({
      zoneId: SYDNEY,
      serviceCharge: '190.00',
      ratePerM2: '0.16',
      itemPrices: [
        { freightItemId: FREIGHT.hookBin5, price: '300.00' },
        { freightItemId: FREIGHT.hookBin5, price: '350.00' },
      ],
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['itemPrices', 1, 'freightItemId']);
  });
});

describe('the pickup name and the exact m² (Batch 1 #15)', () => {
  it('builds "Lot 214, 12 Smith Street", or the street alone', () => {
    expect(pickupName('214', '12 Smith Street')).toBe('Lot 214, 12 Smith Street');
    expect(pickupName('Lot 214', '12 Smith Street')).toBe('Lot 214, 12 Smith Street');
    expect(pickupName('  ', ' 12 Smith Street ')).toBe('12 Smith Street');
  });

  it('never exceeds what a site name holds', () => {
    expect(pickupName('9'.repeat(30), 'x'.repeat(160))).toHaveLength(120);
  });

  it('accepts 972.62 and refuses a third decimal', () => {
    expect(hasAtMostTwoDecimals(972.62)).toBe(true);
    expect(hasAtMostTwoDecimals(850)).toBe(true);
    expect(hasAtMostTwoDecimals(972.625)).toBe(false);
  });
});
