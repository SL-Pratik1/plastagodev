import type { Locality } from '@plastago/shared';
import { Types } from 'mongoose';
import { LocalityModel } from './locality.model.js';

/**
 * The bundled NSW suburbs (6 Nov). Read-only to the API — the boot loader is
 * the only writer (`locality.migration.ts`).
 */

interface RawLocality {
  _id: Types.ObjectId;
  suburb: string;
  postcode: string;
  state: string;
  location: { coordinates: [number, number] };
}

function toLocality(raw: RawLocality): Locality {
  const [longitude, latitude] = raw.location.coordinates;
  return {
    id: raw._id.toHexString(),
    suburb: raw.suburb,
    postcode: raw.postcode,
    state: raw.state,
    latitude,
    longitude,
    label: `${raw.suburb} ${raw.state} ${raw.postcode}`,
  };
}

const SEARCH_LIMIT = 12;

/** Typed text as a literal pattern — "St. Marys" must not mean "St<any>Marys". */
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const localityRepository = {
  /**
   * The centre picker's type-ahead — suburbs starting with what was typed, or
   * postcodes starting with it ("Parra", "2150").
   */
  async search(query: string): Promise<Locality[]> {
    const term = query.trim();
    if (term.length < 2) return [];
    const starts = new RegExp(`^${escapeRegex(term)}`, 'i');
    const rows = await LocalityModel.find(
      /^\d+$/.test(term) ? { postcode: starts } : { suburb: starts },
    )
      .sort({ suburb: 1, postcode: 1 })
      .limit(SEARCH_LIMIT)
      .lean<RawLocality[]>();
    return rows.map(toLocality);
  },

  /**
   * Every suburb whose centre is within `radiusKm` of the pin, nearest first,
   * with its distance — one `$geoNear` on the 2dsphere index.
   */
  async within(
    latitude: number,
    longitude: number,
    radiusKm: number,
    limit: number,
  ): Promise<Array<Locality & { distanceKm: number }>> {
    const rows = await LocalityModel.aggregate<RawLocality & { distance: number }>([
      {
        $geoNear: {
          near: { type: 'Point', coordinates: [longitude, latitude] },
          distanceField: 'distance',
          maxDistance: radiusKm * 1000,
          spherical: true,
        },
      },
      { $limit: limit },
    ]);
    return rows.map((row) => ({
      ...toLocality(row),
      distanceKm: Math.round(row.distance / 100) / 10,
    }));
  },

  async findByIds(ids: readonly string[]): Promise<Locality[]> {
    const valid = [...new Set(ids)].filter((id) => Types.ObjectId.isValid(id));
    if (valid.length === 0) return [];
    const rows = await LocalityModel.find({
      _id: { $in: valid.map((id) => new Types.ObjectId(id)) },
    }).lean<RawLocality[]>();
    return rows.map(toLocality);
  },
};
