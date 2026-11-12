import type { Server } from 'node:http';
import { API_PREFIX } from '@plastago/shared';
import { initAuth } from './auth/better-auth.js';
import { ensureFirstSuperAdmin } from './auth/first-super-admin.js';
import { env } from './config/env.js';
import { connectMongo, disconnectMongo, isMongoConnected, settleModelInit } from './db/mongo.js';
import { authRepository } from './domains/auth/auth.repository.js';
import { migrateBrands, migrateBrandTermsWording } from './domains/brands/brand.migration.js';
import { migrateCertificates } from './domains/reports/certificate.migration.js';
import {
  migrateAccountsToOwnBrand,
  migrateCertificateDelivery,
} from './domains/accounts/account.migration.js';
import { migrateFreightItems } from './domains/freight-items/freight-item.migration.js';
import { migrateVehicleLinks } from './domains/fleet/vehicle.migration.js';
import { migrateSettingsIds } from './domains/settings/settings.migration.js';
import { migrateItemQuantities } from './domains/jobs/job.migration.js';
import { seedLocalities } from './domains/localities/locality.migration.js';
import { emailTemplateService } from './domains/email-templates/email-template.service.js';
import { smsTemplateService } from './domains/sms-templates/sms-template.service.js';
import { wireExtractor } from './domains/extractor/extractor.service.js';
import { scheduler } from './domains/notifications/scheduler.service.js';
import { disconnectRedis } from './db/redis.js';
import { logger } from './lib/logger.js';
import { closeQueues } from './queues/index.js';
import { createServer } from './server.js';

const log = logger.child({ module: 'bootstrap' });

async function main(): Promise<void> {
  await connectMongo();
  await prepareDatabase();
  await initAuth();

  // The extractor's credentials live in Mongo, so this has to follow the
  // connection and precede the first request that could reach the vendor.
  wireExtractor();

  const app = createServer();
  const server: Server = app.listen(env.PORT, () => {
    log.info(
      {
        port: env.PORT,
        env: env.NODE_ENV,
        queues: env.ENABLE_QUEUES ? 'enabled' : 'disabled',
      },
      `API listening on http://localhost:${String(env.PORT)}${API_PREFIX}`,
    );
  });

  // Give in-flight requests a chance to finish; a hard exit mid-invoice-write is
  // exactly the failure a transactional system must not have.
  server.headersTimeout = 65_000;
  server.requestTimeout = 60_000;

  /*
   * The daily sweep and the evening reminders. Only with a database: every run
   * claims its slot there first, and without one nothing could be claimed.
   */
  if (isMongoConnected()) scheduler.start();

  registerShutdown(server);
}

/**
 * Idempotent database preparation, on every boot.
 *
 * Indexes and `$jsonSchema` validators are not optional extras — the unique
 * index on `email` is what makes "one identifier, one person" true, and the
 * validators are the only integrity guard that applies to writers we do not
 * control (§6A.3 #4, #6). Applying them at boot means no environment can be
 * missing them because somebody forgot to run a script.
 *
 * Never fatal in development: a laptop with no Mongo should still serve, and
 * `/readyz` reports the truth.
 */
async function prepareDatabase(): Promise<void> {
  if (!isMongoConnected()) {
    log.warn('skipping index and validator setup — no database connection');
    return;
  }

  try {
    /*
     * ⚠️ This order matters (2 Nov). The validators come first because the old
     * ones pin a brand `_id` to three slugs and would refuse the migrated rows;
     * the brand migration next, because the code below expects Mongo ids; the
     * indexes last, because the unique brand-name index cannot be built while a
     * slug-keyed row with no name is still there. Every step is a no-op once
     * done, so this costs a few indexed reads on a normal boot.
     *
     * And before all of it, Mongoose's own index builds must finish — MongoDB
     * refuses a validator change on a collection mid-build. See `settleModelInit`.
     */
    await settleModelInit();
    await authRepository.ensureSchemaValidators();
    await migrateBrands();
    // Once: the payment wording's own number becomes {days}, filled per customer (3 Nov).
    await migrateBrandTermsWording();
    // After the brands: it gives each certificate its customer's (now ObjectId) brand.
    await migrateCertificates();
    // A customer's one certificate email → a list, and how they get certificates (2 Nov).
    await migrateCertificateDelivery();
    // The five fixed freight items → records; jobs and hook-bin prices point at them (2 Nov).
    await migrateFreightItems();
    // Trucks pair with a driver by id, not name; runs lose their typed truck (5 Nov).
    await migrateVehicleLinks();
    // Rate cards, invoice templates and extra services get Mongo ids; every link follows (5 Nov).
    await migrateSettingsIds();
    // Jobs get a quantity; open hook-bin jobs lose the service fee, once (6 Nov).
    await migrateItemQuantities();
    // Once: every customer onto the business's own brand — the item decides now (6 Nov).
    await migrateAccountsToOwnBrand();
    // Every NSW suburb, for zones drawn from a pin and a radius (6 Nov). Free once loaded.
    await seedLocalities();
    await authRepository.createIndexes();
    log.info('validators, brands, certificates and indexes are in place');
    // The edited email wording, into memory where the email builders read it (2 Nov).
    emailTemplateService.startRefreshing();
    // And the edited text-message wording, the same way (5 Nov).
    smsTemplateService.startRefreshing();
  } catch (error) {
    log.error({ err: error }, 'database preparation failed');
    if (env.NODE_ENV === 'production') throw error;
  }

  // Separate, and never fatal: an API that cannot make the first admin should
  // still serve, and say so loudly, rather than refuse to boot.
  try {
    await ensureFirstSuperAdmin();
  } catch (error) {
    log.error({ err: error }, 'could not create the first super-admin');
  }
}

function registerShutdown(server: Server): void {
  let shuttingDown = false;

  const shutdown = (signal: string) => {
    void (async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      log.info({ signal }, 'shutting down');

      const forceExit = setTimeout(() => {
        log.error('graceful shutdown timed out — forcing exit');
        process.exit(1);
      }, 15_000);
      forceExit.unref();

      try {
        scheduler.stop();
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
        await closeQueues();
        await disconnectRedis();
        await disconnectMongo();
        log.info('shutdown complete');
        process.exit(0);
      } catch (error) {
        log.error({ err: error }, 'error during shutdown');
        process.exit(1);
      }
    })();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // A crash we cannot reason about must be loud and fatal, not silently limping.
  process.on('unhandledRejection', (reason) => {
    log.fatal({ err: reason }, 'unhandled promise rejection');
    process.exit(1);
  });
  process.on('uncaughtException', (error) => {
    log.fatal({ err: error }, 'uncaught exception');
    process.exit(1);
  });
}

void main().catch((error: unknown) => {
  log.fatal({ err: error }, 'failed to start');
  process.exit(1);
});
