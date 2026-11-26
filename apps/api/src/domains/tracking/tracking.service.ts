import {
  LIVE_DRIVER_STALE_AFTER_SECONDS,
  type LiveDriver,
  type LiveDriverMap,
  type LiveRoutePoint,
  type LocationPing,
} from '@plastago/shared';
import { AppError } from '../../lib/app-error.js';
import { startOfToday, todayInSydney } from '../../lib/business-day.js';
import { trackingRepository, type LocationRow } from './tracking.repository.js';

/**
 * The live driver map (25 Nov).
 *
 * ── Never when off duty ───────────────────────────────────────────────────
 * The phone is told to send only while a run is started, but the server does
 * not take its word for it: every position is checked against the driver's
 * runs for today, and one sent with no started run is refused and not stored.
 * A subcontractor's evening drive home must never reach this collection, and
 * a buggy or old app build must not be able to put it there.
 */

/** A position older than this is not live; it was queued, and is refused. */
const MAX_PING_AGE_MS = 30 * 60_000;

/** A fix rougher than this (a cell tower, not GPS) is left off the route. */
const ROUGH_FIX_METRES = 200;

/** Points closer than this to the last one kept are the truck standing still. */
const PARKED_METRES = 15;

export interface TrackingCaller {
  userId: string;
}

/** Great-circle distance in metres — good to a metre at these scales. */
export function metresBetween(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number {
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = toRadians(b.latitude - a.latitude);
  const dLng = toRadians(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(a.latitude)) * Math.cos(toRadians(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * The route as the map draws it: oldest first, rough fixes dropped, and a truck
 * parked on site for forty minutes reduced to one point instead of eighty. The
 * newest good point is always kept, so the line reaches the marker.
 */
export function thinRoute(points: readonly LocationRow[]): LiveRoutePoint[] {
  const usable = points.filter(
    (point) => point.accuracyMetres === null || point.accuracyMetres <= ROUGH_FIX_METRES,
  );
  const kept: LocationRow[] = [];

  usable.forEach((point, index) => {
    const previous = kept.at(-1);
    const isLast = index === usable.length - 1;
    if (!previous || isLast || metresBetween(previous, point) >= PARKED_METRES) {
      kept.push(point);
    }
  });

  return kept.map((point) => ({
    latitude: point.latitude,
    longitude: point.longitude,
    recordedAt: point.recordedAt.toISOString(),
  }));
}

export const trackingService = {
  /**
   * Stores one position — only if the driver is working a started run today.
   *
   * 409 when they are not: the phone should stop until a stop is started. A
   * fast phone clock is pulled back to the server's, so the route never runs
   * into the future.
   */
  async recordPing(ping: LocationPing, caller: TrackingCaller, now = new Date()): Promise<void> {
    const occurredAt = new Date(ping.occurredAt);

    if (now.getTime() - occurredAt.getTime() > MAX_PING_AGE_MS) {
      throw AppError.validation(
        'That position is more than 30 minutes old. Location is live only — do not queue it; send the current one instead.',
        [{ path: 'occurredAt', message: 'More than 30 minutes ago' }],
      );
    }

    const run = await trackingRepository.startedRunFor(caller.userId, todayInSydney(now));
    if (!run) {
      throw AppError.conflict(
        'Your location is only shared while a run is started. It switches on when you start driving to a stop today.',
      );
    }

    await trackingRepository.record({
      driverId: caller.userId,
      runId: run.id,
      latitude: ping.position.latitude,
      longitude: ping.position.longitude,
      accuracyMetres:
        ping.position.accuracyMetres === null ? null : Math.round(ping.position.accuracyMetres),
      recordedAt: occurredAt > now ? now : occurredAt,
      receivedAt: now,
    });
  },

  /**
   * Every driver, today: where they are, their truck, when we last heard and
   * the way they came. Drivers seen today come first, most recent first.
   */
  async liveMap(now = new Date()): Promise<LiveDriverMap> {
    const date = todayInSydney(now);
    const positions = await trackingRepository.positionsSince(startOfToday(now));

    const byDriver = new Map<string, LocationRow[]>();
    for (const point of positions) {
      const list = byDriver.get(point.driverId);
      if (list) list.push(point);
      else byDriver.set(point.driverId, [point]);
    }

    const seenIds = [...byDriver.keys()];
    const latestRunIds = seenIds.flatMap((id) => {
      const latest = byDriver.get(id)?.at(-1);
      return latest ? [latest.runId] : [];
    });

    const drivers = await trackingRepository.drivers(seenIds);
    const [vehicles, runNames] = await Promise.all([
      trackingRepository.vehiclesFor(
        drivers.map((driver) => driver.id),
        date,
      ),
      trackingRepository.runNames(latestRunIds),
    ]);

    const live: LiveDriver[] = drivers.map((driver) => {
      const points = byDriver.get(driver.id) ?? [];
      const latest = points.at(-1) ?? null;
      const lastSeen = points.reduce<Date | null>(
        (max, point) => (max === null || point.receivedAt > max ? point.receivedAt : max),
        null,
      );
      const vehicle = vehicles.get(driver.id) ?? null;

      return {
        driverId: driver.id,
        driverName: driver.name,
        mobile: driver.mobile,
        vehicleLabel: vehicle?.label ?? null,
        vehicleRego: vehicle?.rego ?? null,
        runId: latest?.runId ?? null,
        runName: latest ? (runNames.get(latest.runId) ?? null) : null,
        lastSeenAt: lastSeen ? lastSeen.toISOString() : null,
        position: latest
          ? {
              latitude: latest.latitude,
              longitude: latest.longitude,
              accuracyMetres: latest.accuracyMetres,
              recordedAt: latest.recordedAt.toISOString(),
            }
          : null,
        route: thinRoute(points),
      };
    });

    live.sort((a, b) => {
      if (a.lastSeenAt && b.lastSeenAt) return b.lastSeenAt.localeCompare(a.lastSeenAt);
      if (a.lastSeenAt) return -1;
      if (b.lastSeenAt) return 1;
      return a.driverName.localeCompare(b.driverName);
    });

    return {
      date,
      serverTime: now.toISOString(),
      staleAfterSeconds: LIVE_DRIVER_STALE_AFTER_SECONDS,
      drivers: live,
    };
  },
};
