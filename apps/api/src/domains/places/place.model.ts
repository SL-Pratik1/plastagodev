import { Schema, model } from 'mongoose';

export const PLACES_COLLECTION = 'places';

/**
 * A serviceable suburb (M2.1, Matt 7:25).
 *
 * ── Why this is a table and not a geocoder call ───────────────────────────
 * The suburb carries two things nothing else can supply: the ZONE that prices
 * the job (M6.3), and the pin that plots it on the dispatch board. Neither can
 * be guessed from typed text, which is why the booking form PICKS a suburb
 * rather than typing one — a job priced at Sydney rates because somebody typed
 * "Sydney" into a Wollongong address is not a bug anyone notices until the
 * month-end reconciliation.
 *
 * ⚠️ Absence was a real answer until 7 Dec, and is still one outside NSW. A
 * suburb that is not in here used to mean "we do not go there", full stop —
 * and Matt could not book a job in Scone. Since 7 Dec an UNLISTED NSW suburb
 * picked from a street address is ADDED here automatically, under the zone
 * nearest its geocoded pin, flagged `addedFromBooking` (see
 * `placeService.lookUpAddress`). It books at that zone's price plus the out-of-
 * area charge per km, and the Suburbs screen tags it until somebody in the
 * office checks it. So the fallback to a nearby zone now exists — but only as
 * a row written here, visible and correctable, never as a guess made at
 * pricing time. Everything downstream still reads only this table.
 *
 * What is still refused: a suburb outside NSW, a suburb with no pinned zone to
 * fall under, and an ARCHIVED suburb — retiring one is the office saying "we
 * do not go there", and a booking must not quietly undo it.
 *
 * The `_id` is an ordinary ObjectId. It was a slug of the suburb alone, which
 * cannot be unique: suburb names repeat across postcodes, so "Richmond" could
 * only ever be one of them. The row is IDENTIFIED by `{suburb, postcode}` — see
 * the unique index below — and keyed by an opaque id, which is also what lets it
 * become a Google place id later without touching a consumer.
 */
const placeSchema = new Schema(
  {
    suburb: { type: String, required: true, trim: true },
    postcode: { type: String, required: true, trim: true },
    state: { type: String, required: true, trim: true, default: 'NSW' },
    /**
     * Decides the rate — REFERENCE → `zones._id`. See the warning above.
     *
     * ⚠️ No `enum`: zones are records an administrator creates, so `placeService`
     * checks the id exists because Mongo will not. Changing it re-zones the
     * suburb for the NEXT booking only; jobs froze their own zone.
     */
    zoneId: { type: Schema.Types.ObjectId, required: true, ref: 'Zone' },
    latitude: { type: Number, required: true, min: -90, max: 90 },
    longitude: { type: Number, required: true, min: -180, max: 180 },
    /** What the picker shows — "Kellyville NSW 2155". */
    label: { type: String, required: true, trim: true },

    /**
     * Taken off the picker, but not deleted.
     *
     * ⚠️ Three reads want three different answers here, and getting one wrong is
     * silent — each is commented at its own call site in `place.repository`:
     * the type-ahead EXCLUDES archived (it is about new work), the booking gate
     * REFUSES archived, and `findBySuburb` INCLUDES it, because rebooking a
     * futile pickup in a suburb the business has since left must still resolve.
     */
    archived: { type: Boolean, required: true, default: false },

    /**
     * Added by the SYSTEM from a booking's address (Matt, 7 Dec), not by the
     * office — see the note on absence above.
     *
     * ⚠️ Not `required`: every row written before 7 Dec lacks it, and the
     * repository reads a missing value as `false` (the office added those). An
     * office save of the suburb clears it — that save is the check the tag on
     * the Suburbs screen asks for.
     */
    addedFromBooking: { type: Boolean, default: false },
  },
  { collection: PLACES_COLLECTION, timestamps: true, versionKey: false },
);

/**
 * The type-ahead matches on suburb OR postcode, because the office has both to
 * hand — a supervisor says "Kellyville", a PO says "2155".
 */
placeSchema.index({ suburb: 1 }, { name: 'suburb' });
placeSchema.index({ postcode: 1 }, { name: 'postcode' });
placeSchema.index({ zoneId: 1 }, { name: 'zone' });

/**
 * A suburb is one row per postcode.
 *
 * ⚠️ This is what the old slug `_id` was standing in for, badly: `richmond`
 * could be NSW 2753 or VIC 3121, and the second one to be added silently lost.
 * Collation-free because both fields are stored trimmed and the postcode is
 * digits — but the suburb IS case-sensitive here, so the service normalises
 * before it writes rather than relying on the index to catch "kellyville".
 */
placeSchema.index({ suburb: 1, postcode: 1 }, { unique: true, name: 'suburb_postcode_unique' });

export const PlaceModel = model('Place', placeSchema);
