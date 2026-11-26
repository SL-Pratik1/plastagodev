import { ZoneRateInputSchema, type ZoneRateInput } from '@plastago/shared';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FreightItemRateModel, ZoneRateModel } from '../src/domains/settings/settings.model.js';
import { settingsRepository } from '../src/domains/settings/settings.repository.js';

/**
 * A Multi Rate freight item's own price per zone (Matt, 16 Nov: "Each Multi
 * Rate Freight Item should have its own Service Charge based on Zone [and]
 * Weight Charge based on Zone"), on a real database.
 *
 * ── What these protect ───────────────────────────────────────────────────
 *  • The figures are stored against the zone-rate row, so they belong to one
 *    schedule: a later schedule that does not name them prices on the zone's
 *    standard, and the earlier dates keep theirs.
 *  • The settings screen reads them back on the right zone.
 *  • "Is the m² asked for?" is answered per item — an item's own fixed charge
 *    in a per-m² zone is fixed.
 *  • A zone added by copying another's rates copies the items' figures too,
 *    and removing a schedule removes its items' figures.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_item_rates_test';

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    await mongoose.connection.dropDatabase();
    reachable = true;
  } catch {
    reachable = false;
  }
});

afterAll(async () => {
  if (reachable) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

const BAGGED = new mongoose.Types.ObjectId().toHexString();
const HAND_LOAD = new mongoose.Types.ObjectId().toHexString();

function zoneRate(zoneId: string, itemRates: unknown[] = []): ZoneRateInput {
  return ZoneRateInputSchema.parse({
    zoneId,
    serviceCharge: '190.00',
    ratePerM2: '0.16',
    itemRates,
  });
}

const OWN_FIXED = {
  freightItemId: BAGGED,
  serviceCharge: '220.00',
  weightChargeKind: 'fixed',
  fixedWeightCharge: '160.00',
};

describe('a per-kg price (16 Nov), stored and read back', () => {
  it('keeps the rate per kg on the zone and on an item, and says where the kg is asked', async (context) => {
    if (!reachable) context.skip();
    const zone = (
      await settingsRepository.createZoneCopyingRates({
        slug: 'kg-zone',
        label: 'Kg Zone',
        displayOrder: 20,
        copyRatesFromZoneId: null,
      })
    ).id;
    const card = await settingsRepository.createRateCard({
      label: 'Kg card',
      effectiveFrom: '2026-01-01',
      zones: [
        ZoneRateInputSchema.parse({
          zoneId: zone,
          serviceCharge: '220.00',
          ratePerM2: '0.16',
          itemRates: [
            {
              freightItemId: BAGGED,
              serviceCharge: '250.00',
              weightChargeKind: 'per-kg',
              ratePerKg: '0.20',
            },
          ],
        }),
      ],
    });

    const rate = await settingsRepository.resolveRate(card, zone, '2026-06-01');
    if (!rate) throw new Error('no rate');
    expect(rate).toMatchObject({ weightChargeKind: 'per-m2', ratePerKg: '0.00' });
    expect(await settingsRepository.itemRate(rate.zoneRateId, BAGGED)).toMatchObject({
      weightChargeKind: 'per-kg',
      ratePerKg: '0.20',
      ratePerM2: '0.00',
    });
    expect(await settingsRepository.kgPricedZoneIds(card, '2026-06-01', BAGGED)).toEqual([zone]);
    expect(await settingsRepository.kgPricedZoneIds(card, '2026-06-01', HAND_LOAD)).toEqual([]);
  });
});

describe('a Multi Rate item’s own price, stored per zone and schedule', () => {
  it('is stored, read back, and decides whether the m² is asked', async (context) => {
    if (!reachable) context.skip();

    const sydney = (
      await settingsRepository.createZoneCopyingRates({
        slug: 'sydney',
        label: 'Sydney',
        displayOrder: 1,
        copyRatesFromZoneId: null,
      })
    ).id;
    const newcastle = (
      await settingsRepository.createZoneCopyingRates({
        slug: 'newcastle',
        label: 'Newcastle',
        displayOrder: 2,
        copyRatesFromZoneId: null,
      })
    ).id;
    const card = await settingsRepository.createRateCard({
      label: 'Clarendon',
      effectiveFrom: '2026-01-01',
      zones: [zoneRate(sydney, [OWN_FIXED]), zoneRate(newcastle)],
    });

    // The lookup the quote makes.
    const rate = await settingsRepository.resolveRate(card, sydney, '2026-06-01');
    if (!rate) throw new Error('no rate');
    expect(await settingsRepository.itemRate(rate.zoneRateId, BAGGED)).toEqual({
      freightItemId: BAGGED,
      serviceCharge: '220.00',
      weightChargeKind: 'fixed',
      ratePerM2: '0.00',
      ratePerKg: '0.00',
      fixedWeightCharge: '160.00',
    });
    expect(await settingsRepository.itemRate(rate.zoneRateId, HAND_LOAD)).toBeNull();

    // The settings screen.
    const settings = await settingsRepository.get();
    const zones = settings.pricing.rateCards.find((c) => c.id === card)?.schedules[0]?.zones ?? [];
    expect(zones.find((zone) => zone.zoneId === sydney)?.itemRates).toHaveLength(1);
    expect(zones.find((zone) => zone.zoneId === newcastle)?.itemRates).toEqual([]);

    // The m² question, per item: the zone is per m², the bagged item is fixed there.
    expect(await settingsRepository.fixedPriceZoneIds(card, '2026-06-01')).toEqual([]);
    expect(await settingsRepository.fixedPriceZoneIds(card, '2026-06-01', BAGGED)).toEqual([
      sydney,
    ]);
    expect(await settingsRepository.fixedPriceZoneIds(card, '2026-06-01', HAND_LOAD)).toEqual([]);

    /* A later schedule that does not name it: standard from then on, own price before. */
    await settingsRepository.issueSchedule(card, '2026-07-01', [
      zoneRate(sydney),
      zoneRate(newcastle),
    ]);
    const later = await settingsRepository.resolveRate(card, sydney, '2026-08-01');
    const earlier = await settingsRepository.resolveRate(card, sydney, '2026-06-01');
    if (!later || !earlier) throw new Error('no rate');
    expect(await settingsRepository.itemRate(later.zoneRateId, BAGGED)).toBeNull();
    expect(await settingsRepository.itemRate(earlier.zoneRateId, BAGGED)).not.toBeNull();

    /* A new zone copying Sydney's rates copies the item's figures with them. */
    await settingsRepository.issueSchedule(card, '2026-09-01', [
      zoneRate(sydney, [OWN_FIXED]),
      zoneRate(newcastle),
    ]);
    const wollongong = (
      await settingsRepository.createZoneCopyingRates({
        slug: 'wollongong',
        label: 'Wollongong',
        displayOrder: 3,
        copyRatesFromZoneId: sydney,
      })
    ).id;
    const copied = await settingsRepository.resolveRate(card, wollongong, '2026-10-01');
    if (!copied) throw new Error('no copied rate');
    expect(await settingsRepository.itemRate(copied.zoneRateId, BAGGED)).toMatchObject({
      weightChargeKind: 'fixed',
      fixedWeightCharge: '160.00',
    });
  });

  it('goes when its schedule is removed', async (context) => {
    if (!reachable) context.skip();
    const sydney = (
      await settingsRepository.createZoneCopyingRates({
        slug: 'albury',
        label: 'Albury',
        displayOrder: 9,
        copyRatesFromZoneId: null,
      })
    ).id;
    const card = await settingsRepository.createRateCard({
      label: 'Domaine',
      effectiveFrom: '2026-01-01',
      zones: [zoneRate(sydney)],
    });
    // A schedule that has not started yet can be removed.
    await settingsRepository.issueSchedule(card, '2099-01-01', [zoneRate(sydney, [OWN_FIXED])]);
    const futureRows = await ZoneRateModel.find({
      rateCardId: card,
      effectiveFrom: { $gte: new Date('2098-12-31') },
    }).lean();
    expect(
      await FreightItemRateModel.countDocuments({
        zoneRateId: { $in: futureRows.map((row) => row._id) },
      }),
    ).toBe(1);

    expect(await settingsRepository.deleteSchedule(card, '2099-01-01')).toBe(true);

    expect(
      await FreightItemRateModel.countDocuments({
        zoneRateId: { $in: futureRows.map((row) => row._id) },
      }),
    ).toBe(0);
  });
});
