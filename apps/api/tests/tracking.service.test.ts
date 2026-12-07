import { runSharesLocation } from '@plastago/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocationRow } from '../src/domains/tracking/tracking.repository.js';

/**
 * The live driver map (25 Nov) — the rules, with the repository faked.
 *
 * The real-Mongo half (which run counts as started, the 7-day expiry index) is
 * `tracking.integration.test.ts`.
 */

const repo = vi.hoisted(() => ({
  startedRunFor: vi.fn(),
  record: vi.fn(),
  positionsSince: vi.fn(),
  drivers: vi.fn(),
  vehiclesFor: vi.fn(),
  runNames: vi.fn(),
}));

vi.mock('../src/domains/tracking/tracking.repository.js', () => ({ trackingRepository: repo }));

const { metresBetween, thinRoute, trackingService } =
  await import('../src/domains/tracking/tracking.service.js');

const DRIVER = '6a0000000000000000000001';
const OTHER = '6a0000000000000000000002';
const RUN = '6b0000000000000000000001';
/** 10:00 in Sydney (AEDT, UTC+11) on 25 Nov 2026. */
const NOW = new Date('2026-11-24T23:00:00.000Z');

function ping(overrides: { occurredAt?: string; accuracyMetres?: number | null } = {}) {
  return {
    occurredAt: overrides.occurredAt ?? NOW.toISOString(),
    position: {
      latitude: -33.95,
      longitude: 150.75,
      accuracyMetres: overrides.accuracyMetres === undefined ? 8 : overrides.accuracyMetres,
    },
  };
}

function row(
  minutesAgo: number,
  latitude: number,
  longitude: number,
  extra: Partial<LocationRow> = {},
): LocationRow {
  const at = new Date(NOW.getTime() - minutesAgo * 60_000);
  return {
    driverId: DRIVER,
    runId: RUN,
    latitude,
    longitude,
    accuracyMetres: 10,
    recordedAt: at,
    receivedAt: at,
    source: 'ping',
    ...extra,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('runSharesLocation — when the phone shares its position', () => {
  it('is off before the first stop is started', () => {
    expect(runSharesLocation(['assigned', 'assigned'])).toBe(false);
  });

  it('switches on at the first "Start driving"', () => {
    expect(runSharesLocation(['in-transit', 'assigned'])).toBe(true);
  });

  it('stays on between stops', () => {
    expect(runSharesLocation(['completed', 'assigned'])).toBe(true);
    expect(runSharesLocation(['futile', 'booked'])).toBe(true);
  });

  it('switches off when the last stop is done', () => {
    expect(runSharesLocation(['completed', 'futile', 'cancelled'])).toBe(false);
  });

  it('is not switched on by the office finishing a stop', () => {
    expect(runSharesLocation(['admin-complete', 'assigned'])).toBe(false);
  });

  it('is off for a run with no stops', () => {
    expect(runSharesLocation([])).toBe(false);
  });
});

describe('recordPing', () => {
  it('stores the position against the started run', async () => {
    repo.startedRunFor.mockResolvedValue({ id: RUN, name: 'Run 1' });

    await trackingService.recordPing(ping({ accuracyMetres: 7.6 }), { userId: DRIVER }, NOW);

    expect(repo.startedRunFor).toHaveBeenCalledWith(DRIVER, '2026-11-25');
    expect(repo.record).toHaveBeenCalledWith({
      driverId: DRIVER,
      runId: RUN,
      latitude: -33.95,
      longitude: 150.75,
      accuracyMetres: 8,
      recordedAt: NOW,
      receivedAt: NOW,
      source: 'ping',
    });
  });

  it('refuses with 409 and stores nothing when no run is started', async () => {
    repo.startedRunFor.mockResolvedValue(null);

    await expect(trackingService.recordPing(ping(), { userId: DRIVER }, NOW)).rejects.toMatchObject(
      { status: 409, code: 'CONFLICT' },
    );
    expect(repo.record).not.toHaveBeenCalled();
  });

  it('refuses a position more than 30 minutes old with 422', async () => {
    repo.startedRunFor.mockResolvedValue({ id: RUN, name: 'Run 1' });
    const old = new Date(NOW.getTime() - 31 * 60_000).toISOString();

    await expect(
      trackingService.recordPing(ping({ occurredAt: old }), { userId: DRIVER }, NOW),
    ).rejects.toMatchObject({ status: 422, code: 'VALIDATION_FAILED' });
    expect(repo.record).not.toHaveBeenCalled();
  });

  it('pulls a fast phone clock back to the server time', async () => {
    repo.startedRunFor.mockResolvedValue({ id: RUN, name: 'Run 1' });
    const ahead = new Date(NOW.getTime() + 4 * 60_000).toISOString();

    await trackingService.recordPing(ping({ occurredAt: ahead }), { userId: DRIVER }, NOW);

    expect(repo.record).toHaveBeenCalledWith(expect.objectContaining({ recordedAt: NOW }));
  });

  it('keeps a null accuracy as null', async () => {
    repo.startedRunFor.mockResolvedValue({ id: RUN, name: 'Run 1' });

    await trackingService.recordPing(ping({ accuracyMetres: null }), { userId: DRIVER }, NOW);

    expect(repo.record).toHaveBeenCalledWith(expect.objectContaining({ accuracyMetres: null }));
  });

  it('asks about the SYDNEY day, not the UTC one', async () => {
    repo.startedRunFor.mockResolvedValue(null);
    // 7:30am on 25 Nov in Sydney is still 24 Nov in UTC.
    const morning = new Date('2026-11-24T20:30:00.000Z');

    await expect(
      trackingService.recordPing(
        ping({ occurredAt: morning.toISOString() }),
        { userId: DRIVER },
        morning,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(repo.startedRunFor).toHaveBeenCalledWith(DRIVER, '2026-11-25');
  });
});

describe('recordActionPosition — a job action moves the dot (7 Dec)', () => {
  function action(
    overrides: {
      occurredAt?: string | Date;
      position?: { latitude: number; longitude: number; accuracyMetres: number | null } | null;
    } = {},
  ) {
    return {
      driverId: DRIVER,
      occurredAt: overrides.occurredAt ?? NOW.toISOString(),
      position:
        overrides.position === undefined
          ? { latitude: -33.95, longitude: 150.75, accuracyMetres: 12.4 }
          : overrides.position,
    };
  }

  it('stores the position against the started run, marked as an action', async () => {
    repo.startedRunFor.mockResolvedValue({ id: RUN, name: 'Run 1' });

    await trackingService.recordActionPosition(action(), NOW);

    expect(repo.startedRunFor).toHaveBeenCalledWith(DRIVER, '2026-11-25');
    expect(repo.record).toHaveBeenCalledWith({
      driverId: DRIVER,
      runId: RUN,
      latitude: -33.95,
      longitude: 150.75,
      accuracyMetres: 12,
      recordedAt: NOW,
      receivedAt: NOW,
      source: 'action',
    });
  });

  it('takes a Date as well as an ISO string, and keeps the time the driver did it', async () => {
    repo.startedRunFor.mockResolvedValue({ id: RUN, name: 'Run 1' });
    const earlier = new Date(NOW.getTime() - 4 * 60_000);

    await trackingService.recordActionPosition(action({ occurredAt: earlier }), NOW);

    expect(repo.record).toHaveBeenCalledWith(
      expect.objectContaining({ recordedAt: earlier, receivedAt: NOW }),
    );
  });

  it('stores nothing, quietly, when no run is started', async () => {
    repo.startedRunFor.mockResolvedValue(null);

    await expect(trackingService.recordActionPosition(action(), NOW)).resolves.toBeUndefined();
    expect(repo.record).not.toHaveBeenCalled();
  });

  it('does nothing at all for an action with no position', async () => {
    await trackingService.recordActionPosition(action({ position: null }), NOW);

    expect(repo.startedRunFor).not.toHaveBeenCalled();
    expect(repo.record).not.toHaveBeenCalled();
  });

  it('skips a queued action more than 30 minutes old — where the truck was, not is', async () => {
    repo.startedRunFor.mockResolvedValue({ id: RUN, name: 'Run 1' });
    const old = new Date(NOW.getTime() - 31 * 60_000).toISOString();

    await expect(
      trackingService.recordActionPosition(action({ occurredAt: old }), NOW),
    ).resolves.toBeUndefined();
    expect(repo.record).not.toHaveBeenCalled();
  });

  it('pulls a fast phone clock back to the server time', async () => {
    repo.startedRunFor.mockResolvedValue({ id: RUN, name: 'Run 1' });
    const ahead = new Date(NOW.getTime() + 4 * 60_000).toISOString();

    await trackingService.recordActionPosition(action({ occurredAt: ahead }), NOW);

    expect(repo.record).toHaveBeenCalledWith(expect.objectContaining({ recordedAt: NOW }));
  });

  it('leaves off a fix that cannot be a place — 0, 0 or out of range', async () => {
    repo.startedRunFor.mockResolvedValue({ id: RUN, name: 'Run 1' });

    for (const position of [
      { latitude: 0, longitude: 0, accuracyMetres: null },
      { latitude: -133.9, longitude: 150.7, accuracyMetres: 5 },
      { latitude: -33.9, longitude: 250.7, accuracyMetres: 5 },
      { latitude: Number.NaN, longitude: 150.7, accuracyMetres: 5 },
    ]) {
      await trackingService.recordActionPosition(action({ position }), NOW);
    }

    expect(repo.record).not.toHaveBeenCalled();
  });

  it('never throws — the action is already saved', async () => {
    repo.startedRunFor.mockRejectedValueOnce(new Error('Mongo went away'));
    await expect(trackingService.recordActionPosition(action(), NOW)).resolves.toBeUndefined();

    repo.startedRunFor.mockResolvedValue({ id: RUN, name: 'Run 1' });
    repo.record.mockRejectedValueOnce(new Error('write refused'));
    await expect(trackingService.recordActionPosition(action(), NOW)).resolves.toBeUndefined();
  });

  it('asks about the SYDNEY day, not the UTC one', async () => {
    repo.startedRunFor.mockResolvedValue(null);
    const morning = new Date('2026-11-24T20:30:00.000Z');

    await trackingService.recordActionPosition(
      action({ occurredAt: morning.toISOString() }),
      morning,
    );

    expect(repo.startedRunFor).toHaveBeenCalledWith(DRIVER, '2026-11-25');
  });
});

describe('thinRoute', () => {
  it('drops the points of a truck standing still, but keeps the newest', () => {
    const parked = [
      row(10, -33.95, 150.75),
      row(9, -33.95001, 150.75001), // ~1.4 m
      row(8, -33.95002, 150.75), //  ~2 m
      row(7, -33.95003, 150.75001),
    ];

    const route = thinRoute(parked);

    expect(route).toHaveLength(2);
    expect(route[0]?.recordedAt).toBe(parked[0]?.recordedAt.toISOString());
    expect(route[1]?.recordedAt).toBe(parked[3]?.recordedAt.toISOString());
  });

  it('keeps every point of a truck on the move', () => {
    const moving = [row(3, -33.95, 150.75), row(2, -33.951, 150.75), row(1, -33.952, 150.75)];
    expect(thinRoute(moving)).toHaveLength(3);
  });

  it('leaves a rough fix off the route', () => {
    const route = thinRoute([
      row(3, -33.95, 150.75),
      row(2, -34.5, 151.2, { accuracyMetres: 1800 }),
      row(1, -33.951, 150.75),
    ]);
    expect(route.map((point) => point.latitude)).toEqual([-33.95, -33.951]);
  });

  it('returns nothing for nothing', () => {
    expect(thinRoute([])).toEqual([]);
  });

  it('measures distance in metres', () => {
    // One thousandth of a degree of latitude is about 111 m.
    expect(
      Math.round(
        metresBetween(
          { latitude: -33.95, longitude: 150.75 },
          { latitude: -33.951, longitude: 150.75 },
        ),
      ),
    ).toBe(111);
  });
});

describe('liveMap', () => {
  it('lists every driver, seen ones first, with truck, run, last seen and route', async () => {
    repo.positionsSince.mockResolvedValue([
      row(20, -33.95, 150.75),
      row(10, -33.96, 150.76),
      row(2, -33.97, 150.77, { receivedAt: new Date(NOW.getTime() - 60_000) }),
    ]);
    repo.drivers.mockResolvedValue([
      { id: OTHER, name: 'Aaron Idle', mobile: null },
      { id: DRIVER, name: 'Zed Driver', mobile: '0491570156' },
    ]);
    repo.vehiclesFor.mockResolvedValue(new Map([[DRIVER, { label: 'Hino 500', rego: 'PG01AA' }]]));
    repo.runNames.mockResolvedValue(new Map([[RUN, 'Run 1 — South West']]));

    const map = await trackingService.liveMap(NOW);

    expect(map.date).toBe('2026-11-25');
    expect(map.serverTime).toBe(NOW.toISOString());
    expect(map.staleAfterSeconds).toBe(300);
    // The seen driver comes first even though the other sorts first by name.
    expect(map.drivers.map((driver) => driver.driverName)).toEqual(['Zed Driver', 'Aaron Idle']);

    const [seen, idle] = map.drivers;
    expect(seen).toMatchObject({
      vehicleLabel: 'Hino 500',
      vehicleRego: 'PG01AA',
      runId: RUN,
      runName: 'Run 1 — South West',
      lastSeenAt: new Date(NOW.getTime() - 60_000).toISOString(),
      position: { latitude: -33.97, longitude: 150.77, accuracyMetres: 10 },
    });
    expect(seen?.route).toHaveLength(3);

    expect(idle).toMatchObject({ lastSeenAt: null, position: null, route: [], runId: null });
    expect(repo.drivers).toHaveBeenCalledWith([DRIVER]);
  });

  it('reads positions from the start of the Sydney day', async () => {
    repo.positionsSince.mockResolvedValue([]);
    repo.drivers.mockResolvedValue([]);
    repo.vehiclesFor.mockResolvedValue(new Map());
    repo.runNames.mockResolvedValue(new Map());

    await trackingService.liveMap(NOW);

    // Midnight 25 Nov in Sydney (UTC+11) is 13:00 UTC on the 24th.
    expect(repo.positionsSince).toHaveBeenCalledWith(new Date('2026-11-24T13:00:00.000Z'));
  });
});
