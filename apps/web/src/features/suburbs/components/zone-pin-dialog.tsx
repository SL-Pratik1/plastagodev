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
import { MapPinIcon, XIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AddressAutocomplete } from '@/components/address-autocomplete';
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
 * Choose the centre (a suburb, a typed street address — Matt, 16 Nov — or a
 * click on the map where the map can load), the distance, then "Find suburbs" — every NSW suburb inside the circle, and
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
    zone.pin ? { ...zone.pin, label: zone.pinLabel ?? `the pin saved on ${zone.label}` } : null,
  );
  const [radiusRaw, setRadiusRaw] = useState(String(zone.pin?.radiusKm ?? DEFAULT_RADIUS_KM));
  /*
   * The Centre box shows the suburb that was picked (23 Nov) — it used to empty
   * itself and leave only the small "Centred on…" line, which read as if the
   * pick had not taken. A saved area opens with its suburb's name in the box.
   */
  const [search, setSearch] = useState(zone.pin ? (zone.pinLabel ?? '') : '');
  const [centreFrom, setCentreFrom] = useState<'suburb' | 'address' | 'map' | 'saved' | null>(
    zone.pin ? 'saved' : null,
  );
  const [suggesting, setSuggesting] = useState(false);
  const [active, setActive] = useState(0);
  const [address, setAddress] = useState('');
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

  /* One centre at a time: picking a suburb empties the address box, and the other way round. */
  const suggestions = search.trim().length >= 2 ? (results.data ?? []) : [];
  const pickSuburb = (locality: { latitude: number; longitude: number; label: string }) => {
    chooseCentre({
      latitude: locality.latitude,
      longitude: locality.longitude,
      label: locality.label,
    });
    setCentreFrom('suburb');
    setSearch(locality.label);
    setAddress('');
    setSuggesting(false);
  };
  const clearCentre = () => {
    setSearch('');
    setSuggesting(false);
    if (centreFrom === 'suburb' || centreFrom === 'saved') {
      setCentre(null);
      setCentreFrom(null);
      forget();
    }
  };

  const find = async () => {
    if (!centre) {
      setError('Choose the centre first — a suburb, an address, or a click on the map');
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
      if (result.added === 0 && result.moved === 0 && ticked === 0) {
        toast.success(
          `${zone.label}: area saved`,
          `${String(radiusKm)} km around ${centre.label}.`,
        );
      } else {
        toast.success(
          `${zone.label}: ${parts.join(', ')}`,
          'New bookings in these suburbs are priced in this zone.',
        );
      }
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
      title={`Area — ${zone.label}`}
      description="Choose a centre and a distance. Suburbs inside the circle can be added to this zone (new ones are ticked; one in another zone moves only if you tick it), and the out-of-area charge measures from the circle's edge."
      footer={
        <>
          <Button variant="outline" onClick={onClose} className="w-full sm:w-auto">
            Cancel
          </Button>
          <Button
            onClick={() => void save()}
            disabled={!found || apply.isPending}
            className="w-full sm:w-auto"
          >
            {apply.isPending && <Spinner className="text-current" />}
            {/*
              Nothing ticked still saves the AREA (20 Nov): a zone whose suburbs
              are all in already needs its circle for the out-of-area charge.
            */}
            {ticked === 0
              ? 'Save area'
              : move.size > 0
                ? `Add ${String(add.size)} and move ${String(move.size)}`
                : `Add ${String(add.size)} suburb${add.size === 1 ? '' : 's'}`}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_8rem_auto] sm:items-end">
          {/* The suggestions open right under this box, over what follows (23 Nov). */}
          <div className="relative">
            <Field id="pin-centre" label="Centre">
              {(aria) => (
                <div className="relative">
                  <Input
                    {...aria}
                    value={search}
                    placeholder="Start typing a suburb or postcode"
                    autoComplete="off"
                    role="combobox"
                    aria-expanded={suggesting && suggestions.length > 0}
                    aria-controls="pin-centre-suggestions"
                    aria-autocomplete="list"
                    className={search === '' ? undefined : 'pr-9'}
                    onChange={(event) => {
                      setSearch(event.target.value);
                      setSuggesting(true);
                      setActive(0);
                      // Typing a new suburb drops the one that was picked.
                      if (centreFrom === 'suburb' || centreFrom === 'saved') {
                        setCentre(null);
                        setCentreFrom(null);
                        forget();
                      }
                    }}
                    onFocus={() => {
                      if (centreFrom !== 'suburb' && centreFrom !== 'saved') setSuggesting(true);
                    }}
                    onBlur={() => {
                      setSuggesting(false);
                    }}
                    onKeyDown={(event) => {
                      if (!suggesting || suggestions.length === 0) return;
                      if (event.key === 'ArrowDown') {
                        event.preventDefault();
                        setActive((current) => Math.min(current + 1, suggestions.length - 1));
                      } else if (event.key === 'ArrowUp') {
                        event.preventDefault();
                        setActive((current) => Math.max(current - 1, 0));
                      } else if (event.key === 'Enter') {
                        event.preventDefault();
                        const chosen = suggestions[active];
                        if (chosen) pickSuburb(chosen);
                      } else if (event.key === 'Escape') {
                        // Closes the list, not the whole popup.
                        event.preventDefault();
                        event.stopPropagation();
                        setSuggesting(false);
                      }
                    }}
                  />
                  {search !== '' && (
                    <button
                      type="button"
                      aria-label="Clear the centre"
                      className="focus-ring absolute top-1/2 right-2 grid size-6 -translate-y-1/2 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                      onMouseDown={(event) => {
                        event.preventDefault();
                      }}
                      onClick={clearCentre}
                    >
                      <XIcon aria-hidden className="size-4" />
                    </button>
                  )}
                </div>
              )}
            </Field>
            {suggesting && suggestions.length > 0 && (
              <div
                id="pin-centre-suggestions"
                role="listbox"
                aria-label="Suburbs to centre on"
                className="absolute top-full right-0 left-0 z-30 mt-1 max-h-56 overflow-y-auto rounded-md border border-border bg-popover text-popover-foreground shadow-lg"
              >
                {suggestions.map((locality, index) => (
                  <button
                    key={locality.id}
                    type="button"
                    role="option"
                    aria-selected={index === active}
                    className={`block w-full px-3 py-2 text-left text-sm hover:bg-muted focus-visible:outline-none ${index === active ? 'bg-muted' : ''}`}
                    // Keeps the box focused, so the blur does not close the list first.
                    onMouseDown={(event) => {
                      event.preventDefault();
                    }}
                    onMouseEnter={() => {
                      setActive(index);
                    }}
                    onClick={() => {
                      pickSuburb(locality);
                    }}
                  >
                    {locality.label}
                  </button>
                ))}
              </div>
            )}
          </div>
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
          {centre
            ? `Centred on ${centre.label}`
            : 'Type a suburb or postcode, type an address below, or click the map'}
        </p>

        {/*
          Matt, 16 Nov: "type an address". Google's suggestions, through our
          API; the picked address's point becomes the centre. Where Google is
          not set up, it is a plain box and the suburb list or the map still work.
        */}
        <Field id="pin-address" label="Or a street address">
          {(aria) => (
            <AddressAutocomplete
              {...aria}
              value={address}
              onChange={setAddress}
              placeholder="Start typing an address, e.g. 46 Allambie Circuit"
              onPick={(picked) => {
                if (picked.latitude === null || picked.longitude === null) {
                  setError(
                    'Google could not place that address on the map — choose a suburb, or click the map',
                  );
                  return;
                }
                chooseCentre({
                  latitude: picked.latitude,
                  longitude: picked.longitude,
                  label: `${picked.addressLine}, ${picked.suburb} ${picked.state} ${picked.postcode}`,
                });
                // The address is the centre now, so the suburb box empties.
                setCentreFrom('address');
                setSearch('');
                setSuggesting(false);
              }}
              onPickFailed={() => {
                setError('That address could not be looked up — try again, or choose a suburb');
              }}
            />
          )}
        </Field>

        <PinMap
          centre={centre}
          radiusKm={radiusKm}
          onPick={(latitude, longitude) => {
            chooseCentre({
              latitude,
              longitude,
              label: `the map pin (${latitude.toFixed(4)}, ${longitude.toFixed(4)})`,
            });
            setCentreFrom('map');
            setSearch('');
            setAddress('');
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
