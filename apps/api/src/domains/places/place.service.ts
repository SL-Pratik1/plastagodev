import {
  MAX_PIN_SUBURBS,
  PlaceWriteSchema,
  type AddressDetails,
  type AddressSuggestions,
  type Locality,
  type LocatedPlaceWrite,
  type PinSuburb,
  type Place,
  type PlacePage,
  type PlacePageQuery,
  type PlaceWrite,
  type Role,
  type ZonePinApply,
  type ZonePinPreview,
  type ZonePinPreviewRequest,
  type ZonePinResult,
} from '@plastago/shared';
import { getMapsProvider, type AddressParts } from '../../integrations/maps.js';
import { AppError } from '../../lib/app-error.js';
import { logger } from '../../lib/logger.js';
import { pinnedZones, zoneFor, type PinnedZone } from '../jobs/out-of-area.js';
import { settingsRepository } from '../settings/settings.repository.js';
import { localityRepository } from '../localities/locality.repository.js';
import { placeRepository } from './place.repository.js';

const log = logger.child({ module: 'places' });

/** Who is asking. Declared per domain, as every other service here does. */
export interface Caller {
  roles: readonly Role[];
  accountId: string | null;
}

/**
 * Serviceable suburbs (M2.1, Matt 7:25).
 *
 * ── Why resolution lives on the server ────────────────────────────────────
 * The booking form sends a `placeId` and nothing else about the address's
 * geography. It could send the zone and the coordinate directly — and then a
 * caller could nominate its own, and the zone decides the price (M6.3). A job
 * priced at Sydney rates because somebody edited a hidden field is not a bug
 * anyone notices until the month-end reconciliation.
 */
export const placeService = {
  async search(query: string): Promise<Place[]> {
    return placeRepository.search(query);
  },

  /**
   * Street addresses matching what has been typed (Matt, 2 Nov).
   *
   * `available: false` only when no provider is configured, so the browser
   * stops asking. A failed call to a configured one is just "no suggestions":
   * the box keeps working as plain text either way.
   */
  async suggestAddresses(input: string, sessionToken: string): Promise<AddressSuggestions> {
    const maps = getMapsProvider();
    if (maps.name === 'off') return { available: false, suggestions: [] };

    const suggestions = await maps.suggestAddresses({ input, sessionToken });
    return { available: true, suggestions: suggestions ?? [] };
  },

  /**
   * A picked suggestion, with the serviced suburb it falls in.
   *
   * ⚠️ The suburb is matched against the register, exactly like the picker —
   * never trusted from Google — because the place carries the zone and the
   * zone the price. Null when the address cannot be looked up.
   *
   * ── An unlisted NSW suburb is ADDED, not refused (Matt, 7 Dec) ────────────
   * "I have been unable to book an out-of-area job." An address in Scone came
   * back with no place, and with no place there is no booking. So an unlisted
   * suburb in NSW is now put in the register on the spot, under the zone
   * nearest its pin and flagged `addedFromBooking` — see `addFromBooking`
   * below. It is then an ordinary row: the estimate, the booking, the out-of-
   * area charge per km and any futile rebook all read it like any other, so
   * the estimate and the saved job agree by construction rather than by two
   * code paths being kept in step.
   *
   * Still refused (place null, the form's "not a suburb we service"):
   *  • a RETIRED suburb — retiring one is the office saying "we do not go
   *    there", and a booking must not quietly undo it (see `require`);
   *  • outside NSW — the business does not work interstate;
   *  • no zone has a pin to measure from, or the suburb cannot be placed on
   *    the map at all.
   *
   * ⚠️ Only when a BOOKING form asks (`forBooking`). The zone-pin dialog looks
   * addresses up too, to drop a pin, and must never add a suburb as a side
   * effect of doing so — without the flag an unlisted suburb is null as before.
   *
   * ── `outOfArea` ───────────────────────────────────────────────────────────
   * Whether the ADDRESS lies outside every zone's circle, listed suburb or
   * not — a straight-line check, no Google call. A site supervisor sees no
   * prices, so this is what lets their form say "outside our usual area"
   * where the office's estimate shows the per-km line.
   */
  async lookUpAddress(
    id: string,
    sessionToken: string,
    options: { forBooking?: boolean } = {},
  ): Promise<AddressDetails | null> {
    const parts = await getMapsProvider().lookUpAddress({ id, sessionToken });
    if (!parts) return null;

    const zones = await pinnedZonesOrNone();

    const match = await placeRepository.findBySuburb(parts.suburb, parts.postcode);
    const place = match
      ? (await placeRepository.isArchived(match.id))
        ? null
        : match
      : options.forBooking === true
        ? await addFromBooking(parts, zones)
        : null;

    // The address's own point where Google gave one; else the suburb's pin.
    const point =
      parts.latitude !== null && parts.longitude !== null
        ? { latitude: parts.latitude, longitude: parts.longitude }
        : place
          ? { latitude: place.latitude, longitude: place.longitude }
          : null;
    const chosen = point ? zoneFor(point, zones) : null;

    return { ...parts, place, outOfArea: chosen !== null && !chosen.inside };
  },

  /**
   * The place a job was booked into, from the suburb and postcode it kept.
   *
   * For rebuilding a booking out of an existing job — a job stores the suburb
   * and the frozen zone, never the `placeId` it was picked from. Null when the
   * suburb is no longer served; the caller decides what that means.
   */
  async findForJob(suburb: string, postcode: string): Promise<Place | null> {
    return placeRepository.findBySuburb(suburb, postcode);
  },

  /**
   * The place behind a chosen id, for anything that must not proceed without it.
   *
   * Throws rather than returning null so no caller can accidentally continue
   * with a job that has no zone. "We do not go there" is a real answer, and it
   * is a 422 against the field the user actually chose.
   */
  async require(placeId: string): Promise<Place> {
    const place = await placeRepository.findById(placeId);

    if (!place) {
      /*
       * ⚠️ The message used to name the three zones. It cannot: an
       * administrator adds zones now, so prose listing them would be wrong the
       * first time somebody used the feature — and wrong in a string, where no
       * typecheck would ever find it.
       */
      throw AppError.validation('That suburb is not one we service', [
        { path: 'placeId', message: 'Choose a suburb from the list' },
      ]);
    }

    /*
     * ⚠️ A retired suburb is REFUSED here, and only here.
     *
     * This is the booking gate. `search` already keeps archived suburbs out of
     * the picker, but a stale tab or a replayed request can still carry one —
     * and booking into a suburb the business has left produces a job no future
     * schedule will price. `findBySuburb`, by contrast, deliberately still
     * finds it, because rebooking work that already happened must keep working.
     */
    if (await placeRepository.isArchived(placeId)) {
      throw AppError.validation('That suburb is not one we service', [
        { path: 'placeId', message: 'We no longer collect from there — choose another suburb' },
      ]);
    }

    return place;
  },

  /* ── Administration (M6.3) ─────────────────────────────────────────────── */

  /** Every suburb, archived included, in one list. */
  async list(caller: Caller): Promise<Place[]> {
    assertPlaceWriter(caller);
    return placeRepository.list();
  },

  /** One zone's suburbs, a page at a time — the Zones & suburbs screen (20 Nov). */
  async page(query: PlacePageQuery, caller: Caller): Promise<PlacePage> {
    assertPlaceWriter(caller);
    return placeRepository.page(query);
  },

  async create(input: PlaceWrite, caller: Caller): Promise<Place> {
    assertPlaceWriter(caller);
    await assertZoneExists(input.zoneId);

    const existing = await placeRepository.findBySuburb(input.suburb, input.postcode);
    if (existing) {
      // 409, not 422: the request is well formed, it just names a row that is
      // already there. Same reading as a duplicate rate card.
      throw AppError.conflict(`${input.suburb} ${input.postcode} is already in the picker`);
    }

    const place = await placeRepository.create(await locate(input));
    log.info({ placeId: place.id, zoneId: input.zoneId }, 'suburb added');
    return place;
  },

  /**
   * Edit a suburb, including which zone it is in.
   *
   * ⚠️ RE-ZONING IS THE POINT. A newly added zone is unreachable until a suburb
   * points at it, so this is the other half of "add a zone" — and it is the way
   * out of the refusal that blocks retiring a zone with suburbs still in it.
   *
   * ⚠️ It changes NOTHING about work already booked. A job froze its `zoneId`
   * and its whole `appliedRate` when it was priced, so moving Dapto from
   * Wollongong to a new South Coast zone reprices the next booking and never a
   * job on the board — let alone one already invoiced. That freeze is what makes
   * this safe to expose at all.
   *
   * ⚠️ Clears `addedFromBooking` (7 Dec): a suburb the system added from a
   * booking's address is checked the moment somebody in the office saves it,
   * so the "Added from a booking" tag comes off with that save.
   */
  async update(id: string, input: PlaceWrite, caller: Caller): Promise<Place> {
    assertPlaceWriter(caller);
    await requirePlace(id);
    await assertZoneExists(input.zoneId);

    const clash = await placeRepository.findBySuburb(input.suburb, input.postcode);
    if (clash && clash.id !== id) {
      throw AppError.conflict(`${input.suburb} ${input.postcode} is already in the picker`);
    }

    await placeRepository.update(id, await locate(input));
    log.info({ placeId: id, zoneId: input.zoneId }, 'suburb updated');
    return requirePlace(id);
  },

  /**
   * Take a suburb off the picker.
   *
   * ── Two outcomes behind one verb, and why ─────────────────────────────────
   * A suburb nobody has ever collected from is a typo — "Kellyvile" — and the
   * office means REMOVE IT. A suburb with jobs behind it is a place the business
   * has stopped going to, and deleting the row would leave those jobs naming a
   * suburb the system no longer knows: `findBySuburb` is how a futile pickup is
   * rebooked, and it would return null on work that genuinely happened.
   *
   * Returns the archived place, or null when it was really deleted, so the
   * screen can show what happened instead of assuming a removal.
   */
  async remove(id: string, caller: Caller): Promise<Place | null> {
    assertPlaceWriter(caller);
    const place = await requirePlace(id);

    const jobs = await placeRepository.countJobsIn(place.suburb, place.postcode);
    if (jobs === 0) {
      await placeRepository.remove(id);
      log.info({ placeId: id }, 'suburb removed — nothing had ever been collected from it');
      return null;
    }

    await placeRepository.setArchived(id, true);
    log.info({ placeId: id, jobs }, 'suburb retired — the jobs behind it keep their address');
    return requirePlace(id);
  },

  /** Put a retired suburb back on the picker. */
  async restore(id: string, caller: Caller): Promise<Place> {
    assertPlaceWriter(caller);
    await requirePlace(id);
    await placeRepository.setArchived(id, false);
    log.info({ placeId: id }, 'suburb restored');
    return requirePlace(id);
  },

  /* ── A zone from a pin and a radius (Matt, 6 Nov) ─────────────────────── */

  /** The centre picker: NSW suburbs by name or postcode, from the bundled list. */
  async searchLocalities(query: string, caller: Caller): Promise<Locality[]> {
    assertPlaceWriter(caller);
    return localityRepository.search(query);
  },

  /**
   * Every NSW suburb inside the circle, nearest first, and what adding it to
   * this zone would do. Nothing is written.
   */
  async previewFromPin(input: ZonePinPreviewRequest, caller: Caller): Promise<ZonePinPreview> {
    assertPlaceWriter(caller);
    await assertZoneExists(input.zoneId);
    const { rows } = await circleFor(input);
    return { zoneId: input.zoneId, suburbs: rows };
  },

  /**
   * Adds the ticked new suburbs to the zone and moves the ticked existing ones
   * into it; remembers the pin on the zone.
   *
   * ⚠️ The circle is worked out AGAIN here, from the same pin and radius — the
   * request's ids are only honoured if they are inside it. An id outside it
   * means the screen is out of date (the pin or radius changed after "Find"),
   * and acting on it would add a suburb nobody saw in the list.
   *
   * ⚠️ Nothing in another zone moves unless it is listed in `move`. Moving
   * prices the NEXT booking there only — every job froze its own zone.
   */
  async applyFromPin(input: ZonePinApply, caller: Caller): Promise<ZonePinResult> {
    assertPlaceWriter(caller);
    await assertZoneExists(input.zoneId);

    const { rows, localities } = await circleFor(input);
    const byLocality = new Map(rows.map((row) => [row.localityId, row]));
    const byPlace = new Map(
      rows.flatMap((row) => (row.placeId === null ? [] : [[row.placeId, row] as const])),
    );

    const outside = [
      ...input.add.filter((id) => !byLocality.has(id)),
      ...input.move.filter((id) => !byPlace.has(id)),
    ];
    if (outside.length > 0) {
      throw AppError.validation('Some of those suburbs are not inside this circle', [
        {
          path: 'add',
          message:
            'The pin or the distance changed after the list was made — find the suburbs again',
        },
      ]);
    }

    let skipped = 0;
    const drafts: LocatedPlaceWrite[] = [];
    for (const id of new Set(input.add)) {
      const row = byLocality.get(id);
      const locality = localities.get(id);
      // Already in the register (any zone) since the list was made: not "new" any more.
      if (!row || !locality || row.status !== 'new') {
        skipped += 1;
        continue;
      }
      drafts.push({
        suburb: locality.suburb,
        postcode: locality.postcode,
        state: locality.state,
        zoneId: input.zoneId,
        latitude: locality.latitude,
        longitude: locality.longitude,
      });
    }

    const moving: string[] = [];
    for (const id of new Set(input.move)) {
      const row = byPlace.get(id);
      if (!row || (row.status !== 'in-other-zone' && row.status !== 'retired')) {
        skipped += 1;
        continue;
      }
      moving.push(id);
    }

    const added = await placeRepository.insertMany(drafts);
    const moved = await placeRepository.moveToZone(moving, input.zoneId);
    skipped += drafts.length - added;
    await settingsRepository.setZonePin(input.zoneId, {
      latitude: input.latitude,
      longitude: input.longitude,
      radiusKm: input.radiusKm,
    });

    log.info(
      { zoneId: input.zoneId, radiusKm: input.radiusKm, added, moved, skipped },
      'suburbs added to a zone from a pin',
    );
    return { added, moved, skipped };
  },
};

/**
 * The NSW suburbs inside a circle, each with what it is to this zone today:
 * not serviced (new), already here, in another zone, or retired.
 */
async function circleFor(input: ZonePinPreviewRequest): Promise<{
  rows: PinSuburb[];
  localities: Map<string, Locality>;
}> {
  const inside = await localityRepository.within(
    input.latitude,
    input.longitude,
    input.radiusKm,
    MAX_PIN_SUBURBS,
  );
  const register = await placeRepository.findByKeys(inside);

  const rows = inside.map((locality): PinSuburb => {
    const place = register.get(`${locality.suburb.toLowerCase()}|${locality.postcode}`);
    const status: PinSuburb['status'] = !place
      ? 'new'
      : place.archived
        ? 'retired'
        : place.zoneId === input.zoneId
          ? 'in-this-zone'
          : 'in-other-zone';
    return {
      localityId: locality.id,
      suburb: locality.suburb,
      postcode: locality.postcode,
      label: locality.label,
      distanceKm: locality.distanceKm,
      status,
      placeId: place?.id ?? null,
      zoneLabel: place ? place.zoneLabel : null,
    };
  });

  return { rows, localities: new Map(inside.map((locality) => [locality.id, locality])) };
}

/* ── An unlisted suburb, added from a booking's address (Matt, 7 Dec) ───── */

/**
 * The states a suburb is added automatically in. NSW only (7 Dec): the
 * business does not work interstate, so an address in Wodonga, across the
 * river from Albury, is still "not a suburb we service".
 */
const AUTO_ADD_STATES = new Set(['NSW']);

/**
 * The pinned zones, or none when they cannot be read.
 *
 * ⚠️ A lookup feeds a booking form somebody is filling in. A hiccup reading
 * the zones may cost them the out-of-area note and the automatic suburb —
 * never the address they picked.
 */
async function pinnedZonesOrNone(): Promise<PinnedZone[]> {
  try {
    return await pinnedZones();
  } catch (error) {
    log.warn({ err: error }, 'zones could not be read for an address lookup');
    return [];
  }
}

/**
 * Put an unlisted suburb in the register from a booking's address (Matt, 7 Dec).
 *
 * ── The steps, and why each may say no ────────────────────────────────────
 * 1. Google must have named a suburb AND a postcode, in NSW. A row is
 *    identified by both (the unique index), and interstate is still refused.
 * 2. Some zone must have a pin. Without one there is no "nearest zone" to
 *    price it under and no edge to count the out-of-area km from.
 * 3. The pin is the SUBURB's centre (`geocodeSuburb`, as the office's own "Add
 *    suburb" uses), else the address's own point. It is what every later job
 *    in this suburb is plotted at when its street cannot be geocoded, so the
 *    centre is right and one street address is the fallback.
 * 4. The zone is the one `zoneFor` chooses — the rule the out-of-area charge
 *    measures from — so the zone that prices the job and the zone its km are
 *    counted from start out the same.
 * 5. Normalised through `PlaceWriteSchema`, the office form's own schema, so a
 *    row the system writes cannot differ from one the office would: trimmed,
 *    state in capitals, a four-digit postcode, a pin inside Australia. The
 *    label is built by the repository, as it is for every row.
 *
 * ⚠️ Never throws. Google, the database, a duplicate that cannot be read back
 * — each logs and answers null, which the form shows as today's "not a suburb
 * we service". An address lookup must never 500 because of this.
 */
async function addFromBooking(
  parts: AddressParts,
  zones: readonly PinnedZone[],
): Promise<Place | null> {
  const suburb = parts.suburb.trim();
  const postcode = parts.postcode.trim();
  const state = parts.state.trim().toUpperCase();
  if (suburb === '' || postcode === '' || !AUTO_ADD_STATES.has(state)) return null;
  if (zones.length === 0) return null;

  try {
    const centre = await getMapsProvider().geocodeSuburb({ suburb, postcode, state });
    const pin =
      centre ??
      (parts.latitude !== null && parts.longitude !== null
        ? { latitude: parts.latitude, longitude: parts.longitude }
        : null);
    if (!pin) {
      log.warn(
        { suburb, postcode },
        'unlisted suburb not added — it could not be placed on the map',
      );
      return null;
    }

    const chosen = zoneFor(pin, zones);
    if (!chosen) return null;

    const parsed = PlaceWriteSchema.safeParse({
      suburb,
      postcode,
      state,
      zoneId: chosen.zone.id,
      latitude: pin.latitude,
      longitude: pin.longitude,
    });
    if (!parsed.success) {
      log.warn(
        { suburb, postcode, issues: parsed.error.issues.map((issue) => issue.path.join('.')) },
        'unlisted suburb not added — Google’s answer is not a suburb the register can hold',
      );
      return null;
    }

    const place = await placeRepository.insertFromBooking({
      ...parsed.data,
      latitude: pin.latitude,
      longitude: pin.longitude,
    });
    // Only after a race that found a row somebody had retired meanwhile.
    if (place.archived) return null;

    log.info(
      {
        placeId: place.id,
        suburb: place.suburb,
        postcode: place.postcode,
        zoneId: place.zoneId,
        zone: place.zoneLabel,
        insideZone: chosen.inside,
        pinFrom: centre ? 'suburb' : 'address',
      },
      'unlisted suburb added automatically from a booking address',
    );
    return place;
  } catch (error) {
    log.warn(
      { err: error, suburb, postcode },
      'unlisted suburb could not be added — the form will say it is not serviced',
    );
    return null;
  }
}

/**
 * Writing this table is a statement about where the business goes.
 *
 * ⚠️ Looser than zone administration, on purpose. Adding a suburb is an
 * operational fact — "we now collect from Gregory Hills" — that writes no money
 * row. Adding a ZONE writes a rate row on every card for every schedule they
 * have ever had, which is why that one is super-admin alone. Two blast radii,
 * two gates.
 */
const PLACE_WRITERS = new Set<Role>(['super-admin', 'operations']);

function assertPlaceWriter(caller: Caller): void {
  if (!caller.roles.some((role) => PLACE_WRITERS.has(role))) {
    throw AppError.forbidden('Your role does not allow that');
  }
}

async function requirePlace(id: string): Promise<Place> {
  const place = await placeRepository.findById(id);
  if (!place) throw AppError.notFound(`No suburb is configured for "${id}"`);
  return place;
}

/**
 * Fill in the pin, so an administrator never types a coordinate (I3).
 *
 * ── Why the form stopped asking ───────────────────────────────────────────
 * It asked for a latitude and a longitude, and nobody adding "we now collect
 * from Gregory Hills" knows either. The pin is not optional — it is what puts
 * every job in that suburb on the dispatch map, and what a geocoded street
 * address is distance-checked against (see `resolveLocation` in the jobs
 * service) — so the answer is to LOOK IT UP, not to drop it.
 *
 * ── Why a typed pin still wins ────────────────────────────────────────────
 * A supplied coordinate is used as given and Google is not called. That is the
 * correction path: this screen is the only place a wrong pin can be fixed, and
 * a lookup that silently overrode the fix would make the fix impossible.
 *
 * ── Why the failure is a 422 and not a fallback ───────────────────────────
 * Every other maps call here falls back to something correct — the suburb
 * centroid, the allocator's own ordering. There is nothing to fall back TO for
 * a suburb that has no pin at all, and inventing one (the postcode's centre,
 * the zone's other suburbs) would put jobs somewhere plausible and wrong. So it
 * refuses, names the reason, and the screen reveals the two fields.
 */
async function locate(input: PlaceWrite): Promise<LocatedPlaceWrite> {
  if (input.latitude !== undefined && input.longitude !== undefined) {
    return { ...input, latitude: input.latitude, longitude: input.longitude };
  }

  const pin = await getMapsProvider().geocodeSuburb({
    suburb: input.suburb,
    postcode: input.postcode,
    state: input.state,
  });

  if (!pin) {
    log.warn(
      { suburb: input.suburb, postcode: input.postcode, provider: getMapsProvider().name },
      'could not locate the suburb — asking for the pin instead',
    );
    throw AppError.validation(`We could not find ${input.suburb} ${input.postcode} on the map`, [
      {
        path: 'latitude',
        message: 'Enter the pin by hand — right-click the suburb in Google Maps to read it off',
      },
    ]);
  }

  log.info({ suburb: input.suburb, matched: pin.formattedAddress }, 'suburb located');
  return { ...input, latitude: pin.latitude, longitude: pin.longitude };
}

/**
 * The zone exists.
 *
 * ⚠️ This is one of the guards that REPLACED `enum: ZONES` on the model. Mongo
 * used to refuse an unknown zone; it no longer can, so a typo would save
 * cleanly and the suburb would price nothing — visible only as a 503 on a
 * booking form, weeks later.
 */
async function assertZoneExists(zoneId: string): Promise<void> {
  const zone = await settingsRepository.findZone(zoneId);
  if (!zone) {
    throw AppError.validation('That is not a zone', [
      { path: 'zoneId', message: 'Choose one of the zones from the list' },
    ]);
  }
  if (zone.archived) {
    throw AppError.validation('That zone has been retired', [
      { path: 'zoneId', message: `${zone.label} is no longer offered — choose another zone` },
    ]);
  }
}
