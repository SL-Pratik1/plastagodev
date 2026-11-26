import { distanceKm, type LatLng } from '../../lib/geo.js';
import { logger } from '../../lib/logger.js';
import { getMapsProvider } from '../../integrations/maps.js';
import { settingsRepository } from '../settings/settings.repository.js';

const log = logger.child({ module: 'out-of-area' });

/**
 * Matt, 16 Nov: "If a job is out of area, the on-road distance from the edge
 * of the nearest zone needs to be calculated and added to the job at the Out
 * of Area price per km."
 *
 * ── What "out of area" means here ─────────────────────────────────────────
 * A zone is a pin with a radius. A job whose address lies outside EVERY
 * zone's circle is out of area; the nearest zone is the one whose edge is
 * closest. The distance charged is the road distance from that zone's pin to
 * the address, less its radius — "from the edge" — in whole km, one way.
 *
 * Zones without a pin take no part: with none pinned, nothing is out of area.
 */
export type OutOfAreaAnswer =
  | { kind: 'inside' }
  | { kind: 'outside'; zoneId: string; zoneLabel: string; km: number }
  /** Outside every zone, but the road distance could not be had. */
  | { kind: 'unknown'; zoneId: string; zoneLabel: string };

export async function outOfAreaFor(point: LatLng): Promise<OutOfAreaAnswer> {
  const zones = (await settingsRepository.activeZones()).flatMap((zone) =>
    zone.pin ? [{ id: zone.id, label: zone.label, pin: zone.pin }] : [],
  );
  if (zones.length === 0) return { kind: 'inside' };

  let nearest: (typeof zones)[number] | null = null;
  let nearestGap = Number.POSITIVE_INFINITY;
  for (const zone of zones) {
    const straight = distanceKm(zone.pin, point);
    if (straight <= zone.pin.radiusKm) return { kind: 'inside' };
    const gap = straight - zone.pin.radiusKm;
    if (gap < nearestGap) {
      nearest = zone;
      nearestGap = gap;
    }
  }
  if (!nearest) return { kind: 'inside' };

  let road: number | null;
  try {
    road = await getMapsProvider().roadDistanceKm(nearest.pin, point);
  } catch (error) {
    log.warn({ err: error }, 'road distance threw');
    road = null;
  }
  if (road === null) return { kind: 'unknown', zoneId: nearest.id, zoneLabel: nearest.label };

  // From the edge: the road from the pin, less the radius the zone already covers.
  const km = Math.round(road - nearest.pin.radiusKm);
  if (km < 1) return { kind: 'inside' };
  return { kind: 'outside', zoneId: nearest.id, zoneLabel: nearest.label, km };
}
