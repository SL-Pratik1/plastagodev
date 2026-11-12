import { ZonePinApplySchema, ZonePinPreviewRequestSchema, type Role } from '@plastago/shared';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { seedLocalities } from '../src/domains/localities/locality.migration.js';
import { LocalityModel } from '../src/domains/localities/locality.model.js';
import { NSW_LOCALITIES } from '../src/domains/localities/nsw-localities.data.js';
import { PlaceModel } from '../src/domains/places/place.model.js';
import { placeService } from '../src/domains/places/place.service.js';
import { ZoneModel } from '../src/domains/settings/settings.model.js';

/**
 * Matt, 6 Nov: *"put a pin here and say, within 25 kilometres of that area, I
 * want to put all those suburbs into a zone."* On a real database, because the
 * circle is a 2dsphere `$geoNear` — nothing a fake could prove.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_zone_pin_test';
let reachable = false;

const OPS = { userId: 'u1', name: 'Renee', roles: ['operations'] as Role[], accountId: null };
const OFFICE = { ...OPS, roles: ['office-staff'] as Role[] };
/** Parramatta's own centre, from the bundled list. */
const PARRAMATTA = { latitude: -33.81356, longitude: 151.00341 };

let west: string;
let hills: string;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    reachable = true;
    await seedLocalities();
  } catch {
    reachable = false;
  }
}, 120_000);

afterAll(async () => {
  if (reachable) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

beforeEach(async () => {
  if (!reachable) return;
  await PlaceModel.deleteMany({});
  await ZoneModel.deleteMany({});
  const [a, b] = await ZoneModel.create([
    { slug: 'west', label: 'Western Sydney', displayOrder: 0 },
    { slug: 'hills', label: 'Hills', displayOrder: 1 },
  ]);
  west = String(a!._id);
  hills = String(b!._id);
});

const place = (suburb: string, postcode: string, zoneId: string, archived = false) =>
  PlaceModel.create({
    suburb,
    postcode,
    state: 'NSW',
    zoneId,
    latitude: -33.8,
    longitude: 151,
    label: `${suburb} NSW ${postcode}`,
    archived,
  });

describe('loading the NSW suburbs', () => {
  it('loads every bundled suburb once, and a second boot writes nothing', async ({ skip }) => {
    if (!reachable) skip();
    expect(await LocalityModel.countDocuments()).toBe(NSW_LOCALITIES.length);
    expect(await seedLocalities()).toBe(0);
  });

  it('finds the centre by name or by postcode', async ({ skip }) => {
    if (!reachable) skip();
    const byName = await placeService.searchLocalities('Parramat', OPS);
    expect(byName.map((row) => row.label)).toContain('Parramatta NSW 2150');
    const byPostcode = await placeService.searchLocalities('2150', OPS);
    expect(byPostcode.every((row) => row.postcode.startsWith('2150'))).toBe(true);
  });
});

describe('a zone from a pin and a radius', () => {
  it('lists the suburbs inside the circle, nearest first, with what each is to this zone', async ({
    skip,
  }) => {
    if (!reachable) skip();
    await place('Westmead', '2145', hills);
    await place('Harris Park', '2150', hills, true);
    await place('Rosehill', '2142', west);

    const { suburbs } = await placeService.previewFromPin(
      { zoneId: west, ...PARRAMATTA, radiusKm: 3 },
      OPS,
    );

    expect(suburbs[0]).toMatchObject({ suburb: 'Parramatta', status: 'new' });
    expect(suburbs.every((row, i) => i === 0 || row.distanceKm >= suburbs[i - 1]!.distanceKm)).toBe(
      true,
    );
    expect(suburbs.every((row) => row.distanceKm <= 3)).toBe(true);
    const status = (name: string) => suburbs.find((row) => row.suburb === name);
    expect(status('Westmead')).toMatchObject({ status: 'in-other-zone', zoneLabel: 'Hills' });
    expect(status('Harris Park')).toMatchObject({ status: 'retired' });
    expect(status('Rosehill')).toMatchObject({ status: 'in-this-zone' });
    // A 3 km circle is the inner city's west, not the state.
    expect(suburbs.length).toBeGreaterThan(5);
    expect(suburbs.length).toBeLessThan(40);
  });

  it('adds the ticked new suburbs, moves only the ticked existing ones, and remembers the pin', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const westmead = await place('Westmead', '2145', hills);
    const { suburbs } = await placeService.previewFromPin(
      { zoneId: west, ...PARRAMATTA, radiusKm: 3 },
      OPS,
    );
    const fresh = suburbs.filter((row) => row.status === 'new');

    const result = await placeService.applyFromPin(
      {
        zoneId: west,
        ...PARRAMATTA,
        radiusKm: 3,
        add: fresh.map((row) => row.localityId),
        move: [String(westmead._id)],
      },
      OPS,
    );

    expect(result).toEqual({ added: fresh.length, moved: 1, skipped: 0 });
    expect(await PlaceModel.countDocuments({ zoneId: west, archived: false })).toBe(
      fresh.length + 1,
    );
    const added = await PlaceModel.findOne({ suburb: 'Parramatta', postcode: '2150' }).lean();
    expect(added).toMatchObject({ label: 'Parramatta NSW 2150', state: 'NSW' });
    expect(added?.latitude).toBeCloseTo(PARRAMATTA.latitude, 3);
    expect(String((await PlaceModel.findById(westmead._id).lean())?.zoneId)).toBe(west);
    const zone = await ZoneModel.findById(west).lean<{
      pinLatitude: number;
      pinRadiusKm: number;
    }>();
    expect(zone).toMatchObject({ pinLatitude: PARRAMATTA.latitude, pinRadiusKm: 3 });

    // Again: everything is already there — nothing doubles.
    const again = await placeService.applyFromPin(
      {
        zoneId: west,
        ...PARRAMATTA,
        radiusKm: 3,
        add: fresh.map((row) => row.localityId),
        move: [],
      },
      OPS,
    );
    expect(again).toEqual({ added: 0, moved: 0, skipped: fresh.length });
  });

  it('leaves another zone’s suburb exactly where it is unless it is ticked', async ({ skip }) => {
    if (!reachable) skip();
    const westmead = await place('Westmead', '2145', hills);
    await placeService.applyFromPin(
      { zoneId: west, ...PARRAMATTA, radiusKm: 3, add: [], move: [] },
      OPS,
    );
    expect(String((await PlaceModel.findById(westmead._id).lean())?.zoneId)).toBe(hills);
  });

  it('refuses ids that are not inside the circle — the screen is out of date', async ({ skip }) => {
    if (!reachable) skip();
    const far = await LocalityModel.findOne({ suburb: 'Wagga Wagga' }).lean();
    await expect(
      placeService.applyFromPin(
        { zoneId: west, ...PARRAMATTA, radiusKm: 3, add: [String(far!._id)], move: [] },
        OPS,
      ),
    ).rejects.toMatchObject({ status: 422 });
    expect(await PlaceModel.countDocuments()).toBe(0);
  });

  it('is for Super Admin and Operations only', async ({ skip }) => {
    if (!reachable) skip();
    await expect(
      placeService.previewFromPin({ zoneId: west, ...PARRAMATTA, radiusKm: 3 }, OFFICE),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('refuses a zone that does not exist', async ({ skip }) => {
    if (!reachable) skip();
    await expect(
      placeService.previewFromPin(
        { zoneId: new mongoose.Types.ObjectId().toHexString(), ...PARRAMATTA, radiusKm: 3 },
        OPS,
      ),
    ).rejects.toMatchObject({ status: 422 });
  });
});

describe('a pin outside NSW', () => {
  // …and the list itself is NSW only, so a pin in Victoria finds nothing to add.
  it('finds no suburbs around Melbourne', async ({ skip }) => {
    if (!reachable) skip();
    const { suburbs } = await placeService.previewFromPin(
      { zoneId: west, latitude: -37.81, longitude: 144.96, radiusKm: 25 },
      OPS,
    );
    expect(suburbs).toEqual([]);
  });
});

describe('the circle’s limits', () => {
  const zoneId = new mongoose.Types.ObjectId().toHexString();
  it.each([
    ['no radius', { radiusKm: 0 }],
    ['over 100 km', { radiusKm: 101 }],
    ['part kilometres', { radiusKm: 2.5 }],
    // The box only catches typos (a positive latitude, swapped figures)…
    ['a centre far outside NSW (Cairns)', { latitude: -16.92, longitude: 145.77 }],
    ['latitude and longitude swapped', { latitude: 151.0, longitude: -33.8 }],
  ])('refuses %s', (_what, change) => {
    expect(
      ZonePinPreviewRequestSchema.safeParse({ zoneId, ...PARRAMATTA, radiusKm: 25, ...change })
        .success,
    ).toBe(false);
  });

  it('accepts 25 km around Parramatta, and caps one go at 3,000 suburbs', () => {
    expect(
      ZonePinPreviewRequestSchema.safeParse({ zoneId, ...PARRAMATTA, radiusKm: 25 }).success,
    ).toBe(true);
    const tooMany = Array.from({ length: 3001 }, () => zoneId);
    expect(
      ZonePinApplySchema.safeParse({ zoneId, ...PARRAMATTA, radiusKm: 25, add: tooMany, move: [] })
        .success,
    ).toBe(false);
  });
});
