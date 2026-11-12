import {
  MAX_ZONE_RADIUS_KM,
  type PinSuburb,
  type ZonePinPreview,
  type ZoneSummary,
} from '@plastago/shared';
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Dialog,
  Field,
  Input,
  Spinner,
  useToast,
} from '@plastago/ui';
import { MapPinIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { describeError } from '@/lib/error-message';
import {
  GOOGLE_MAPS_ENABLED,
  loadGoogleMaps,
  onMapKeyRefused,
  type GoogleCircle,
  type GoogleMap,
  type GoogleMapsApi,
  type GoogleMarker,
} from '@/lib/google-maps';
import { useApplyZonePin, useLocalitySearch, useZonePinPreview } from '../queries';

/**
 * A zone's suburbs from a pin and a radius (Matt, 6 Nov): *"put a pin here and
 * say, within 25 kilometres of that area, I want to put all those suburbs into
 * a zone… because that's a lot of data entry."*
 *
 * Choose the centre (a suburb, or a click on the map where the map can load),
 * the distance, then "Find suburbs" — every NSW suburb inside the circle, and
 * what adding it would do. New suburbs start ticked; a suburb another zone
 * already has is only moved if it is ticked. Nothing is saved until "Add".
 */

interface Centre {
  latitude: number;
  longitude: number;
  label: string;
}

const DEFAULT_RADIUS_KM = 25;
/** Where the map opens before a centre is chosen. */
const SYDNEY = { lat: -33.8688, lng: 151.2093 };

function radiusProblem(raw: string): string | null {
  const value = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(value)) return 'Enter the distance in km';
  if (!Number.isInteger(value)) return 'Use whole kilometres, e.g. 25';
  if (value < 1) return 'At least 1 km';
  if (value > MAX_ZONE_RADIUS_KM) return `At most ${String(MAX_ZONE_RADIUS_KM)} km at a time`;
  return null;
}

const STATUS_TEXT: Record<PinSuburb['status'], string> = {
  new: 'New',
  'in-this-zone': 'Already in this zone',
  'in-other-zone': 'In another zone',
  retired: 'Retired',
};

export function ZonePinDialog({ zone, onClose }: { zone: ZoneSummary; onClose: () => void }) {
  const toast = useToast();
  const preview = useZonePinPreview();
  const apply = useApplyZonePin();

  const [centre, setCentre] = useState<Centre | null>(
    zone.pin ? { ...zone.pin, label: `The pin saved on ${zone.label}` } : null,
  );
  const [radiusRaw, setRadiusRaw] = useState(String(zone.pin?.radiusKm ?? DEFAULT_RADIUS_KM));
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [found, setFound] = useState<ZonePinPreview | null>(null);
  const [add, setAdd] = useState<ReadonlySet<string>>(new Set());
  const [move, setMove] = useState<ReadonlySet<string>>(new Set());

  const results = useLocalitySearch(search);
  const radiusError = radiusProblem(radiusRaw);
  const radiusKm = radiusError ? null : Number(radiusRaw);

  /*
   * A changed pin or distance makes the list stale: the server would refuse
   * ids outside the new circle. So the list goes, and "Find" is asked again.
   */
  const forget = () => {
    setFound(null);
    setAdd(new Set());
    setMove(new Set());
  };
  const chooseCentre = (next: Centre) => {
    setCentre(next);
    setError(null);
    forget();
  };

  const find = async () => {
    if (!centre) {
      setError('Choose the centre first — a suburb, or a click on the map');
      return;
    }
    if (radiusKm === null) return;
    try {
      const result = await preview.mutateAsync({
        zoneId: zone.id,
        latitude: centre.latitude,
        longitude: centre.longitude,
        radiusKm,
      });
      setFound(result);
      // New suburbs start ticked; anything another zone has waits to be asked.
      setAdd(
        new Set(result.suburbs.filter((row) => row.status === 'new').map((row) => row.localityId)),
      );
      setMove(new Set());
      setError(null);
    } catch (caught) {
      const described = describeError(caught);
      setError(described.detail ?? described.title);
    }
  };

  const save = async () => {
    if (!centre || radiusKm === null || !found) return;
    try {
      const result = await apply.mutateAsync({
        zoneId: zone.id,
        latitude: centre.latitude,
        longitude: centre.longitude,
        radiusKm,
        add: [...add],
        move: [...move],
      });
      const parts = [
        `${String(result.added)} suburb${result.added === 1 ? '' : 's'} added`,
        ...(result.moved > 0 ? [`${String(result.moved)} moved here`] : []),
        ...(result.skipped > 0 ? [`${String(result.skipped)} already there`] : []),
      ];
      toast.success(
        `${zone.label}: ${parts.join(', ')}`,
        'New bookings in these suburbs are priced in this zone.',
      );
      onClose();
    } catch (caught) {
      const described = describeError(caught);
      setError(described.detail ?? described.title);
    }
  };

  const counts = useMemo(() => {
    const tally = { new: 0, 'in-this-zone': 0, 'in-other-zone': 0, retired: 0 };
    for (const row of found?.suburbs ?? []) tally[row.status] += 1;
    return tally;
  }, [found]);

  const ticked = add.size + move.size;
  const toggle = (row: PinSuburb, on: boolean) => {
    if (row.status === 'new') {
      const next = new Set(add);
      if (on) next.add(row.localityId);
      else next.delete(row.localityId);
      setAdd(next);
    } else if (row.placeId !== null) {
      const next = new Set(move);
      if (on) next.add(row.placeId);
      else next.delete(row.placeId);
      setMove(next);
    }
  };
  const isTicked = (row: PinSuburb) =>
    row.status === 'new' ? add.has(row.localityId) : row.placeId !== null && move.has(row.placeId);

  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      title={`Add suburbs to ${zone.label} from a pin`}
      description="Every NSW suburb whose centre is within the distance of the pin. New ones are ticked; a suburb another zone already has moves only if you tick it. Moving a suburb prices its next booking in this zone — jobs already booked keep theirs."
      footer={
        <>
          <Button variant="outline" onClick={onClose} className="w-full sm:w-auto">
            Cancel
          </Button>
          <Button
            onClick={() => void save()}
            disabled={!found || ticked === 0 || apply.isPending}
            className="w-full sm:w-auto"
          >
            {apply.isPending && <Spinner className="text-current" />}
            {move.size > 0
              ? `Add ${String(add.size)} and move ${String(move.size)}`
              : `Add ${String(add.size)} suburb${add.size === 1 ? '' : 's'}`}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_8rem_auto] sm:items-end">
          <Field id="pin-centre" label="Centre">
            {(aria) => (
              <Input
                {...aria}
                value={search}
                placeholder="Start typing a suburb or postcode"
                autoComplete="off"
                onChange={(event) => {
                  setSearch(event.target.value);
                }}
              />
            )}
          </Field>
          <Field id="pin-radius" label="Within (km)" error={radiusError ?? undefined}>
            {(aria) => (
              <Input
                {...aria}
                type="number"
                inputMode="numeric"
                min={1}
                max={MAX_ZONE_RADIUS_KM}
                step={1}
                value={radiusRaw}
                onChange={(event) => {
                  setRadiusRaw(event.target.value);
                  forget();
                }}
              />
            )}
          </Field>
          <Button
            variant="outline"
            onClick={() => void find()}
            disabled={preview.isPending || radiusKm === null}
          >
            {preview.isPending ? <Spinner className="text-current" /> : <MapPinIcon aria-hidden />}
            Find suburbs
          </Button>
        </div>
        {/* Under the row, not inside the field — so the three controls stay in line. */}
        <p className="-mt-2 text-xs text-muted-foreground">
          {centre ? `Centred on ${centre.label}` : 'Type a suburb or postcode, or click the map'}
        </p>

        {search.trim().length >= 2 && (results.data ?? []).length > 0 && (
          <div
            role="listbox"
            aria-label="Suburbs to centre on"
            className="max-h-40 overflow-y-auto rounded-md border border-border"
          >
            {(results.data ?? []).map((locality) => (
              <button
                key={locality.id}
                type="button"
                role="option"
                aria-selected={false}
                className="block w-full px-3 py-1.5 text-left text-sm hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
                onClick={() => {
                  chooseCentre({
                    latitude: locality.latitude,
                    longitude: locality.longitude,
                    label: locality.label,
                  });
                  setSearch('');
                }}
              >
                {locality.label}
              </button>
            ))}
          </div>
        )}

        <PinMap
          centre={centre}
          radiusKm={radiusKm}
          onPick={(latitude, longitude) => {
            chooseCentre({
              latitude,
              longitude,
              label: `the map pin (${latitude.toFixed(4)}, ${longitude.toFixed(4)})`,
            });
          }}
        />

        {error && (
          <Alert variant="destructive" title="That did not work">
            {error}
          </Alert>
        )}

        {found && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <p>
                <strong>{found.suburbs.length}</strong> suburb
                {found.suburbs.length === 1 ? '' : 's'} within {radiusRaw} km — {counts.new} new,{' '}
                {counts['in-this-zone']} already here, {counts['in-other-zone']} in other zones,{' '}
                {counts.retired} retired.
              </p>
              <span className="flex gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setAdd(
                      new Set(
                        found.suburbs
                          .filter((row) => row.status === 'new')
                          .map((row) => row.localityId),
                      ),
                    );
                  }}
                >
                  Tick all new
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setAdd(new Set());
                    setMove(new Set());
                  }}
                >
                  Untick all
                </Button>
              </span>
            </div>

            {found.suburbs.length === 0 ? (
              <p className="py-4 text-center text-sm text-muted-foreground">
                No NSW suburb has its centre that close to the pin. Try a wider distance.
              </p>
            ) : (
              <ul className="max-h-80 divide-y divide-border overflow-y-auto rounded-md border border-border">
                {found.suburbs.map((row) => {
                  const fixed = row.status === 'in-this-zone';
                  return (
                    <li key={row.localityId} className="flex items-center gap-3 px-3 py-2 text-sm">
                      <Checkbox
                        checked={fixed || isTicked(row)}
                        disabled={fixed}
                        aria-label={
                          row.status === 'new'
                            ? `Add ${row.label}`
                            : row.status === 'retired'
                              ? `Bring ${row.label} back in ${zone.label}`
                              : `Move ${row.label} to ${zone.label}`
                        }
                        onChange={(event) => {
                          toggle(row, event.target.checked);
                        }}
                      />
                      <span className="min-w-0 flex-1 truncate">{row.label}</span>
                      <span className="shrink-0 tabular-nums text-muted-foreground">
                        {row.distanceKm.toLocaleString('en-AU')} km
                      </span>
                      <Badge
                        variant={
                          row.status === 'new'
                            ? 'success'
                            : row.status === 'in-other-zone'
                              ? 'warning'
                              : row.status === 'retired'
                                ? 'outline'
                                : 'secondary'
                        }
                      >
                        {row.status === 'in-other-zone' && row.zoneLabel
                          ? `In ${row.zoneLabel}`
                          : STATUS_TEXT[row.status]}
                      </Badge>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}

/**
 * The pin on a map, with the circle drawn around it. A click moves the pin.
 *
 * Only where Google lets the map load (the browser key works on the live
 * sites, not on localhost); otherwise it says so, and the suburb picker above
 * does the same job.
 */
function PinMap({
  centre,
  radiusKm,
  onPick,
}: {
  centre: Centre | null;
  radiusKm: number | null;
  onPick: (latitude: number, longitude: number) => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const map = useRef<GoogleMap | null>(null);
  const marker = useRef<GoogleMarker | null>(null);
  const circle = useRef<GoogleCircle | null>(null);
  const [api, setApi] = useState<GoogleMapsApi | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(
    GOOGLE_MAPS_ENABLED ? null : 'No map is set up here',
  );
  // The latest handler, so the map's one click listener never calls a stale one.
  const pick = useRef(onPick);
  useEffect(() => {
    pick.current = onPick;
  }, [onPick]);

  useEffect(() => {
    if (!GOOGLE_MAPS_ENABLED) return;
    let live = true;
    loadGoogleMaps().then(
      (loaded) => {
        if (live) setApi(loaded);
      },
      (error: unknown) => {
        if (live) setUnavailable(error instanceof Error ? error.message : 'The map could not load');
      },
    );
    const stop = onMapKeyRefused(() => {
      if (live) setUnavailable('Google refused the map key for this address');
    });
    return () => {
      live = false;
      stop();
    };
  }, []);

  useEffect(() => {
    if (!api || !element.current || map.current) return;
    map.current = new api.Map(element.current, {
      center: SYDNEY,
      zoom: 9,
      mapTypeControl: false,
      streetViewControl: false,
      fullscreenControl: false,
      clickableIcons: false,
    });
    map.current.addListener('click', (event) => {
      if (event.latLng) pick.current(event.latLng.lat(), event.latLng.lng());
    });
  }, [api]);

  useEffect(() => {
    const current = map.current;
    if (!api || !current) return;
    marker.current?.setMap(null);
    circle.current?.setMap(null);
    marker.current = null;
    circle.current = null;
    if (!centre) return;

    const position = { lat: centre.latitude, lng: centre.longitude };
    marker.current = new api.Marker({
      map: current,
      position,
      title: centre.label,
      icon: {
        path: api.SymbolPath.CIRCLE,
        scale: 8,
        fillColor: '#1a4d3a',
        fillOpacity: 1,
        strokeColor: '#ffffff',
        strokeWeight: 2,
      },
    });
    if (radiusKm !== null) {
      circle.current = new api.Circle({
        map: current,
        center: position,
        radius: radiusKm * 1000,
        strokeColor: '#1a4d3a',
        strokeOpacity: 0.8,
        strokeWeight: 2,
        fillColor: '#1a4d3a',
        fillOpacity: 0.08,
        // Clicks fall through to the map, so the pin can be moved inside the circle.
        clickable: false,
      });
      const bounds = circle.current.getBounds();
      if (bounds) current.fitBounds(bounds, 24);
    } else {
      current.setCenter(position);
    }
  }, [api, centre, radiusKm]);

  if (unavailable) {
    return (
      <p className="rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
        The map is not available here ({unavailable}) — choose the centre by suburb above.
      </p>
    );
  }
  return (
    <div
      ref={element}
      role="application"
      aria-label="Map — click to move the pin"
      className="h-64 w-full overflow-hidden rounded-md border border-border bg-muted"
    />
  );
}
