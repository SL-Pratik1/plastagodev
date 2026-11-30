import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MapsProvider } from '../src/integrations/maps.js';

/**
 * Out of area (Matt, 16 Nov: "If a job is out of area, the on-road distance
 * from the edge of the nearest zone needs to be calculated and added to the
 * job at the Out of Area price per km").
 *
 * ── What these protect ───────────────────────────────────────────────────
 *  • Inside any zone's circle is never out of area.
 *  • Outside every circle, the NEAREST zone's edge is the start, and the km
 *    is the road from its pin less its radius — whole km, one way.
 *  • No pinned zone, or no road distance, is never a guessed charge.
 */

let zones: Array<{
  id: string;
  label: string;
  pin: { latitude: number; longitude: number; radiusKm: number } | null;
}> = [];

vi.mock('../src/domains/settings/settings.repository.js', () => ({
  settingsRepository: { activeZones: () => Promise.resolve(zones) },
}));

const { outOfAreaFor } = await import('../src/domains/jobs/out-of-area.js');
const { setMapsProviderForTests, resetMapsProvider } = await import('../src/integrations/maps.js');

let road: number | null = null;
const asked: Array<{ from: { latitude: number }; to: { latitude: number } }> = [];

const SYDNEY = {
  id: 'z-syd',
  label: 'Sydney',
  pin: { latitude: -33.87, longitude: 151.21, radiusKm: 60 },
};
const NEWCASTLE = {
  id: 'z-ncl',
  label: 'Newcastle',
  pin: { latitude: -32.93, longitude: 151.78, radiusKm: 40 },
};
const GOULBURN = { latitude: -34.754, longitude: 149.718 };

beforeEach(() => {
  zones = [SYDNEY, NEWCASTLE, { id: 'z-x', label: 'No pin', pin: null }];
  road = 195;
  asked.length = 0;
  resetMapsProvider();
  setMapsProviderForTests({
    name: 'test',
    roadDistanceKm: (from: { latitude: number }, to: { latitude: number }) => {
      asked.push({ from, to });
      return Promise.resolve(road);
    },
  } as unknown as MapsProvider);
});

describe('out of area', () => {
  it('is never out of area inside a zone’s circle — and asks Google nothing', async () => {
    expect(await outOfAreaFor({ latitude: -33.75, longitude: 150.9 })).toEqual({ kind: 'inside' });
    expect(asked).toHaveLength(0);
  });

  it('charges from the nearest zone’s edge: the road from its pin, less its radius', async () => {
    const answer = await outOfAreaFor(GOULBURN);

    expect(answer).toEqual({ kind: 'outside', zoneId: 'z-syd', zoneLabel: 'Sydney', km: 135 });
    // Asked from Sydney's pin, not Newcastle's.
    expect(asked[0]?.from.latitude).toBe(-33.87);
  });

  it('says it does not know, rather than guessing, when there is no road distance', async () => {
    road = null;

    expect(await outOfAreaFor(GOULBURN)).toEqual({
      kind: 'unknown',
      zoneId: 'z-syd',
      zoneLabel: 'Sydney',
    });
  });

  it('charges nothing when the road only just leaves the circle', async () => {
    road = 60.4;

    expect(await outOfAreaFor(GOULBURN)).toEqual({ kind: 'inside' });
  });

  it('never applies when no zone has a pin', async () => {
    zones = [{ id: 'z-x', label: 'No pin', pin: null }];

    expect(await outOfAreaFor(GOULBURN)).toEqual({ kind: 'inside' });
  });
});
