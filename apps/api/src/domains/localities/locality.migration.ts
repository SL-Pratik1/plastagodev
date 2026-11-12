import mongoose from 'mongoose';
import { logger } from '../../lib/logger.js';
import { LocalityModel } from './locality.model.js';
import { NSW_LOCALITIES } from './nsw-localities.data.js';

const log = logger.child({ module: 'locality-migration' });

/**
 * Loads the bundled NSW suburbs into `localities` (6 Nov).
 *
 * Every boot, and nearly free once loaded: when the collection already holds
 * as many rows as the bundle, nothing is written. A new bundle (more suburbs)
 * upserts by suburb + postcode, so nothing is duplicated and no id changes.
 *
 * The 2dsphere index is built FIRST and awaited — `$geoNear` refuses to run
 * without it, and a model's own index build is not finished by the time the
 * first "suburbs from a pin" could arrive.
 */
export async function seedLocalities(): Promise<number> {
  if (!mongoose.connection.db) throw new Error('seedLocalities needs a connected database');

  await LocalityModel.createIndexes();
  if ((await LocalityModel.estimatedDocumentCount()) === NSW_LOCALITIES.length) return 0;

  const result = await LocalityModel.bulkWrite(
    NSW_LOCALITIES.map(([suburb, postcode, latitude, longitude]) => ({
      updateOne: {
        filter: { suburb, postcode },
        update: {
          $set: { state: 'NSW', location: { type: 'Point', coordinates: [longitude, latitude] } },
        },
        upsert: true,
      },
    })),
    { ordered: false },
  );

  log.info(
    { added: result.upsertedCount, updated: result.modifiedCount, total: NSW_LOCALITIES.length },
    'NSW suburbs loaded',
  );
  return result.upsertedCount;
}
