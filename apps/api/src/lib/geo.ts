/**
 * Distance between two points on the earth, in kilometres (I3).
 *
 * ── Why this exists rather than a library ─────────────────────────────────
 * It is used for exactly one decision — "is this geocoded pin plausibly in the
 * suburb somebody picked?" — at a tolerance of tens of kilometres. Haversine on
 * a spherical earth is wrong by about 0.3% against the real ellipsoid, which at
 * a 25km threshold is under a hundred metres. Nothing here is close enough to
 * the boundary for that to change an answer, and a dependency that has to be
 * audited and updated forever is a poor trade for it.
 */
const EARTH_RADIUS_KM = 6371;

export interface LatLng {
  latitude: number;
  longitude: number;
}

export function distanceKm(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.latitude - a.latitude);
  const dLon = toRadians(b.longitude - a.longitude);

  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(a.latitude)) * Math.cos(toRadians(b.latitude)) * Math.sin(dLon / 2) ** 2;

  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The initial bearing from `a` towards `b`, in degrees clockwise from north. */
export function bearingDeg(a: LatLng, b: LatLng): number {
  const lat1 = toRadians(a.latitude);
  const lat2 = toRadians(b.latitude);
  const dLon = toRadians(b.longitude - a.longitude);

  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);

  return (toDegrees(Math.atan2(y, x)) + 360) % 360;
}

/** The point `km` from `origin` along a great circle leaving it on `bearing` degrees. */
export function destinationPoint(origin: LatLng, bearing: number, km: number): LatLng {
  const angular = km / EARTH_RADIUS_KM;
  const heading = toRadians(bearing);
  const lat1 = toRadians(origin.latitude);
  const lon1 = toRadians(origin.longitude);

  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(angular) + Math.cos(lat1) * Math.sin(angular) * Math.cos(heading),
  );
  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(heading) * Math.sin(angular) * Math.cos(lat1),
      Math.cos(angular) - Math.sin(lat1) * Math.sin(lat2),
    );

  return {
    latitude: toDegrees(lat2),
    // Normalised to -180..180, so a point near the antimeridian stays valid.
    longitude: ((toDegrees(lon2) + 540) % 360) - 180,
  };
}

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function toDegrees(radians: number): number {
  return (radians * 180) / Math.PI;
}
