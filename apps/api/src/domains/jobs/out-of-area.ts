import { bearingDeg, destinationPoint, distanceKm, type LatLng } from '../../lib/geo.js';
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
 * closest. The distance charged is the road distance from that zone's EDGE —
 * the point on its circle facing the address — to the address, in whole km,
 * one way. See `edgeToward`.
 *
 * Zones without a pin take no part: with none pinned, nothing is out of area.
 */
export type OutOfAreaAnswer =
  | { kind: 'inside' }
  | { kind: 'outside'; zoneId: string; zoneLabel: string; km: number }
  /** Outside every zone, but the road distance could not be had. */
  | { kind: 'unknown'; zoneId: string; zoneLabel: string };

/** A zone that takes part: it has a pin and a radius. */
export interface PinnedZone {
  id: string;
  label: string;
  pin: { latitude: number; longitude: number; radiusKm: number };
}

/** The active zones that have a pin — the only ones that take part. */
export async function pinnedZones(): Promise<PinnedZone[]> {
  return (await settingsRepository.activeZones()).flatMap((zone) =>
    zone.pin ? [{ id: zone.id, label: zone.label, pin: zone.pin }] : [],
  );
}

/**
 * The zone a point belongs with, and whether it is inside that zone's circle.
 *
 * ── One rule, two callers, so they cannot drift ───────────────────────────
 * `outOfAreaFor` below measures the km from this zone, and (Matt, 7 Dec) an
 * unlisted NSW suburb picked on a booking is ADDED to the register under this
 * zone (`placeService.lookUpAddress`), which is what prices it. If the two
 * chose differently, a job could be priced at one zone's rates and charged
 * the km from another's edge.
 *
 * The rule:
 *  • inside one circle → that zone;
 *  • inside several (circles can overlap) → the one whose PIN is nearest, so a
 *    point a kilometre from one zone's centre is never handed to a wider
 *    neighbour whose circle merely reaches it;
 *  • inside none → the one whose EDGE is nearest — straight distance from the
 *    pin less its radius — which is the zone the out-of-area km are counted
 *    from (Matt, 16 Nov: "from the edge of the nearest zone").
 * Straight line only: no Google call, so this is safe on every address pick.
 *
 * Null when no zone has a pin.
 */
export function zoneFor(
  point: LatLng,
  zones: readonly PinnedZone[],
): { zone: PinnedZone; inside: boolean } | null {
  let containing: { zone: PinnedZone; distance: number } | null = null;
  let nearestEdge: { zone: PinnedZone; gap: number } | null = null;
  for (const zone of zones) {
    const distance = distanceKm(zone.pin, point);
    if (distance <= zone.pin.radiusKm) {
      if (!containing || distance < containing.distance) containing = { zone, distance };
      continue;
    }
    const gap = distance - zone.pin.radiusKm;
    if (!nearestEdge || gap < nearestEdge.gap) nearestEdge = { zone, gap };
  }
  if (containing) return { zone: containing.zone, inside: true };
  return nearestEdge ? { zone: nearestEdge.zone, inside: false } : null;
}

export async function outOfAreaFor(point: LatLng): Promise<OutOfAreaAnswer> {
  const chosen = zoneFor(point, await pinnedZones());
  if (!chosen || chosen.inside) return { kind: 'inside' };
  const nearest = chosen.zone;

  let road: number | null;
  try {
    road = await getMapsProvider().roadDistanceKm(edgeToward(nearest.pin, point), point);
  } catch (error) {
    log.warn({ err: error }, 'road distance threw');
    road = null;
  }
  if (road === null) return { kind: 'unknown', zoneId: nearest.id, zoneLabel: nearest.label };

  // Already measured from the edge, so nothing is taken off.
  const km = Math.round(road);
  if (km < 1) return { kind: 'inside' };
  return { kind: 'outside', zoneId: nearest.id, zoneLabel: nearest.label, km };
}

/**
 * Where the road distance starts: the point on the zone's circle facing the
 * address — the pin, moved out by the radius on the bearing towards it.
 *
 * ⚠️ It used to be the road from the PIN less the radius (Matt's Sortd
 * ticket, Dec). Roads out of a city wind, so the road from the centre runs
 * well past the radius before it reaches the circle's edge, and taking off
 * only the straight radius charged those extra km to the customer.
 */
export function edgeToward(pin: PinnedZone['pin'], point: LatLng): LatLng {
  return destinationPoint(pin, bearingDeg(pin, point), pin.radiusKm);
}
