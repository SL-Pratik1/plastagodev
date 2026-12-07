import type { Place } from '@plastago/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ZONE } from './helpers/fake-settings.js';

/**
 * Street address suggestions on the booking forms (Matt, 2 Nov).
 *
 * The provider is replaced — Google is tested in `maps.google.test.ts`. What is
 * tested here is ours: a picked address is matched to a SERVICED suburb from
 * the register, never trusted from Google, because the suburb carries the zone
 * and the zone the price.
 */

const maps = {
  name: 'google',
  suggestAddresses: vi.fn(),
  lookUpAddress: vi.fn(),
};

vi.mock('../src/integrations/maps.js', () => ({ getMapsProvider: () => maps }));

const repository = {
  findBySuburb: vi.fn(),
  isArchived: vi.fn(),
};

vi.mock('../src/domains/places/place.repository.js', () => ({ placeRepository: repository }));

/*
 * No zone has a pin here, so nothing is out of area and no unlisted suburb is
 * added automatically (7 Dec) — that rule has its own suite in
 * `places.unlisted-suburb.test.ts`.
 */
vi.mock('../src/domains/settings/settings.repository.js', () => ({
  settingsRepository: { activeZones: () => Promise.resolve([]) },
}));

const { placeService } = await import('../src/domains/places/place.service.js');

const SESSION = '3f2b8c1e-7a4d-4e9b-9c2a-1d5e6f7a8b9c';

const KELLYVILLE: Place = {
  id: '0000000000000000000000a1',
  suburb: 'Kellyville',
  postcode: '2155',
  state: 'NSW',
  zoneId: ZONE.sydney,
  zoneLabel: 'Sydney',
  latitude: -33.71,
  longitude: 150.95,
  label: 'Kellyville NSW 2155',
  archived: false,
  addedFromBooking: false,
};

const PARTS = {
  addressLine: '46 Allambie Circuit',
  suburb: 'Kellyville',
  postcode: '2155',
  state: 'NSW',
  latitude: -33.6931,
  longitude: 150.9545,
};

beforeEach(() => {
  maps.name = 'google';
  maps.suggestAddresses.mockReset();
  maps.lookUpAddress.mockReset().mockResolvedValue(PARTS);
  repository.findBySuburb.mockReset().mockResolvedValue(KELLYVILLE);
  repository.isArchived.mockReset().mockResolvedValue(false);
});

describe('suggesting addresses', () => {
  it('passes the typing and the session through', async () => {
    const suggestion = {
      id: 'ChIJ46',
      mainText: '46 Allambie Circuit',
      secondaryText: 'Kellyville NSW',
    };
    maps.suggestAddresses.mockResolvedValueOnce([suggestion]);

    await expect(placeService.suggestAddresses('46 Allam', SESSION)).resolves.toEqual({
      available: true,
      suggestions: [suggestion],
    });
    expect(maps.suggestAddresses).toHaveBeenCalledWith({
      input: '46 Allam',
      sessionToken: SESSION,
    });
  });

  it('says it is unavailable when no provider is set up, without asking it', async () => {
    maps.name = 'off';

    await expect(placeService.suggestAddresses('46 Allam', SESSION)).resolves.toEqual({
      available: false,
      suggestions: [],
    });
    expect(maps.suggestAddresses).not.toHaveBeenCalled();
  });

  it('treats a failed call as no suggestions, still available', async () => {
    maps.suggestAddresses.mockResolvedValueOnce(null);

    await expect(placeService.suggestAddresses('46 Allam', SESSION)).resolves.toEqual({
      available: true,
      suggestions: [],
    });
  });
});

describe('looking up a picked address', () => {
  it('returns the pieces with the serviced suburb it is in', async () => {
    await expect(placeService.lookUpAddress('ChIJ46', SESSION)).resolves.toEqual({
      ...PARTS,
      place: KELLYVILLE,
      outOfArea: false,
    });
    expect(maps.lookUpAddress).toHaveBeenCalledWith({ id: 'ChIJ46', sessionToken: SESSION });
    // Matched on both, because suburb names repeat across postcodes.
    expect(repository.findBySuburb).toHaveBeenCalledWith('Kellyville', '2155');
  });

  // With no zone pinned there is nothing to add it under (7 Dec).
  it('gives no suburb when PlastaGo does not service it', async () => {
    repository.findBySuburb.mockResolvedValueOnce(null);

    await expect(placeService.lookUpAddress('ChIJ46', SESSION)).resolves.toMatchObject({
      suburb: 'Kellyville',
      place: null,
    });
  });

  it('gives no suburb when it has been retired — no new work goes there', async () => {
    repository.isArchived.mockResolvedValueOnce(true);

    await expect(placeService.lookUpAddress('ChIJ46', SESSION)).resolves.toMatchObject({
      place: null,
    });
    expect(repository.isArchived).toHaveBeenCalledWith(KELLYVILLE.id);
  });

  it('answers null when the address cannot be looked up', async () => {
    maps.lookUpAddress.mockResolvedValueOnce(null);

    await expect(placeService.lookUpAddress('ChIJ46', SESSION)).resolves.toBeNull();
    expect(repository.findBySuburb).not.toHaveBeenCalled();
  });
});
