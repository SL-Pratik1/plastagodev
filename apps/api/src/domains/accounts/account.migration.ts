import mongoose from 'mongoose';
import { logger } from '../../lib/logger.js';
import { ACCOUNTS_COLLECTION } from './account.model.js';

const log = logger.child({ module: 'account-migration' });

/**
 * Certificate delivery (Matt, 2 Nov) — accounts from before it, brought up.
 *
 *  • `certificateEmail` (one address) becomes `certificateEmails` (a list of
 *    up to five): the address, if there was one, as its only entry.
 *  • `certificateDelivery` is set to `email` where missing — every certificate
 *    customer until now was emailed, so nothing about them changes.
 *
 * Idempotent: it matches only rows still carrying the old field or missing
 * the new one, so a normal boot costs two indexed reads that find nothing.
 */
export async function migrateCertificateDelivery(): Promise<{ emails: number; delivery: number }> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('The account migration needs a database connection');
  const accounts = db.collection(ACCOUNTS_COLLECTION);

  const { modifiedCount: emails } = await accounts.updateMany(
    { certificateEmail: { $exists: true } },
    [
      {
        $set: {
          certificateEmails: {
            $cond: [
              { $gt: [{ $strLenCP: { $ifNull: ['$certificateEmail', ''] } }, 0] },
              [{ $toLower: { $trim: { input: '$certificateEmail' } } }],
              { $ifNull: ['$certificateEmails', []] },
            ],
          },
        },
      },
      { $unset: 'certificateEmail' },
    ],
  );

  const { modifiedCount: delivery } = await accounts.updateMany(
    { certificateDelivery: { $exists: false } },
    { $set: { certificateDelivery: 'email' } },
  );

  if (emails + delivery > 0) log.info({ emails, delivery }, 'certificate delivery migrated');
  return { emails, delivery };
}

/** Set on the settings document once every customer is on the business's own brand. */
const OWN_BRAND_MARK = 'accountsOnOwnBrandAt';

/**
 * Every customer onto the business's OWN brand — ONCE (6 Nov).
 *
 * Matt: *"it's the product that's getting sold — it is defining what the brand
 * is, not the customer."* The freight item now decides an invoice's and a
 * certificate's brand, so the customer's own brand is hidden from every form
 * and only supplies their starting payment terms. A customer left on another
 * brand could then never be moved — and that brand could never be archived
 * (archiving is refused while a customer is on it). So all of them move to the
 * first trading brand, PlastaGo.
 *
 * ⚠️ Their jobs and invoices are NOT touched: each carries its own brand, frozen
 * when it was booked or raised, so nothing already issued changes.
 *
 * Marked on the settings document so it runs one time only.
 */
export async function migrateAccountsToOwnBrand(): Promise<number> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('The account migration needs a database connection');

  const settings = db.collection('settings');
  const singleton = await settings.findOne({ _id: 'singleton' } as Record<string, unknown>, {
    projection: { [OWN_BRAND_MARK]: 1 },
  });
  // A fresh install has no settings yet — and no customers to move.
  if (!singleton || OWN_BRAND_MARK in singleton) return 0;

  const own = await db
    .collection('brands')
    .find({ active: true }, { projection: { _id: 1, name: 1 } })
    .sort({ createdAt: 1, _id: 1 })
    .limit(1)
    .next();
  if (!own) return 0;

  const moved = await db
    .collection(ACCOUNTS_COLLECTION)
    .updateMany({ brandId: { $ne: own._id } }, { $set: { brandId: own._id } });

  await settings.updateOne({ _id: 'singleton' } as Record<string, unknown>, {
    $set: { [OWN_BRAND_MARK]: new Date() },
  });
  if (moved.modifiedCount > 0) {
    log.info(
      { accounts: moved.modifiedCount, brand: own.name as unknown },
      'customers moved to the business’s own brand',
    );
  }
  return moved.modifiedCount;
}
