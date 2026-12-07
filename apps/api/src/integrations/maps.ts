import { env } from '../config/env.js';
import { distanceKm } from '../lib/geo.js';
import { logger } from '../lib/logger.js';
import { createGoogleMapsProvider } from './google-maps.js';

const log = logger.child({ module: 'maps' });

/** An address as PlastaGo holds it — the typed line plus the PICKED suburb. */
export interface GeocodeRequest {
  addressLine: string;
  suburb: string;
  postcode: string;
  state: string;
}

/**
 * A pin Google was willing to stand behind.
 *
 * `precision` is carried out of the provider rather than resolved inside it
 * because "is this good enough?" is a PlastaGo question: a street-interpolated
 * pin is excellent for a driver and useless for nothing, while a locality
 * centroid is precisely the suburb pin the job already had.
 */
export interface GeocodedPoint {
  latitude: number;
  longitude: number;
  /** What Google matched. See `isPrecise` — only the first two are usable. */
  precision: 'rooftop' | 'interpolated' | 'block' | 'approximate';
  /** Google's own rendering of what it thinks the address is. Logged, not stored. */
  formattedAddress: string;
}

/**
 * A suburb as an administrator names it (M6.3).
 *
 * No `addressLine`, because there is not one. This asks "where is Kellyville?",
 * not "where is 18 Ashworth Bvd, Kellyville?" — a different question with a
 * different right answer.
 */
export interface SuburbGeocodeRequest {
  suburb: string;
  postcode: string;
  state: string;
}

/** The centre of a suburb, for the row the whole pricing chain hangs off. */
export interface SuburbPin {
  latitude: number;
  longitude: number;
  /** Google's own rendering of the suburb it matched. Logged, not stored. */
  formattedAddress: string;
}

/** A stop as the optimiser sees it: an id and a point, nothing else. */
export interface RouteStop {
  id: string;
  latitude: number;
  longitude: number;
}

/**
 * Part of a street address, typed into a booking form (Matt, 2 Nov).
 *
 * `sessionToken` groups one person's keystrokes and the address they finally
 * pick into a single Google session — the typing is then not billed per
 * keystroke, only the one lookup at the end.
 */
export interface AddressSuggestionRequest {
  input: string;
  sessionToken: string;
}

/** One suggestion. `id` is Google's, used only to look it up a moment later. */
export interface AddressSuggestionResult {
  id: string;
  mainText: string;
  secondaryText: string;
}

export interface AddressLookupRequest {
  id: string;
  sessionToken: string;
}

/** A picked address, in the pieces a booking holds. */
export interface AddressParts {
  addressLine: string;
  suburb: string;
  postcode: string;
  state: string;
  /**
   * Where the address is (Matt, 16 Nov) — so a zone pin can be dropped by
   * typing an address. Null when Google gave no point; the booking forms never
   * read it, a job is still geocoded after it is booked.
   */
  latitude: number | null;
  longitude: number | null;
}

/**
 * Google, behind an interface (I3).
 *
 * ── Why every method can answer "no" ──────────────────────────────────────
 * Both callers are in the middle of something a person is waiting on — an
 * office user booking a job on the phone, an allocator building tomorrow. A
 * geocode that throws would fail the booking; a route that throws would fail
 * the run. Neither feature is worth that: the suburb pin and the allocator's
 * own ordering are the behaviour this platform shipped with and both remain
 * correct. So a failure returns `null` and the caller carries on.
 *
 * ⚠️ `null` means "no answer", never "the answer is the fallback". The caller
 * has to decide what to do with it, and both of them record which they used.
 */
export interface MapsProvider {
  /** For logs and `/readyz`, so it is obvious which provider is live. */
  readonly name: string;
  /** Null when Google declined, failed, or answered no better than the suburb. */
  geocode: (request: GeocodeRequest) => Promise<GeocodedPoint | null>;
  /**
   * The centre of a suburb, so an administrator never types a coordinate.
   *
   * ⚠️ A SECOND method, not a flag on `geocode`, and the difference is the
   * whole reason it exists. `geocode` discards an `approximate` result because
   * a locality centroid is no better than the suburb pin the job already holds
   * — see `isPrecise`. Here that centroid IS the answer being asked for. One
   * method serving both would have to mean opposite things about the same
   * result, and `isPrecise` would stop being safe to read at a glance.
   *
   * Null when Google has no answer, or when no provider is configured. The
   * caller decides what that means; for the suburb register it means falling
   * back to asking for the pin, never to a guess.
   */
  geocodeSuburb: (request: SuburbGeocodeRequest) => Promise<SuburbPin | null>;
  /**
   * The same stop ids, in driving order. Null when no route was computed.
   *
   * ⚠️ The returned array is a PERMUTATION of what went in — the caller
   * asserts this rather than trusting it, because a dropped stop would silently
   * disappear off a driver's sheet.
   */
  optimiseStopOrder: (stops: readonly RouteStop[]) => Promise<string[] | null>;
  /**
   * Street addresses matching what has been typed (Matt, 2 Nov).
   *
   * `[]` is an answer — nothing matched. `null` is no answer — no provider, or
   * Google failed — and the box simply stays a plain text box.
   */
  suggestAddresses: (
    request: AddressSuggestionRequest,
  ) => Promise<AddressSuggestionResult[] | null>;
  /** The picked suggestion, in pieces. Null when it cannot be looked up. */
  lookUpAddress: (request: AddressLookupRequest) => Promise<AddressParts | null>;
  /**
   * The driving distance between two points, in km (Matt, 16 Nov — the
   * out-of-area charge is "the on-road distance from the edge of the nearest
   * zone"). Null when there is no answer; the caller never guesses.
   */
  roadDistanceKm: (from: LatLngPoint, to: LatLngPoint) => Promise<number | null>;
}

export interface LatLngPoint {
  latitude: number;
  longitude: number;
}

/**
 * Whether a pin is worth storing over the suburb centroid.
 *
 * `block` and `approximate` are Google saying "somewhere around here" — a
 * street's midpoint or the locality's, which is the same class of answer the
 * job already holds. Storing one would swap a pin we can explain for a pin we
 * cannot, and would mark the job as precisely located when it is not.
 */
export function isPrecise(point: GeocodedPoint): boolean {
  return point.precision === 'rooftop' || point.precision === 'interpolated';
}

/**
 * Answers "no" to everything, and says so once at boot rather than per call.
 *
 * This is the default and the behaviour PlastaGo has always had: jobs take the
 * pin of their chosen suburb and `optimiseRun` groups by suburb. The point of
 * the stub is that neither feature has to be conditional at the call site.
 */
function createOffProvider(): MapsProvider {
  return {
    name: 'off',
    geocode() {
      log.debug('geocode skipped (MAPS_PROVIDER=off)');
      return Promise.resolve(null);
    },
    geocodeSuburb() {
      log.debug('suburb geocode skipped (MAPS_PROVIDER=off)');
      return Promise.resolve(null);
    },
    optimiseStopOrder() {
      log.debug('route optimisation skipped (MAPS_PROVIDER=off)');
      return Promise.resolve(null);
    },
    suggestAddresses() {
      return Promise.resolve(null);
    },
    lookUpAddress() {
      return Promise.resolve(null);
    },
    roadDistanceKm() {
      log.debug('road distance skipped (MAPS_PROVIDER=off)');
      return Promise.resolve(null);
    },
  };
}

/**
 * Made-up street addresses, for developing and testing the booking forms
 * without a billed key (`MAPS_PROVIDER=stub`; refused in production).
 *
 * Everything else answers exactly as `off` does. The list covers a unit, a
 * street with no number, and a suburb PlastaGo does not service, because
 * those are the cases the forms have to handle.
 */
const STUB_ADDRESSES: readonly (AddressParts & { id: string })[] = [
  {
    id: 'stub-oran-park',
    addressLine: '12 Peter Brock Drive',
    suburb: 'Oran Park',
    postcode: '2570',
    state: 'NSW',
    latitude: -34.0047,
    longitude: 150.7386,
  },
  {
    id: 'stub-catherine-field',
    addressLine: '7 Gledswood Road',
    suburb: 'Catherine Field',
    postcode: '2557',
    state: 'NSW',
    latitude: -33.993,
    longitude: 150.774,
  },
  {
    id: 'stub-austral',
    addressLine: '3/41 Edmondson Avenue',
    suburb: 'Austral',
    postcode: '2179',
    state: 'NSW',
    latitude: -33.93,
    longitude: 150.809,
  },
  {
    id: 'stub-figtree',
    addressLine: '18 Princes Highway',
    suburb: 'Figtree',
    postcode: '2525',
    state: 'NSW',
    latitude: -34.437,
    longitude: 150.858,
  },
  {
    id: 'stub-fletcher',
    addressLine: '9 Minmi Road',
    suburb: 'Fletcher',
    postcode: '2287',
    state: 'NSW',
    latitude: -32.874,
    longitude: 151.639,
  },
  {
    id: 'stub-thornton',
    addressLine: 'Raymond Terrace Road',
    suburb: 'Thornton',
    postcode: '2322',
    state: 'NSW',
    latitude: -32.783,
    longitude: 151.64,
  },
  {
    id: 'stub-edgeworth',
    addressLine: '22 Main Road',
    suburb: 'Edgeworth',
    postcode: '2285',
    state: 'NSW',
    latitude: -32.924,
    longitude: 151.617,
  },
  /*
   * 7 Dec — an unlisted NSW suburb far beyond every zone (added automatically
   * and booked as out of area), and an interstate one (still refused).
   */
  {
    id: 'stub-scone',
    addressLine: '15 Kelly Street',
    suburb: 'Scone',
    postcode: '2337',
    state: 'NSW',
    latitude: -32.05,
    longitude: 150.87,
  },
  {
    id: 'stub-wodonga',
    addressLine: '8 High Street',
    suburb: 'Wodonga',
    postcode: '3690',
    state: 'VIC',
    latitude: -36.1214,
    longitude: 146.8881,
  },
];

function createStubProvider(): MapsProvider {
  const off = createOffProvider();
  return {
    ...off,
    name: 'stub',
    suggestAddresses({ input }) {
      const needle = input.trim().toLowerCase();
      return Promise.resolve(
        STUB_ADDRESSES.filter((address) =>
          `${address.addressLine} ${address.suburb}`.toLowerCase().includes(needle),
        ).map((address) => ({
          id: address.id,
          mainText: address.addressLine,
          secondaryText: `${address.suburb} ${address.state}, Australia`,
        })),
      );
    },
    lookUpAddress({ id }) {
      const found = STUB_ADDRESSES.find((address) => address.id === id);
      if (!found) return Promise.resolve(null);
      const { id: _id, ...parts } = found;
      return Promise.resolve(parts);
    },
    /*
     * A stand-in for Google, for a laptop and for QA: the straight line × 1.3,
     * roughly how much further NSW roads run. Never used in production.
     */
    roadDistanceKm(from, to) {
      return Promise.resolve(Math.round(distanceKm(from, to) * 1.3 * 10) / 10);
    },
  };
}

/** Built once at boot, like the mailer — see `messaging.ts`. */
let provider: MapsProvider | undefined;

export function getMapsProvider(): MapsProvider {
  provider ??=
    env.MAPS_PROVIDER === 'google'
      ? createGoogleMapsProvider()
      : env.MAPS_PROVIDER === 'stub'
        ? createStubProvider()
        : createOffProvider();
  return provider;
}

/** Test seam: swap in a recording double without touching the environment. */
export function setMapsProviderForTests(override: MapsProvider): void {
  provider = override;
}

export function resetMapsProvider(): void {
  provider = undefined;
}
