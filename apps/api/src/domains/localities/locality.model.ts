import { Schema, model } from 'mongoose';

export const LOCALITIES_COLLECTION = 'localities';

/**
 * One NSW suburb from the bundled list — reference data, not the business's
 * own (6 Nov: a zone made from a pin and a radius).
 *
 * ── Why this is not the `places` collection ──────────────────────────────────
 * `places` is the suburbs PlastaGo SERVICES: each carries the zone that prices
 * its jobs, and absence there means "we do not go there". This is every suburb
 * in NSW, whether serviced or not — the pool a zone's suburbs are picked from.
 * Adding one to a zone copies it into `places`; nothing points back here.
 *
 * Loaded from `nsw-localities.data.ts` at boot (`seedLocalities`). Never
 * edited through the API.
 */
const localitySchema = new Schema(
  {
    suburb: { type: String, required: true, trim: true },
    postcode: { type: String, required: true, trim: true },
    state: { type: String, required: true, trim: true, default: 'NSW' },
    /** GeoJSON — `[longitude, latitude]`, the order MongoDB's 2dsphere index wants. */
    location: {
      type: { type: String, enum: ['Point'], required: true, default: 'Point' },
      coordinates: { type: [Number], required: true },
    },
  },
  { collection: LOCALITIES_COLLECTION, timestamps: false, versionKey: false },
);

/** "Within 25 km of this pin" is a `$geoNear` — which needs this index. */
localitySchema.index({ location: '2dsphere' }, { name: 'location_2dsphere' });
/** One row per suburb + postcode, as in `places`. Also what the loader upserts on. */
localitySchema.index({ suburb: 1, postcode: 1 }, { unique: true, name: 'suburb_postcode_unique' });
/** The centre picker's type-ahead: by suburb or by postcode. */
localitySchema.index({ postcode: 1 }, { name: 'postcode' });

export const LocalityModel = model('Locality', localitySchema);
