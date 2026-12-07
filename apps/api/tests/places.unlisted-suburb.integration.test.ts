import type { Role } from '@plastago/shared';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Matt, 7 Dec — an unlisted NSW suburb is added to the register from a
 * booking's address. On a real database, because what matters here is what
 * Mongo does: the unique `{suburb, postcode}` index deciding a race, a row
 * written before 7 Dec reading as the office's, and an office save clearing
 * the flag. Through `MAPS_PROVIDER=stub`, so the addresses QA types are the
 * ones proven here.
 */
vi.mock('../src/config/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config/env.js')>();
  return { ...actual, env: { ...actual.env, MAPS_PROVIDER: 'stub' } };
});

const { PlaceModel } = await import('../src/domains/places/place.model.js');
const { placeRepository } = await import('../src/domains/places/place.repository.js');
const { placeService } = await import('../src/domains/places/place.service.js');
const { ZoneModel } = await import('../src/domains/settings/settings.model.js');

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_unlisted_suburb_test';
let reachable = false;

const SESSION = '3f2b8c1e-7a4d-4e9b-9c2a-1d5e6f7a8b9c';
const OPS = { roles: ['operations'] as Role[], accountId: null };

let sydney: string;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    reachable = true;
    await PlaceModel.syncIndexes();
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

beforeEach(async () => {
  if (!reachable) return;
  await PlaceModel.deleteMany({});
  await ZoneModel.deleteMany({});
  const [zone] = await ZoneModel.create([
    {
      slug: 'sydney',
      label: 'Sydney',
      displayOrder: 0,
      // Parramatta, 40 km — Oran Park is inside, Scone ~156 km beyond the edge.
      pinLatitude: -33.8136,
      pinLongitude: 151.0034,
      pinRadiusKm: 40,
      pinLabel: 'Parramatta',
    },
    { slug: 'unpinned', label: 'Unpinned', displayOrder: 1 },
  ]);
  sydney = String(zone!._id);
});

describe('an unlisted NSW suburb, through the stub', () => {
  it('is added under the nearest zone, flagged, and found — not added — the second time', async ({
    skip,
  }) => {
    if (!reachable) skip();

    const first = await placeService.lookUpAddress('stub-scone', SESSION, { forBooking: true });

    expect(first).toMatchObject({
      addressLine: '15 Kelly Street',
      outOfArea: true,
      place: {
        suburb: 'Scone',
        postcode: '2337',
        state: 'NSW',
        zoneId: sydney,
        zoneLabel: 'Sydney',
        label: 'Scone NSW 2337',
        // The stub has no suburb centres, so the address's own point is the pin.
        latitude: -32.05,
        longitude: 150.87,
        archived: false,
        addedFromBooking: true,
      },
    });

    const second = await placeService.lookUpAddress('stub-scone', SESSION, { forBooking: true });
    expect(second?.place?.id).toBe(first?.place?.id);
    expect(await PlaceModel.countDocuments({ postcode: '2337' })).toBe(1);
  });

  it('refuses an interstate address and writes nothing', async ({ skip }) => {
    if (!reachable) skip();

    const answer = await placeService.lookUpAddress('stub-wodonga', SESSION, { forBooking: true });

    expect(answer).toMatchObject({ suburb: 'Wodonga', state: 'VIC', place: null, outOfArea: true });
    expect(await PlaceModel.countDocuments()).toBe(0);
  });

  it('leaves a listed suburb inside the circle alone, and not out of area', async ({ skip }) => {
    if (!reachable) skip();
    await placeRepository.create({
      suburb: 'Oran Park',
      postcode: '2570',
      state: 'NSW',
      zoneId: sydney,
      latitude: -34.0086,
      longitude: 150.7407,
    });

    const answer = await placeService.lookUpAddress('stub-oran-park', SESSION, {
      forBooking: true,
    });

    expect(answer).toMatchObject({
      outOfArea: false,
      place: { suburb: 'Oran Park', addedFromBooking: false },
    });
    expect(await PlaceModel.countDocuments()).toBe(1);
  });

  it('still refuses a retired suburb, and does not add it again', async ({ skip }) => {
    if (!reachable) skip();
    const scone = await placeRepository.create({
      suburb: 'Scone',
      postcode: '2337',
      state: 'NSW',
      zoneId: sydney,
      latitude: -32.05,
      longitude: 150.87,
    });
    await placeRepository.setArchived(scone.id, true);

    const answer = await placeService.lookUpAddress('stub-scone', SESSION, { forBooking: true });

    expect(answer).toMatchObject({ place: null, outOfArea: true });
    expect(await PlaceModel.countDocuments()).toBe(1);
  });
});

describe('the repository', () => {
  const SCONE = {
    suburb: 'Scone',
    postcode: '2337',
    state: 'NSW',
    latitude: -32.05,
    longitude: 150.87,
  };

  it('hands back the row a racing insert won, rather than failing', async ({ skip }) => {
    if (!reachable) skip();

    const [a, b] = await Promise.all([
      placeRepository.insertFromBooking({ ...SCONE, zoneId: sydney }),
      placeRepository.insertFromBooking({ ...SCONE, zoneId: sydney }),
    ]);

    expect(a.id).toBe(b.id);
    expect(await PlaceModel.countDocuments({ postcode: '2337' })).toBe(1);
  });

  it('hands back a row that was already there', async ({ skip }) => {
    if (!reachable) skip();
    const office = await placeRepository.create({ ...SCONE, zoneId: sydney });

    const found = await placeRepository.insertFromBooking({ ...SCONE, zoneId: sydney });

    expect(found.id).toBe(office.id);
    expect(found.addedFromBooking).toBe(false);
  });

  it('reads a row written before 7 Dec as the office’s', async ({ skip }) => {
    if (!reachable) skip();
    const { insertedId } = await PlaceModel.collection.insertOne({
      suburb: 'Kellyville',
      postcode: '2155',
      state: 'NSW',
      zoneId: new mongoose.Types.ObjectId(sydney),
      latitude: -33.71,
      longitude: 150.95,
      label: 'Kellyville NSW 2155',
      archived: false,
    });

    const place = await placeRepository.findById(insertedId.toString());

    expect(place?.addedFromBooking).toBe(false);
  });

  it('clears the flag when the office saves the suburb', async ({ skip }) => {
    if (!reachable) skip();
    const added = await placeRepository.insertFromBooking({ ...SCONE, zoneId: sydney });
    expect(added.addedFromBooking).toBe(true);

    const saved = await placeService.update(
      added.id,
      {
        suburb: 'Scone',
        postcode: '2337',
        state: 'NSW',
        zoneId: sydney,
        latitude: -32.05,
        longitude: 150.87,
      },
      OPS,
    );

    expect(saved.addedFromBooking).toBe(false);
    expect((await PlaceModel.findById(added.id).lean())?.addedFromBooking).toBe(false);
  });
});
