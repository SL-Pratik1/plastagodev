import type { Place, PlaceWrite } from '@plastago/shared';
import { Alert, Button, Dialog, Field, Input, Select, Spinner, useToast } from '@plastago/ui';
import { MapPinIcon } from 'lucide-react';
import { useState } from 'react';
import { useSelectableZones } from '@/features/lookups/queries';
import { useCreateSuburb, useUpdateSuburb } from '@/features/suburbs/queries';
import { describeError } from '@/lib/error-message';
import { isServiceError } from '@/services/service-error';

/**
 * One dialog for both create and edit — the fields are identical.
 *
 * ── Why there are no coordinate boxes on it ───────────────────────────────
 * There were, and they were the only two fields on this screen nobody could
 * answer: an office administrator adding "we now collect from Gregory Hills"
 * does not know a latitude. The server looks the suburb up instead (I3) — see
 * `locate` in `place.service.ts`.
 *
 * The pin itself is as load-bearing as it ever was: it is where every job in
 * this suburb sits on the dispatch map, and what a geocoded street address is
 * distance-checked against. So this is a change of who supplies it, not of
 * whether it exists — which is why the fields are still HERE, one click away,
 * for the two cases a lookup cannot serve:
 *
 *  • Google has never heard of the place, or the key is not configured. The
 *    save is refused, and the refusal reveals them with the reason.
 *  • The looked-up pin is wrong. This screen is the only place that can fix a
 *    pin, so a lookup that silently overrode a correction would make the
 *    correction impossible — hence editing keeps the stored pin by default and
 *    re-looking-it-up is a deliberate act.
 */
export function SuburbDialog({
  place,
  open,
  onClose,
  defaultZoneId = '',
}: {
  place: Place | null;
  open: boolean;
  onClose: () => void;
  /** A new suburb added from a zone's page starts in that zone (20 Nov). */
  defaultZoneId?: string;
}) {
  const toast = useToast();
  const create = useCreateSuburb();
  const update = useUpdateSuburb();

  /* The suburb's own zone stays offered even if it has since been retired. */
  const zones = useSelectableZones(place?.zoneId ?? null);

  const [suburb, setSuburb] = useState(place?.suburb ?? '');
  const [postcode, setPostcode] = useState(place?.postcode ?? '');
  const [state, setState] = useState(place?.state ?? 'NSW');
  const [zoneId, setZoneId] = useState(place?.zoneId ?? defaultZoneId);
  const [error, setError] = useState<string | null>(null);

  /*
   * `null` means "the server finds it" — the state a NEW suburb starts in and
   * the only one most rows will ever be saved from. A pair of strings means
   * this exact pin, which is what an existing row starts in so that editing a
   * zone cannot quietly relocate a suburb somebody has already corrected.
   */
  const [pin, setPin] = useState<{ latitude: string; longitude: string } | null>(
    place ? { latitude: String(place.latitude), longitude: String(place.longitude) } : null,
  );
  const [editingPin, setEditingPin] = useState(false);

  const pending = create.isPending || update.isPending;

  const editPin = () => {
    setPin((current) => current ?? { latitude: '', longitude: '' });
    setEditingPin(true);
  };

  const lookUpPin = () => {
    setPin(null);
    setEditingPin(false);
    setError(null);
  };

  const submit = async () => {
    if (suburb.trim() === '') return setError('Name the suburb');
    if (!/^\d{4}$/.test(postcode.trim())) return setError('The postcode is four digits');
    if (zoneId === '') return setError('Choose the zone — it decides what a job there costs');

    /*
     * Only when a pin was actually supplied. Omitting it is now the normal
     * path, and an omitted pin is not an invalid one.
     *
     * ⚠️ Checked here as well as on the server, and the message says which way
     * to fix it. A positive latitude is one missing minus sign and a perfectly
     * valid coordinate — in Lebanon — so the only symptom would be the dispatch
     * map drawing the day's run across the Mediterranean.
     */
    let lat: number | undefined;
    let lng: number | undefined;
    if (pin !== null) {
      lat = Number(pin.latitude);
      lng = Number(pin.longitude);

      if (pin.latitude.trim() === '' || !Number.isFinite(lat) || lat > -9 || lat < -44) {
        setEditingPin(true);
        return setError('That latitude is not in Australia — it should be negative, like -33.7118');
      }
      if (pin.longitude.trim() === '' || !Number.isFinite(lng) || lng < 112 || lng > 154) {
        setEditingPin(true);
        return setError('That longitude is not in Australia — it should be around 150');
      }
    }

    setError(null);

    const draft: PlaceWrite = {
      suburb: suburb.trim(),
      postcode: postcode.trim(),
      state: state.trim().toUpperCase(),
      zoneId,
      // Absent, not null: the server reads "find it for me" from the omission.
      ...(lat !== undefined && lng !== undefined ? { latitude: lat, longitude: lng } : {}),
    };

    try {
      if (place) {
        await update.mutateAsync({ id: place.id, draft });
        toast.success(`${draft.suburb} updated`);
      } else {
        await create.mutateAsync(draft);
        toast.success(`${draft.suburb} added`, 'It is in the booking picker now.');
      }
      onClose();
    } catch (caught) {
      /*
       * The one refusal this form can answer itself: the lookup found nothing,
       * so it asks for the pin rather than making the person guess what to try
       * differently. The server names the field; the toast would only have said
       * "check the highlighted fields", and none were on screen.
       */
      const fieldError = isServiceError(caught) ? caught.fieldErrors.latitude : undefined;
      if (fieldError !== undefined) {
        setPin((current) => current ?? { latitude: '', longitude: '' });
        setEditingPin(true);
        setError(`We could not find ${draft.suburb} ${draft.postcode} on the map. ${fieldError}`);
        return undefined;
      }

      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }

    return undefined;
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={place ? `Edit ${place.suburb}` : 'Add a suburb'}
      description={
        place
          ? 'Its zone decides what a pickup here costs. Moving it changes the next booking only — jobs already booked keep their price.'
          : 'Its zone decides what a pickup here costs.'
      }
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={pending} onClick={() => void submit()}>
            {pending && <Spinner className="text-current" />}
            {place ? 'Save suburb' : 'Add suburb'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {error && <Alert variant="destructive" title={error} />}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_7rem_6rem]">
          <Field id="sub-name" label="Suburb" required>
            {(aria) => (
              <Input
                {...aria}
                value={suburb}
                placeholder="Kellyville"
                onChange={(event) => {
                  setSuburb(event.target.value);
                }}
              />
            )}
          </Field>

          <Field id="sub-postcode" label="Postcode" required>
            {(aria) => (
              <Input
                {...aria}
                value={postcode}
                inputMode="numeric"
                placeholder="2155"
                onChange={(event) => {
                  setPostcode(event.target.value);
                }}
              />
            )}
          </Field>

          <Field id="sub-state" label="State" required>
            {(aria) => (
              <Input
                {...aria}
                value={state}
                placeholder="NSW"
                onChange={(event) => {
                  setState(event.target.value);
                }}
              />
            )}
          </Field>
        </div>

        <Field id="sub-zone" label="Zone" required hint="Decides what a pickup here costs.">
          {(aria) => (
            <Select
              {...aria}
              value={zoneId}
              onChange={(event) => {
                setZoneId(event.target.value);
              }}
            >
              <option value="" disabled>
                Choose a zone…
              </option>
              {zones.map((zone) => (
                <option key={zone.value} value={zone.value}>
                  {zone.archived ? `${zone.label} (retired)` : zone.label}
                </option>
              ))}
            </Select>
          )}
        </Field>

        {/*
          Three states, one block — see the note on this component. Which one is
          showing IS the answer to "where is this suburb's pin coming from?",
          which is why none of them is a checkbox somebody has to interpret.
        */}
        {editingPin && pin !== null ? (
          <div className="space-y-3 rounded-md border border-border p-3">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field
                id="sub-lat"
                label="Latitude"
                required
                hint="Negative in Australia — e.g. -33.7118."
              >
                {(aria) => (
                  <Input
                    {...aria}
                    value={pin.latitude}
                    inputMode="decimal"
                    className="font-mono"
                    placeholder="-33.7118"
                    onChange={(event) => {
                      setPin({ ...pin, latitude: event.target.value });
                    }}
                  />
                )}
              </Field>

              <Field id="sub-lng" label="Longitude" required hint="Around 150 on the east coast.">
                {(aria) => (
                  <Input
                    {...aria}
                    value={pin.longitude}
                    inputMode="decimal"
                    className="font-mono"
                    placeholder="150.9542"
                    onChange={(event) => {
                      setPin({ ...pin, longitude: event.target.value });
                    }}
                  />
                )}
              </Field>
            </div>

            <p className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
              <MapPinIcon aria-hidden className="size-3.5" />
              Right-click the suburb in Google Maps and copy the two numbers it shows.
              <Button variant="link" size="sm" className="h-auto px-0" onClick={lookUpPin}>
                Or find it automatically
              </Button>
            </p>
          </div>
        ) : pin !== null ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
            <span className="inline-flex items-center gap-2 text-sm">
              <MapPinIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="font-mono text-xs tabular-nums">
                {pin.latitude}, {pin.longitude}
              </span>
            </span>
            <span className="inline-flex items-center gap-1">
              <Button variant="ghost" size="sm" onClick={editPin}>
                Change
              </Button>
              <Button variant="ghost" size="sm" onClick={lookUpPin}>
                Find it again
              </Button>
            </span>
          </div>
        ) : (
          <p className="flex flex-wrap items-center gap-1 rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
            <MapPinIcon aria-hidden className="size-3.5" />
            The map pin is found from the suburb, state and postcode when you save.
            <Button variant="link" size="sm" className="h-auto px-0" onClick={editPin}>
              Set it by hand instead
            </Button>
          </p>
        )}
      </div>
    </Dialog>
  );
}
