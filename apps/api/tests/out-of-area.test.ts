import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MapsProvider } from '../src/integrations/maps.js';

/**
 * Out of area (Matt, 16 Nov: "If a job is out of area, the on-road distance
 * from the edge of the nearest zone needs to be calculated and added to the
 * job at the Out of Area price per km").
 *
 * ── What these protect ───────────────────────────────────────────────────
 *  • Inside any zone's circle is never out of area.
 *  • Outside every circle, the NEAREST zone's edge is the start: the point on
 *    its circle facing the address. The km is the road from THAT point —
 *    nothing taken off — whole km, one way (Matt's Sortd ticket, Dec: the
 *    road from the pin less the radius overcharged).
 *  • No pinned zone, or no road distance, is never a guessed charge.
 */

let zones: Array<{
  id: string;
  label: string;
  pin: { latitude: number; longitude: number; radiusKm: number } | null;
}> = [];

// The real stub maps provider (straight line × 1.3) is used by the last block.
vi.mock('../src/config/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config/env.js')>();
  return { ...actual, env: { ...actual.env, MAPS_PROVIDER: 'stub' } };
});

vi.mock('../src/domains/settings/settings.repository.js', () => ({
  settingsRepository: { activeZones: () => Promise.resolve(zones) },
}));

const { outOfAreaFor, edgeToward } = await import('../src/domains/jobs/out-of-area.js');
const { setMapsProviderForTests, resetMapsProvider, getMapsProvider } =
  await import('../src/integrations/maps.js');
const { bearingDeg, destinationPoint, distanceKm } = await import('../src/lib/geo.js');

let road: number | null = null;
const asked: Array<{
  from: { latitude: number; longitude: number };
  to: { latitude: number; longitude: number };
}> = [];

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
    roadDistanceKm: (
      from: { latitude: number; longitude: number },
      to: { latitude: number; longitude: number },
    ) => {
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

  it('charges the road from the nearest zone’s EDGE, with nothing taken off', async () => {
    road = 135.4;

    const answer = await outOfAreaFor(GOULBURN);

    expect(answer).toEqual({ kind: 'outside', zoneId: 'z-syd', zoneLabel: 'Sydney', km: 135 });
    // Asked from Sydney's edge (not its pin, not Newcastle's), to the address.
    const from = asked[0]?.from;
    expect(from).toBeDefined();
    expect(from?.latitude).not.toBe(-33.87);
    expect(distanceKm(SYDNEY.pin, from ?? SYDNEY.pin)).toBeCloseTo(60, 6);
    expect(asked[0]?.to).toEqual(GOULBURN);
  });

  it('starts on the side of the circle facing the address', () => {
    const edge = edgeToward(SYDNEY.pin, GOULBURN);

    // On the circle…
    expect(distanceKm(SYDNEY.pin, edge)).toBeCloseTo(60, 6);
    // …and on the straight line from the pin to the address, so the two legs add up.
    expect(distanceKm(SYDNEY.pin, edge) + distanceKm(edge, GOULBURN)).toBeCloseTo(
      distanceKm(SYDNEY.pin, GOULBURN),
      6,
    );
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
    road = 0.4;

    expect(await outOfAreaFor(GOULBURN)).toEqual({ kind: 'inside' });
  });

  it('never applies when no zone has a pin', async () => {
    zones = [{ id: 'z-x', label: 'No pin', pin: null }];

    expect(await outOfAreaFor(GOULBURN)).toEqual({ kind: 'inside' });
  });
});

describe('the bearing and the point along it', () => {
  const ORIGIN = { latitude: -33.87, longitude: 151.21 };

  it('reads north, east, south and west the way a compass does', () => {
    expect(bearingDeg(ORIGIN, { latitude: -33.0, longitude: 151.21 })).toBeCloseTo(0, 6);
    expect(bearingDeg(ORIGIN, { latitude: -34.5, longitude: 151.21 })).toBeCloseTo(180, 6);
    expect(bearingDeg(ORIGIN, { latitude: -33.87, longitude: 152.0 })).toBeCloseTo(90, 0);
    expect(bearingDeg(ORIGIN, { latitude: -33.87, longitude: 150.0 })).toBeCloseTo(270, 0);
  });

  it('lands exactly that far away, on that bearing', () => {
    for (const bearing of [0, 45, 135, 225, 300]) {
      const point = destinationPoint(ORIGIN, bearing, 60);
      expect(distanceKm(ORIGIN, point)).toBeCloseTo(60, 6);
      expect(bearingDeg(ORIGIN, point)).toBeCloseTo(bearing, 6);
    }
  });
});

describe('with the stub maps provider (straight line × 1.3)', () => {
  beforeEach(() => {
    resetMapsProvider();
    const stub = getMapsProvider();
    expect(stub.name).toBe('stub');
    setMapsProviderForTests({
      ...stub,
      roadDistanceKm: (from, to) => {
        asked.push({ from, to });
        return stub.roadDistanceKm(from, to);
      },
    });
  });

  it('charges the road from the edge — about the radius × 1.3 less than from the pin', async () => {
    const straight = distanceKm(SYDNEY.pin, GOULBURN);
    const fromEdge = Math.round(Math.round((straight - 60) * 1.3 * 10) / 10);
    const oldFromPin = Math.round(Math.round(straight * 1.3 * 10) / 10 - 60);

    const answer = await outOfAreaFor(GOULBURN);

    expect(answer).toEqual({ kind: 'outside', zoneId: 'z-syd', zoneLabel: 'Sydney', km: fromEdge });
    // The old rule charged the winding road inside the circle: 60 km × 0.3 more.
    expect(oldFromPin - fromEdge).toBeGreaterThanOrEqual(17);
    expect(oldFromPin - fromEdge).toBeLessThanOrEqual(19);
  });

  it('charges nothing to an address just outside the circle', async () => {
    // 0.3 km past Sydney's edge, due south: 0.39 km by the stub's road, under 1 km.
    const justOutside = destinationPoint(SYDNEY.pin, 180, 60.3);

    expect(await outOfAreaFor(justOutside)).toEqual({ kind: 'inside' });
  });

  it('still says inside, and asks nothing, for an address inside a zone', async () => {
    expect(await outOfAreaFor({ latitude: -33.75, longitude: 150.9 })).toEqual({ kind: 'inside' });
    expect(asked).toHaveLength(0);
  });
});
