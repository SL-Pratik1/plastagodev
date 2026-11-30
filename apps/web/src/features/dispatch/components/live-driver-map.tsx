import type { LiveDriver } from '@plastago/shared';
import { Skeleton } from '@plastago/ui';
import { useEffect, useRef, useState } from 'react';
import {
  loadGoogleMaps,
  onMapKeyRefused,
  type GoogleMap,
  type GoogleMapsApi,
  type GoogleMarker,
  type GooglePolyline,
  type LatLngLiteral,
} from '@/lib/google-maps';
import { formatTime } from '@/lib/format';
import { initialsOf, STALE_COLOUR, type LiveMapDriver } from '@/features/dispatch/live-drivers';

/** The hover text on a driver's marker. */
function markerTitle(driver: LiveDriver, lastSeenAgo: string): string {
  const truck = driver.vehicleLabel ?? 'No truck chosen';
  const run = driver.runName ? ` · ${driver.runName}` : '';
  const fix = driver.position ? ` · fix at ${formatTime(driver.position.recordedAt)}` : '';
  return `${driver.driverName} · ${truck}${run} · last seen ${lastSeenAgo}${fix}`;
}

const SYDNEY = { lat: -33.8688, lng: 151.2093 };

/**
 * Points closer together than this (degrees, about a kilometre) are centred at
 * street zoom rather than framed (30 Nov live check). A driver who has just
 * started has one fix, sent twice — as the route's first point and as their
 * position — and framing that zero-size box zoomed Google to its limit: a
 * blank grey square with no streets.
 */
const FRAME_MIN_SPAN = 0.01;
const STREET_ZOOM = 14;

/**
 * The live driver map on Google's tiles (25 Nov): each driver at their newest
 * fix, with today's route behind them in their colour. Grey once nothing has
 * come in for 5 minutes.
 *
 * Frames everyone once; after that the allocator's pan and zoom are kept across
 * the 15-second refresh, and only `focus` moves the view — a click on a driver
 * in the list.
 */
export function LiveDriverGoogleMap({
  drivers,
  focus,
  onUnavailable,
}: {
  drivers: readonly LiveMapDriver[];
  focus: { driverId: string; nonce: number } | null;
  onUnavailable: (reason: string) => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const map = useRef<GoogleMap | null>(null);
  const markers = useRef<GoogleMarker[]>([]);
  const lines = useRef<GooglePolyline[]>([]);
  const framed = useRef(false);
  const [api, setApi] = useState<GoogleMapsApi | null>(null);

  // The latest drivers, for the drawing effect — keyed on what they SAY.
  const latest = useRef(drivers);
  useEffect(() => {
    latest.current = drivers;
  }, [drivers]);
  const signature = drivers
    .map(
      ({ driver, colour, stale, lastSeenAgo }) =>
        `${driver.driverId}:${driver.position?.recordedAt ?? '-'}:${String(driver.route.length)}:${colour}:${String(stale)}:${lastSeenAgo}`,
    )
    .join('|');

  useEffect(() => {
    let live = true;
    loadGoogleMaps().then(
      (loaded) => {
        if (live) setApi(loaded);
      },
      (error: unknown) => {
        if (live) onUnavailable(error instanceof Error ? error.message : 'The map could not load');
      },
    );
    const stopListening = onMapKeyRefused(() => {
      if (live) onUnavailable('Google refused the map key for this address');
    });
    return () => {
      live = false;
      stopListening();
    };
  }, [onUnavailable]);

  useEffect(() => {
    if (!api || !element.current || map.current) return;
    map.current = new api.Map(element.current, {
      center: SYDNEY,
      zoom: 9,
      mapTypeControl: false,
      streetViewControl: false,
      fullscreenControl: true,
      clickableIcons: false,
    });
  }, [api]);

  useEffect(() => {
    const current = map.current;
    if (!api || !current) return;

    for (const line of lines.current) line.setMap(null);
    for (const marker of markers.current) marker.setMap(null);

    const shown = latest.current;
    lines.current = shown
      .filter(({ driver }) => driver.route.length >= 2)
      .map(
        ({ driver, colour, stale }) =>
          new api.Polyline({
            map: current,
            path: driver.route.map((point) => ({ lat: point.latitude, lng: point.longitude })),
            strokeColor: stale ? STALE_COLOUR : colour,
            strokeOpacity: stale ? 0.55 : 0.85,
            strokeWeight: 4,
            clickable: false,
            zIndex: stale ? 1 : 2,
          }),
      );

    markers.current = shown.flatMap(({ driver, colour, stale, lastSeenAgo }) => {
      if (!driver.position) return [];
      return [
        new api.Marker({
          map: current,
          position: { lat: driver.position.latitude, lng: driver.position.longitude },
          title: markerTitle(driver, lastSeenAgo),
          label: {
            text: initialsOf(driver.driverName),
            color: '#ffffff',
            fontSize: '11px',
            fontWeight: '700',
          },
          icon: {
            path: api.SymbolPath.CIRCLE,
            scale: 14,
            fillColor: stale ? STALE_COLOUR : colour,
            fillOpacity: 1,
            strokeColor: '#ffffff',
            strokeWeight: 2,
          },
          // A live driver is drawn over a stale one.
          zIndex: stale ? 3 : 4,
        }),
      ];
    });

    const everything: LatLngLiteral[] = shown.flatMap(({ driver }) => [
      ...driver.route.map((point) => ({ lat: point.latitude, lng: point.longitude })),
      ...(driver.position
        ? [{ lat: driver.position.latitude, lng: driver.position.longitude }]
        : []),
    ]);
    if (!framed.current && everything.length > 0) {
      framed.current = true;
      const lats = everything.map((point) => point.lat);
      const lngs = everything.map((point) => point.lng);
      const north = Math.max(...lats);
      const south = Math.min(...lats);
      const east = Math.max(...lngs);
      const west = Math.min(...lngs);
      if (north - south < FRAME_MIN_SPAN && east - west < FRAME_MIN_SPAN) {
        current.setCenter({ lat: (north + south) / 2, lng: (east + west) / 2 });
        current.setZoom(STREET_ZOOM);
      } else {
        const bounds = new api.LatLngBounds();
        for (const point of everything) bounds.extend(point);
        current.fitBounds(bounds, 48);
      }
    }
  }, [api, signature]);

  // A click on a driver in the list brings them into view.
  useEffect(() => {
    const current = map.current;
    if (!focus || !current) return;
    const target = latest.current.find(({ driver }) => driver.driverId === focus.driverId);
    if (!target?.driver.position) return;
    current.setCenter({
      lat: target.driver.position.latitude,
      lng: target.driver.position.longitude,
    });
    current.setZoom(Math.max(current.getZoom() ?? 0, 14));
  }, [focus]);

  useEffect(
    () => () => {
      for (const line of lines.current) line.setMap(null);
      for (const marker of markers.current) marker.setMap(null);
      lines.current = [];
      markers.current = [];
    },
    [],
  );

  return (
    <div className="relative aspect-video w-full overflow-hidden rounded-lg border border-border">
      <div ref={element} role="region" aria-label="Live map of the drivers" className="size-full" />
      {!api && <Skeleton className="absolute inset-0 rounded-none" />}
    </div>
  );
}

/**
 * The same drivers and routes, plotted without a map behind them — what shows
 * when Google will not draw one (no key, the key refused at this address, no
 * connection). The shapes and positions are right; there are just no streets.
 */
export function LiveDriverPlot({ drivers }: { drivers: readonly LiveMapDriver[] }) {
  const points = drivers.flatMap(({ driver }) => [
    ...driver.route,
    ...(driver.position ? [driver.position] : []),
  ]);
  const lats = points.map((point) => point.latitude);
  const lngs = points.map((point) => point.longitude);
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const minLng = Math.min(...lngs);
  const maxLng = Math.max(...lngs);
  // A single point, or a truck that has not moved, still needs a frame.
  const latSpan = maxLat - minLat || 0.01;
  const lngSpan = maxLng - minLng || 0.01;
  const x = (longitude: number) => ((longitude - minLng) / lngSpan) * 84 + 8;
  const y = (latitude: number) => ((maxLat - latitude) / latSpan) * 84 + 8;

  return (
    <div className="relative aspect-video w-full overflow-hidden rounded-lg border border-border bg-muted/40">
      <svg
        aria-hidden
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        className="absolute inset-0 size-full"
      >
        {[20, 40, 60, 80].map((at) => (
          <g key={at}>
            <line
              x1="0"
              y1={at}
              x2="100"
              y2={at}
              stroke="var(--color-chart-grid)"
              vectorEffect="non-scaling-stroke"
            />
            <line
              x1={at}
              y1="0"
              x2={at}
              y2="100"
              stroke="var(--color-chart-grid)"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        ))}
        {drivers
          .filter(({ driver }) => driver.route.length >= 2)
          .map(({ driver, colour, stale }) => (
            <polyline
              key={driver.driverId}
              points={driver.route
                .map((point) => `${String(x(point.longitude))},${String(y(point.latitude))}`)
                .join(' ')}
              fill="none"
              stroke={stale ? STALE_COLOUR : colour}
              strokeOpacity={stale ? 0.6 : 0.9}
              strokeWidth={3}
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
      </svg>

      <ul className="absolute inset-0">
        {drivers.map(({ driver, colour, stale, lastSeenAgo }) =>
          driver.position ? (
            <li
              key={driver.driverId}
              className="absolute -translate-x-1/2 -translate-y-1/2"
              style={{
                left: `${String(x(driver.position.longitude))}%`,
                top: `${String(y(driver.position.latitude))}%`,
              }}
            >
              <span
                title={markerTitle(driver, lastSeenAgo)}
                className="grid size-7 place-items-center rounded-full border-2 border-card text-[10px] font-bold text-white shadow-sm"
                style={{ background: stale ? STALE_COLOUR : colour }}
              >
                {initialsOf(driver.driverName)}
                <span className="sr-only">
                  {driver.driverName}, last seen {lastSeenAgo}
                </span>
              </span>
            </li>
          ) : null,
        )}
      </ul>
    </div>
  );
}
