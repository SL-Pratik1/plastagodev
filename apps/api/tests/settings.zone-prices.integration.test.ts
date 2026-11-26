import { ZoneRateInputSchema, type ZoneRateInput } from '@plastago/shared';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalityModel } from '../src/domains/localities/locality.model.js';
import { PlaceModel } from '../src/domains/places/place.model.js';
import { placeRepository } from '../src/domains/places/place.repository.js';
import { ZoneRateModel } from '../src/domains/settings/settings.model.js';
import { settingsRepository } from '../src/domains/settings/settings.repository.js';
import { settingsService } from '../src/domains/settings/settings.service.js';

/**
 * A zone created without prices, then priced card by card with "Set prices"
 * (20 Nov), on a real database.
 *
 * ── What these protect ───────────────────────────────────────────────────
 *  • A new zone needs no source: it starts with no rows on any card.
 *  • "Set prices" fills the windows in force today and later — never a past
 *    one — with each window's own dates, so the card's windows still tile and
 *    removing a later schedule reopens the new row with the rest.
 *  • It never overwrites: a card that already prices the zone is refused by
 *    name, and one refusal writes nothing on any card.
 *  • The suburb list pages by zone, search and status.
 *  • A zone's area is named after the suburb nearest its pin.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_zone_prices_test';
const ADMIN = { roles: ['super-admin'] as const, accountId: null, userId: 'u1', name: 'Admin' };

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    await mongoose.connection.dropDatabase();
    await LocalityModel.createIndexes();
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

function rate(zoneId: string, serviceCharge: string, ratePerM2: string): ZoneRateInput {
  return ZoneRateInputSchema.parse({ zoneId, serviceCharge, ratePerM2 });
}

describe('a new zone, priced with "Set prices"', () => {
  it('starts unpriced, then fills only the current and future windows', async (context) => {
    if (!reachable) context.skip();

    const sydney = await settingsService.createZone(
      { label: 'Sydney', copyRatesFromZoneId: null },
      { ...ADMIN, roles: ['super-admin'] },
    );
    const card = await settingsRepository.createRateCard({
      label: 'Standard',
      effectiveFrom: '2026-01-01',
      zones: [rate(sydney.id, '200.00', '0.1000')],
    });
    // A past window (Jan–May), the current one (from 1 Jun), and one that starts next year.
    await settingsRepository.issueSchedule(card, '2026-06-01', [
      rate(sydney.id, '220.00', '0.1600'),
    ]);
    await settingsRepository.issueSchedule(card, '2099-01-01', [
      rate(sydney.id, '240.00', '0.1800'),
    ]);

    // A second zone with no source — refused before 20 Nov, allowed now, and unpriced.
    const coast = await settingsService.createZone(
      { label: 'Central Coast', copyRatesFromZoneId: null },
      { ...ADMIN, roles: ['super-admin'] },
    );
    expect(
      await ZoneRateModel.countDocuments({ zoneId: new mongoose.Types.ObjectId(coast.id) }),
    ).toBe(0);
    expect(await settingsRepository.resolveRate(card, coast.id, '2026-11-20')).toBeNull();

    const gaps = await settingsRepository.zoneRateGaps(card, coast.id);
    expect(gaps.windows).toBe(2);
    expect(gaps.gaps).toHaveLength(2);

    const result = await settingsService.setZonePrices(
      coast.id,
      { cards: [{ rateCardId: card, rate: rate(coast.id, '250.00', '0.2000') }] },
      { ...ADMIN, roles: ['super-admin'] },
    );
    expect(result.pricedCardIds).toEqual([card]);

    // Priced today and next year, at the figure set; not in the past window.
    expect(await settingsRepository.resolveRate(card, coast.id, '2026-11-20')).toMatchObject({
      serviceCharge: '250.00',
      ratePerM2: '0.20',
    });
    expect(await settingsRepository.resolveRate(card, coast.id, '2099-03-01')).toMatchObject({
      serviceCharge: '250.00',
    });
    expect(await settingsRepository.resolveRate(card, coast.id, '2026-03-01')).toBeNull();
    // Sydney is untouched.
    expect(await settingsRepository.resolveRate(card, sydney.id, '2026-11-20')).toMatchObject({
      serviceCharge: '220.00',
    });

    // The windows still tile: removing next year's schedule reopens the current row for both zones.
    await settingsRepository.deleteSchedule(card, '2099-01-01');
    const open = await ZoneRateModel.find({
      rateCardId: new mongoose.Types.ObjectId(card),
      effectiveTo: null,
    }).lean<Array<{ zoneId: mongoose.Types.ObjectId }>>();
    expect(open.map((row) => row.zoneId.toHexString()).sort()).toEqual(
      [sydney.id, coast.id].sort(),
    );

    // And a later "Change prices" still works with the zone in it.
    await settingsService.issueSchedule(
      card,
      {
        effectiveFrom: '2099-06-01',
        zones: [rate(sydney.id, '230.00', '0.1700'), rate(coast.id, '260.00', '0.2100')],
      },
      { ...ADMIN, roles: ['super-admin'] },
    );
    expect(await settingsRepository.resolveRate(card, coast.id, '2099-07-01')).toMatchObject({
      serviceCharge: '260.00',
    });
  });

  it('never overwrites, and one refusal writes nothing on any card', async (context) => {
    if (!reachable) context.skip();

    const inner = await settingsService.createZone(
      { label: 'Inner', copyRatesFromZoneId: null },
      { ...ADMIN, roles: ['super-admin'] },
    );
    const first = await settingsRepository.createRateCard({
      label: 'First',
      effectiveFrom: '2026-01-01',
      zones: [rate(inner.id, '100.00', '0.1000')],
    });
    const second = await settingsRepository.createRateCard({
      label: 'Second',
      effectiveFrom: '2026-01-01',
      zones: [rate(inner.id, '110.00', '0.1100')],
    });
    const outer = await settingsService.createZone(
      { label: 'Outer', copyRatesFromZoneId: null },
      { ...ADMIN, roles: ['super-admin'] },
    );
    // Second already prices Outer.
    await settingsService.setZonePrices(
      outer.id,
      { cards: [{ rateCardId: second, rate: rate(outer.id, '150.00', '0.1500') }] },
      { ...ADMIN, roles: ['super-admin'] },
    );

    await expect(
      settingsService.setZonePrices(
        outer.id,
        {
          cards: [
            { rateCardId: first, rate: rate(outer.id, '140.00', '0.1400') },
            { rateCardId: second, rate: rate(outer.id, '999.00', '0.9999') },
          ],
        },
        { ...ADMIN, roles: ['super-admin'] },
      ),
    ).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('Second already has prices for Outer') as string,
    });

    // Nothing written on First; Second keeps its price.
    expect(await settingsRepository.resolveRate(first, outer.id, '2026-11-20')).toBeNull();
    expect(await settingsRepository.resolveRate(second, outer.id, '2026-11-20')).toMatchObject({
      serviceCharge: '150.00',
    });
  });

  it('is refused for a role that cannot change prices', async (context) => {
    if (!reachable) context.skip();
    const zone = await settingsService.createZone(
      { label: 'Roles', copyRatesFromZoneId: null },
      { ...ADMIN, roles: ['super-admin'] },
    );
    await expect(
      settingsService.setZonePrices(
        zone.id,
        {
          cards: [
            {
              rateCardId: new mongoose.Types.ObjectId().toHexString(),
              rate: rate(zone.id, '1.00', '0.0100'),
            },
          ],
        },
        { roles: ['office-staff'], accountId: null },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('the suburb list, a page at a time', () => {
  it('pages one zone, searches, and keeps switched-off suburbs apart', async (context) => {
    if (!reachable) context.skip();
    const zone = new mongoose.Types.ObjectId();
    const other = new mongoose.Types.ObjectId();
    await PlaceModel.insertMany([
      ...Array.from({ length: 7 }, (_, index) => ({
        suburb: `Gosford ${String(index)}`,
        postcode: '2250',
        state: 'NSW',
        zoneId: zone,
        latitude: -33.4,
        longitude: 151.3,
        label: `Gosford ${String(index)} NSW 2250`,
        archived: false,
      })),
      {
        suburb: 'Erina',
        postcode: '2260',
        state: 'NSW',
        zoneId: zone,
        latitude: -33.4,
        longitude: 151.4,
        label: 'Erina NSW 2260',
        archived: true,
      },
      {
        suburb: 'Penrith',
        postcode: '2750',
        state: 'NSW',
        zoneId: other,
        latitude: -33.7,
        longitude: 150.7,
        label: 'Penrith NSW 2750',
        archived: false,
      },
    ]);

    const first = await placeRepository.page({
      zoneId: zone.toHexString(),
      status: 'active',
      page: 1,
      pageSize: 5,
    });
    expect(first.meta).toEqual({ page: 1, pageSize: 5, total: 7, totalPages: 2 });
    expect(first.data.map((place) => place.suburb)).toEqual([
      'Gosford 0',
      'Gosford 1',
      'Gosford 2',
      'Gosford 3',
      'Gosford 4',
    ]);
    const second = await placeRepository.page({
      zoneId: zone.toHexString(),
      status: 'active',
      page: 2,
      pageSize: 5,
    });
    expect(second.data).toHaveLength(2);

    const searched = await placeRepository.page({
      zoneId: zone.toHexString(),
      q: 'ford 3',
      status: 'active',
      page: 1,
      pageSize: 50,
    });
    expect(searched.data.map((place) => place.suburb)).toEqual(['Gosford 3']);
    const byPostcode = await placeRepository.page({
      q: '275',
      status: 'active',
      page: 1,
      pageSize: 50,
    });
    expect(byPostcode.data.map((place) => place.suburb)).toEqual(['Penrith']);

    const off = await placeRepository.page({
      zoneId: zone.toHexString(),
      status: 'off',
      page: 1,
      pageSize: 50,
    });
    expect(off.data.map((place) => place.suburb)).toEqual(['Erina']);
  });
});

describe('a zone’s area, named', () => {
  it('is named after the suburb nearest its pin', async (context) => {
    if (!reachable) context.skip();
    await LocalityModel.insertMany([
      {
        suburb: 'Gosford',
        postcode: '2250',
        state: 'NSW',
        location: { type: 'Point', coordinates: [151.34167, -33.42667] },
      },
      {
        suburb: 'Erina',
        postcode: '2250',
        state: 'NSW',
        location: { type: 'Point', coordinates: [151.39, -33.437] },
      },
    ]);
    const zone = await settingsService.createZone(
      { label: 'Named', copyRatesFromZoneId: null },
      { ...ADMIN, roles: ['super-admin'] },
    );
    expect(zone.pinLabel).toBeNull();

    await settingsRepository.setZonePin(zone.id, {
      latitude: -33.4268,
      longitude: 151.3417,
      radiusKm: 12,
    });
    expect(await settingsRepository.findZone(zone.id)).toMatchObject({
      pin: { radiusKm: 12 },
      pinLabel: 'Gosford',
    });
  });
});
