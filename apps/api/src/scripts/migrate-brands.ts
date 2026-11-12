import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { settleModelInit } from '../db/mongo.js';
import { logger } from '../lib/logger.js';
import { authRepository } from '../domains/auth/auth.repository.js';
import { migrateBrands, migrateBrandTermsWording } from '../domains/brands/brand.migration.js';
import { BrandModel } from '../domains/brands/brand.model.js';
import { migrateCertificates } from '../domains/reports/certificate.migration.js';
import {
  migrateAccountsToOwnBrand,
  migrateCertificateDelivery,
} from '../domains/accounts/account.migration.js';
import { migrateFreightItems } from '../domains/freight-items/freight-item.migration.js';
import { migrateVehicleLinks } from '../domains/fleet/vehicle.migration.js';
import { migrateSettingsIds } from '../domains/settings/settings.migration.js';
import { migrateItemQuantities } from '../domains/jobs/job.migration.js';

const log = logger.child({ script: 'migrate-brands' });

/**
 * Brands → Mongo ids, and the Settings letterhead → the PlastaGo brand (2 Nov);
 * then certificates → kilograms and their brand.
 *
 * The API also runs this on every boot (it is a no-op once done), so a deploy
 * cannot serve the new code against old slugs. This script is for running it
 * by hand first, and for seeing what it changed.
 *
 * ⚠️ The validators are applied BEFORE the data moves: the old ones pin a
 * brand `_id` to the three slugs and would refuse the new rows. The indexes
 * come AFTER: the unique name index cannot be built while old rows without a
 * name are still there.
 *
 *     npm run migrate:brands --workspace=@plastago/api
 */
async function main(): Promise<void> {
  await mongoose.connect(env.MONGODB_URI, { dbName: env.MONGODB_DB_NAME });
  log.info({ db: env.MONGODB_DB_NAME }, 'connected');

  // Mongoose's own index builds first — MongoDB refuses a validator change mid-build.
  await settleModelInit();
  await authRepository.ensureSchemaValidators();
  const result = await migrateBrands();
  // Once: the payment wording's own number becomes {days}, filled per customer.
  const termsWording = await migrateBrandTermsWording();
  // Then the certificates: kilograms, and the (now ObjectId) brand each was printed under.
  const certificates = await migrateCertificates();
  // And each customer's certificate emails (a list) and delivery choice.
  const delivery = await migrateCertificateDelivery();
  // And the freight items: records, with every job and hook-bin price pointing at them.
  const freightItems = await migrateFreightItems();
  // And trucks/runs: linked by id, not by name (5 Nov).
  const vehicleLinks = await migrateVehicleLinks();
  // And rate cards, invoice templates and extra services: Mongo ids (5 Nov).
  const settingsIds = await migrateSettingsIds();
  // And jobs: a quantity each, and open hook-bin jobs without the service fee (6 Nov).
  const itemQuantities = await migrateItemQuantities();
  // And every customer onto the business's own brand, once (6 Nov).
  const accountsOnOwnBrand = await migrateAccountsToOwnBrand();
  await BrandModel.syncIndexes();

  log.info(
    {
      ...result,
      termsWording,
      certificates,
      delivery,
      freightItems,
      vehicleLinks,
      settingsIds,
      itemQuantities,
      accountsOnOwnBrand,
    },
    'migration complete',
  );
  await mongoose.disconnect();
}

main().catch((error: unknown) => {
  log.error({ err: error }, 'migration failed');
  process.exitCode = 1;
});
