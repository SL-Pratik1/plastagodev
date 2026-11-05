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
