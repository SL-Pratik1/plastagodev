import type { Place, Role } from '@plastago/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Matt, 7 Dec: "I have been unable to book an out-of-area job."
 *
 * An address picked in a suburb the register does not list — Scone, say — used
 * to come back with no place, and a booking cannot be made without one. Now an
 * unlisted NSW suburb is ADDED to the register on the spot, under the zone
 * nearest its pin, flagged `addedFromBooking`; everything downstream (estimate,
 * booking, out-of-area km, futile rebook) then reads an ordinary row.
 *
 * ── What these protect ───────────────────────────────────────────────────
 *  • A listed suburb is returned as before; a RETIRED one is still refused.
 *  • Only NSW, only with a suburb and a postcode, only with a pinned zone.
 *  • The zone is the nearest by its EDGE, or the circle it is inside.
 *  • The suburb's own centre is the pin, the address's point the fallback.
 *  • Nothing here can turn a lookup into a 500.
 *  • `outOfArea` is a straight-line answer for every address, listed or not.
 *
 * The repository and Google are doubles; the duplicate-key race and the stored
 * flag are proven on a real database in the `.integration` suite.
 */

const maps = {
  name: 'google',
  lookUpAddress: vi.fn(),
  geocodeSuburb: vi.fn(),
};

vi.mock('../src/integrations/maps.js', () => ({ getMapsProvider: () => maps }));

const repository = {
  findBySuburb: vi.fn(),
  isArchived: vi.fn(),
  insertFromBooking: vi.fn(),
  findById: vi.fn(),
  update: vi.fn(),
};

vi.mock('../src/domains/places/place.repository.js', () => ({ placeRepository: repository }));

type TestZone = {
  id: string;
  label: string;
  pin: { latitude: number; longitude: number; radiusKm: number } | null;
};
let zones: TestZone[] = [];
let zonesFail = false;

vi.mock('../src/domains/settings/settings.repository.js', () => ({
  settingsRepository: {
    activeZones: () =>
      zonesFail ? Promise.reject(new Error('zones unavailable')) : Promise.resolve(zones),
    findZone: (id: string) =>
      Promise.resolve(zones.find((zone) => zone.id === id) ? { id, archived: false } : null),
  },
}));

const { placeService } = await import('../src/domains/places/place.service.js');
const { zoneFor } = await import('../src/domains/jobs/out-of-area.js');

const SESSION = '3f2b8c1e-7a4d-4e9b-9c2a-1d5e6f7a8b9c';

const SYDNEY: TestZone = {
  id: '6a0000000000000000005a01',
  label: 'Sydney',
  // Parramatta, 40 km.
  pin: { latitude: -33.8136, longitude: 151.0034, radiusKm: 40 },
};
const NEWCASTLE: TestZone = {
  id: '6a0000000000000000005a02',
  label: 'Newcastle',
  pin: { latitude: -32.93, longitude: 151.78, radiusKm: 40 },
};
const UNPINNED: TestZone = { id: '6a0000000000000000005a03', label: 'Unpinned', pin: null };

/** Scone: ~90 km beyond Newcastle's edge, ~156 km beyond Sydney's. */
const SCONE_PARTS = {
  addressLine: '15 Kelly Street',
  suburb: 'Scone',
  postcode: '2337',
  state: 'NSW',
  latitude: -32.0512,
  longitude: 150.8691,
};
const SCONE_CENTRE = { latitude: -32.05, longitude: 150.87, formattedAddress: 'Scone NSW 2337' };

function placeFrom(
  draft: { suburb: string; postcode: string; state: string; zoneId: string } & {
    latitude: number;
    longitude: number;
  },
  extra: Partial<Place> = {},
): Place {
  return {
    id: '0000000000000000000000b1',
    ...draft,
    zoneLabel: zones.find((zone) => zone.id === draft.zoneId)?.label ?? 'Unknown zone',
    label: `${draft.suburb} ${draft.state} ${draft.postcode}`,
    archived: false,
    addedFromBooking: true,
    ...extra,
  };
}

const KELLYVILLE: Place = {
  id: '0000000000000000000000a1',
  suburb: 'Kellyville',
  postcode: '2155',
  state: 'NSW',
  zoneId: SYDNEY.id,
  zoneLabel: 'Sydney',
  latitude: -33.71,
  longitude: 150.95,
  label: 'Kellyville NSW 2155',
  archived: false,
  addedFromBooking: false,
};

beforeEach(() => {
  zones = [SYDNEY, NEWCASTLE, UNPINNED];
  zonesFail = false;
  maps.lookUpAddress.mockReset().mockResolvedValue(SCONE_PARTS);
  maps.geocodeSuburb.mockReset().mockResolvedValue(SCONE_CENTRE);
  repository.findBySuburb.mockReset().mockResolvedValue(null);
  repository.isArchived.mockReset().mockResolvedValue(false);
  repository.insertFromBooking
    .mockReset()
    .mockImplementation((draft: Parameters<typeof placeFrom>[0]) =>
      Promise.resolve(placeFrom(draft)),
    );
  repository.findById.mockReset();
  repository.update.mockReset().mockResolvedValue(undefined);
});

describe('a listed suburb', () => {
  it('is returned as before, nothing is added, and inside a circle it is not out of area', async () => {
    maps.lookUpAddress.mockResolvedValueOnce({
      addressLine: '46 Allambie Circuit',
      suburb: 'Kellyville',
      postcode: '2155',
      state: 'NSW',
      latitude: -33.6931,
      longitude: 150.9545,
    });
    repository.findBySuburb.mockResolvedValueOnce(KELLYVILLE);

    const answer = await placeService.lookUpAddress('ChIJ46', SESSION, { forBooking: true });

    expect(answer).toMatchObject({ place: KELLYVILLE, outOfArea: false });
    expect(repository.insertFromBooking).not.toHaveBeenCalled();
    expect(maps.geocodeSuburb).not.toHaveBeenCalled();
  });

  it('adds nothing when the lookup is not from a booking form (the zone-pin dialog)', async () => {
    maps.lookUpAddress.mockResolvedValueOnce({
      addressLine: '15 Kelly Street',
      suburb: 'Scone',
      postcode: '2337',
      state: 'NSW',
      latitude: -32.05,
      longitude: 150.87,
    });
    repository.findBySuburb.mockResolvedValueOnce(null);

    const answer = await placeService.lookUpAddress('ChIJscone', SESSION);

    expect(answer).toMatchObject({ place: null, outOfArea: true });
    expect(repository.insertFromBooking).not.toHaveBeenCalled();
    expect(maps.geocodeSuburb).not.toHaveBeenCalled();
  });

  it('is still refused once retired — a booking must not undo "we do not go there"', async () => {
    repository.findBySuburb.mockResolvedValueOnce({
      ...KELLYVILLE,
      suburb: 'Scone',
      postcode: '2337',
    });
    repository.isArchived.mockResolvedValueOnce(true);

    const answer = await placeService.lookUpAddress('ChIJscone', SESSION, { forBooking: true });

    expect(answer).toMatchObject({ place: null });
    expect(repository.insertFromBooking).not.toHaveBeenCalled();
  });

  it('is out of area when the address is outside every circle, even though it is listed', async () => {
    repository.findBySuburb.mockResolvedValueOnce({
      ...KELLYVILLE,
      suburb: 'Scone',
      postcode: '2337',
      latitude: -32.05,
      longitude: 150.87,
    });

    const answer = await placeService.lookUpAddress('ChIJscone', SESSION, { forBooking: true });

    expect(answer).toMatchObject({ outOfArea: true });
    expect(answer?.place?.suburb).toBe('Scone');
    expect(repository.insertFromBooking).not.toHaveBeenCalled();
  });
});

describe('an unlisted NSW suburb (7 Dec)', () => {
  it('is added under the zone whose EDGE is nearest, from the suburb’s own centre', async () => {
    const answer = await placeService.lookUpAddress('ChIJscone', SESSION, { forBooking: true });

    expect(maps.geocodeSuburb).toHaveBeenCalledWith({
      suburb: 'Scone',
      postcode: '2337',
      state: 'NSW',
    });
    // Newcastle, not Sydney — and not simply the first zone listed.
    expect(repository.insertFromBooking).toHaveBeenCalledWith({
      suburb: 'Scone',
      postcode: '2337',
      state: 'NSW',
      zoneId: NEWCASTLE.id,
      latitude: -32.05,
      longitude: 150.87,
    });
    expect(answer).toMatchObject({
      addressLine: '15 Kelly Street',
      outOfArea: true,
      place: {
        suburb: 'Scone',
        zoneId: NEWCASTLE.id,
        zoneLabel: 'Newcastle',
        label: 'Scone NSW 2337',
        addedFromBooking: true,
      },
    });
  });

  it('goes into the circle it is inside, and is not out of area', async () => {
    maps.lookUpAddress.mockResolvedValueOnce({
      addressLine: '22 Main Road',
      suburb: 'Edgeworth',
      postcode: '2285',
      state: 'NSW',
      latitude: -32.924,
      longitude: 151.617,
    });
    maps.geocodeSuburb.mockResolvedValueOnce({
      latitude: -32.93,
      longitude: 151.62,
      formattedAddress: 'Edgeworth NSW 2285',
    });

    const answer = await placeService.lookUpAddress('ChIJedgeworth', SESSION, { forBooking: true });

    expect(repository.insertFromBooking).toHaveBeenCalledWith(
      expect.objectContaining({ suburb: 'Edgeworth', zoneId: NEWCASTLE.id }),
    );
    expect(answer).toMatchObject({ outOfArea: false, place: { zoneLabel: 'Newcastle' } });
  });

  it('is written as the office’s form would write it — trimmed, state in capitals', async () => {
    maps.lookUpAddress.mockResolvedValueOnce({
      ...SCONE_PARTS,
      suburb: '  Scone ',
      postcode: ' 2337 ',
      state: 'nsw',
    });

    await placeService.lookUpAddress('ChIJscone', SESSION, { forBooking: true });

    expect(repository.insertFromBooking).toHaveBeenCalledWith(
      expect.objectContaining({ suburb: 'Scone', postcode: '2337', state: 'NSW' }),
    );
  });

  it('uses the address’s own point when the suburb cannot be geocoded', async () => {
    maps.geocodeSuburb.mockResolvedValueOnce(null);

    const answer = await placeService.lookUpAddress('ChIJscone', SESSION, { forBooking: true });

    expect(repository.insertFromBooking).toHaveBeenCalledWith(
      expect.objectContaining({ latitude: -32.0512, longitude: 150.8691, zoneId: NEWCASTLE.id }),
    );
    expect(answer?.place?.addedFromBooking).toBe(true);
  });

  it('adds nothing when neither the suburb nor the address can be placed', async () => {
    maps.geocodeSuburb.mockResolvedValueOnce(null);
    maps.lookUpAddress.mockResolvedValueOnce({ ...SCONE_PARTS, latitude: null, longitude: null });

    const answer = await placeService.lookUpAddress('ChIJscone', SESSION, { forBooking: true });

    expect(answer).toMatchObject({ place: null, outOfArea: false });
    expect(repository.insertFromBooking).not.toHaveBeenCalled();
  });

  it('returns the row a racing lookup wrote — the repository hands it back', async () => {
    const existing = placeFrom(
      {
        suburb: 'Scone',
        postcode: '2337',
        state: 'NSW',
        zoneId: NEWCASTLE.id,
        latitude: -32.05,
        longitude: 150.87,
      },
      { id: '0000000000000000000000c9' },
    );
    repository.insertFromBooking.mockResolvedValueOnce(existing);

    const answer = await placeService.lookUpAddress('ChIJscone', SESSION, { forBooking: true });

    expect(answer?.place).toEqual(existing);
  });

  it('never fails the lookup when the write does — the form just says not serviced', async () => {
    repository.insertFromBooking.mockRejectedValueOnce(new Error('connection reset'));

    await expect(
      placeService.lookUpAddress('ChIJscone', SESSION, { forBooking: true }),
    ).resolves.toMatchObject({
      suburb: 'Scone',
      place: null,
    });
  });

  it('never fails the lookup when Google throws on the suburb', async () => {
    maps.geocodeSuburb.mockRejectedValueOnce(new Error('quota'));

    await expect(
      placeService.lookUpAddress('ChIJscone', SESSION, { forBooking: true }),
    ).resolves.toMatchObject({
      place: null,
    });
  });
});

describe('what is still refused', () => {
  it('an address outside NSW — Google is not even asked for the suburb', async () => {
    maps.lookUpAddress.mockResolvedValueOnce({
      addressLine: '8 High Street',
      suburb: 'Wodonga',
      postcode: '3690',
      state: 'VIC',
      latitude: -36.1214,
      longitude: 146.8881,
    });

    const answer = await placeService.lookUpAddress('ChIJwodonga', SESSION, { forBooking: true });

    expect(answer).toMatchObject({ place: null, outOfArea: true });
    expect(maps.geocodeSuburb).not.toHaveBeenCalled();
    expect(repository.insertFromBooking).not.toHaveBeenCalled();
  });

  it('any suburb when no zone has a pin — and then nothing is out of area either', async () => {
    zones = [UNPINNED];

    const answer = await placeService.lookUpAddress('ChIJscone', SESSION, { forBooking: true });

    expect(answer).toMatchObject({ place: null, outOfArea: false });
    expect(repository.insertFromBooking).not.toHaveBeenCalled();
  });

  it.each([
    ['no suburb', { suburb: '' }],
    ['no postcode', { postcode: '  ' }],
  ])('an address Google gave %s', async (_label, missing) => {
    maps.lookUpAddress.mockResolvedValueOnce({ ...SCONE_PARTS, ...missing });

    const answer = await placeService.lookUpAddress('ChIJscone', SESSION, { forBooking: true });

    expect(answer).toMatchObject({ place: null });
    expect(repository.insertFromBooking).not.toHaveBeenCalled();
  });

  it('a postcode the register cannot hold', async () => {
    maps.lookUpAddress.mockResolvedValueOnce({ ...SCONE_PARTS, postcode: '23' });

    await expect(
      placeService.lookUpAddress('ChIJscone', SESSION, { forBooking: true }),
    ).resolves.toMatchObject({
      place: null,
    });
    expect(repository.insertFromBooking).not.toHaveBeenCalled();
  });

  it('nothing, when the zones cannot be read — the address still comes back', async () => {
    zonesFail = true;

    await expect(
      placeService.lookUpAddress('ChIJscone', SESSION, { forBooking: true }),
    ).resolves.toMatchObject({
      addressLine: '15 Kelly Street',
      place: null,
      outOfArea: false,
    });
  });
});

describe('choosing the zone', () => {
  const zonesWithPins = () =>
    zones.flatMap((zone) => (zone.pin ? [{ id: zone.id, label: zone.label, pin: zone.pin }] : []));

  it('is the nearest edge, not the nearest pin', () => {
    // 100 km from a 10 km circle's pin (90 to its edge) vs 120 km from a 60 km one (60).
    const point = { latitude: -33.0, longitude: 150.0 };
    const small = {
      id: 's',
      label: 'Small',
      pin: { latitude: -33.0, longitude: 151.073, radiusKm: 10 },
    };
    const big = {
      id: 'b',
      label: 'Big',
      pin: { latitude: -34.079, longitude: 150.0, radiusKm: 60 },
    };

    expect(zoneFor(point, [small, big])).toMatchObject({ zone: { id: 'b' }, inside: false });
  });

  it('where circles overlap, is the one whose pin is nearest — not the wider one', () => {
    const point = SCONE_CENTRE;
    // ~59 km from Wide's pin (140 inside its edge); ~1 km from Tight's (19 inside).
    const wide = {
      id: 'w',
      label: 'Wide',
      pin: { latitude: -32.05, longitude: 151.5, radiusKm: 200 },
    };
    const tight = {
      id: 't',
      label: 'Tight',
      pin: { latitude: -32.06, longitude: 150.87, radiusKm: 20 },
    };

    expect(zoneFor(point, [wide, tight])).toMatchObject({ zone: { id: 't' }, inside: true });
  });

  it('a circle the point is in beats a nearer edge it is not', () => {
    const point = SCONE_CENTRE;
    const containing = {
      id: 'c',
      label: 'In',
      pin: { latitude: -32.05, longitude: 151.5, radiusKm: 60 },
    };
    const outside = {
      id: 'o',
      label: 'Out',
      pin: { latitude: -32.06, longitude: 150.9, radiusKm: 1 },
    };

    expect(zoneFor(point, [outside, containing])).toMatchObject({
      zone: { id: 'c' },
      inside: true,
    });
  });

  it('is nothing when no zone has a pin', () => {
    zones = [UNPINNED];
    expect(zoneFor(SCONE_CENTRE, zonesWithPins())).toBeNull();
  });
});

describe('an office save', () => {
  const OPS = { roles: ['operations'] as Role[], accountId: null };

  it('goes through the repository write that clears the "Added from a booking" tag', async () => {
    const added = placeFrom({
      suburb: 'Scone',
      postcode: '2337',
      state: 'NSW',
      zoneId: NEWCASTLE.id,
      latitude: -32.05,
      longitude: 150.87,
    });
    repository.findById
      .mockResolvedValueOnce(added)
      .mockResolvedValueOnce({ ...added, addedFromBooking: false });
    repository.findBySuburb.mockResolvedValueOnce(added);

    const saved = await placeService.update(
      added.id,
      {
        suburb: 'Scone',
        postcode: '2337',
        state: 'NSW',
        zoneId: NEWCASTLE.id,
        latitude: -32.05,
        longitude: 150.87,
      },
      OPS,
    );

    expect(repository.update).toHaveBeenCalledWith(added.id, expect.objectContaining({}));
    expect(saved.addedFromBooking).toBe(false);
  });
});
