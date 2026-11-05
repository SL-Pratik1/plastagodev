import mongoose, { Types } from 'mongoose';
import { logger } from '../../lib/logger.js';
import { CERTIFICATES_COLLECTION } from './certificate.model.js';
import { addressOf } from './report.service.js';

const log = logger.child({ module: 'certificate-migration' });

export interface CertificateMigrationResult {
  /** Rows whose tonnes became kilograms. */
  converted: number;
  /** Rows given the brand they were printed under. */
  branded: number;
  /** Drafts given the customer address, PO and collection time they now print. */
  draftsFilled: number;
  /** Rows left without a brand because their customer has none — they cannot be rendered. */
  unbranded: number;
}

/**
 * Brings certificates written before 2 Nov up to Matt's new certificate.
 *
 * 1. **Kilograms.** `tonnesDiverted` becomes `kgDiverted`, the same figure in
 *    whole kilograms. The tonnes were stored rounded to 0.1 t, so 0.3 becomes
 *    300 — exactly what that certificate said, not a new measurement. An
 *    issued certificate keeps its stored PDF, tonnes and all.
 * 2. **The brand.** Each certificate is given its customer's brand, which is
 *    the letterhead it was printed on — the renderer used to read the brand
 *    through the account.
 * 3. **Drafts only:** the customer's address, the PO and the collection time.
 *    A draft is not frozen yet, and without these the certificate issued from
 *    it would print an empty "ISSUED TO" and no PO. An ISSUED one is left as
 *    it was issued — that is the point of issuing it.
 *
 * Idempotent: every step matches only rows still missing the new field, so a
 * normal boot costs three indexed reads that find nothing.
 */
export async function migrateCertificates(): Promise<CertificateMigrationResult> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('The certificate migration needs a database connection');
  const certificates = db.collection(CERTIFICATES_COLLECTION);

  /* ── 1. Tonnes → kilograms ─────────────────────────────────────────────── */

  const { modifiedCount: converted } = await certificates.updateMany(
    { kgDiverted: { $exists: false } },
    [
      {
        $set: {
          kgDiverted: {
            $round: [{ $multiply: [{ $ifNull: ['$tonnesDiverted', 0] }, 1000] }, 0],
          },
        },
      },
      { $unset: 'tonnesDiverted' },
    ],
  );

  /* ── 2. The brand each was printed under ───────────────────────────────── */

  const byAccount = await certificates
    .aggregate<{ _id: Types.ObjectId; brandId: unknown }>([
      { $match: { brandId: { $exists: false } } },
      { $group: { _id: '$accountId' } },
      {
        $lookup: {
          from: 'accounts',
          localField: '_id',
          foreignField: '_id',
          as: 'account',
          pipeline: [{ $project: { brandId: 1 } }],
        },
      },
      { $project: { brandId: { $first: '$account.brandId' } } },
    ])
    .toArray();

  let branded = 0;
  let unbranded = 0;
  for (const row of byAccount) {
    const filter = { accountId: row._id, brandId: { $exists: false } };
    if (!(row.brandId instanceof Types.ObjectId)) {
      unbranded += await certificates.countDocuments(filter);
      continue;
    }
    const result = await certificates.updateMany(filter, { $set: { brandId: row.brandId } });
    branded += result.modifiedCount;
  }

  /* ── 3. What a draft now prints ────────────────────────────────────────── */

  const drafts = await certificates
    .aggregate<{
      _id: Types.ObjectId;
      account?: { addressLine?: string | null; suburb?: string | null; postcode?: string | null };
      job?: { poNumber?: string | null; completedAt?: Date | null };
    }>([
      { $match: { state: 'draft', accountAddress: { $exists: false } } },
      {
        $lookup: {
          from: 'accounts',
          localField: 'accountId',
          foreignField: '_id',
          as: 'account',
          pipeline: [{ $project: { addressLine: 1, suburb: 1, postcode: 1 } }],
        },
      },
      {
        $lookup: {
          from: 'jobs',
          localField: 'jobId',
          foreignField: '_id',
          as: 'job',
          pipeline: [{ $project: { poNumber: 1, completedAt: 1 } }],
        },
      },
      { $project: { account: { $first: '$account' }, job: { $first: '$job' } } },
    ])
    .toArray();

  if (drafts.length > 0) {
    await certificates.bulkWrite(
      drafts.map((draft) => ({
        updateOne: {
          filter: { _id: draft._id },
          update: {
            $set: {
              accountAddress: addressOf({
                addressLine: draft.account?.addressLine ?? null,
                suburb: draft.account?.suburb ?? null,
                postcode: draft.account?.postcode ?? null,
              }),
              poNumber: (draft.job?.poNumber ?? '').trim() || null,
              collectedAt: draft.job?.completedAt ?? null,
            },
          },
        },
      })),
    );
  }

  const result = { converted, branded, draftsFilled: drafts.length, unbranded };
  if (converted + branded + drafts.length > 0) log.info(result, 'certificates migrated');
  if (unbranded > 0) {
    log.warn({ unbranded }, 'certificates whose customer has no brand cannot be printed');
  }
  return result;
}
