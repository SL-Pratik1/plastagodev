import mongoose from 'mongoose';
import { logger } from '../../lib/logger.js';
import { FREIGHT_ITEMS_COLLECTION } from '../freight-items/freight-item.model.js';
import { SETTINGS_COLLECTION, SETTINGS_SINGLETON_ID } from '../settings/settings.model.js';
import { JOB_CHARGES_COLLECTION, JOBS_COLLECTION } from './job.model.js';
import { dropQuotedServiceFee, jobRepository } from './job.repository.js';

const log = logger.child({ module: 'job-migration' });

/** Set on the settings document once open set-price jobs have lost the service fee. */
const SET_PRICE_FEE_MARK = 'setPriceServiceFeeRemovedAt';

/** Who the timeline says changed the price. */
const SYSTEM_ACTOR = 'PlastaGo (system)';

export interface ItemQuantityMigrationResult {
  /** Jobs given a quantity of 1 because they were booked before it existed. */
  quantities: number;
  /** Open set-price jobs whose quoted service fee was taken off — the first boot only. */
  feesRemoved: number;
}

/**
 * The 6 Nov pricing change, applied to jobs that already exist.
 *
 * 1. EVERY BOOT — a job booked before `itemQuantity` existed held one of its
 *    item, so it is given 1. Idempotent: only jobs without the field are
 *    touched, which after the first boot is none.
 *
 * 2. ONCE — Matt, 6 Nov: a set-price item (a hook bin) is ONE price, with no
 *    service fee on top. Jobs booked before that were quoted with the fee. Any
 *    of them not yet on an invoice has the fee line taken off now, so the
 *    invoice goes out right; each one says so on its timeline ("Price
 *    updated"). Invoiced jobs are never touched — a figure a customer has been
 *    sent never moves — nor are cancelled or futile ones, which are not billed
 *    on these lines.
 *
 *    ⚠️ The fee is REMOVED, not the job re-priced. Re-pricing asks today's rate
 *    card, which may no longer offer the bin (found in QA: every such job was
 *    refused and would have kept its fee for good) and could move a price the
 *    customer was quoted. Taking off the one line does exactly what Matt asked
 *    and nothing else.
 *
 *    ⚠️ Marked on the settings document so it runs one time only. A later
 *    boot must not change a price behind the office's back.
 */
export async function migrateItemQuantities(): Promise<ItemQuantityMigrationResult> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('migrateItemQuantities needs a connected database');

  const jobs = db.collection(JOBS_COLLECTION);
  const result: ItemQuantityMigrationResult = { quantities: 0, feesRemoved: 0 };

  /* 1. Every job has a quantity. */
  const filled = await jobs.updateMany(
    { itemQuantity: { $exists: false } },
    { $set: { itemQuantity: 1 } },
  );
  result.quantities = filled.modifiedCount;

  /* 2. Once: open set-price jobs lose the service fee they were quoted with. */
  const settings = db.collection(SETTINGS_COLLECTION);
  const singleton = await settings.findOne(
    { _id: SETTINGS_SINGLETON_ID } as Record<string, unknown>,
    { projection: { [SET_PRICE_FEE_MARK]: 1 } },
  );
  // A fresh install has no settings yet — and no jobs to fix.
  if (!singleton || SET_PRICE_FEE_MARK in singleton) {
    if (result.quantities > 0) log.info(result, 'job quantities filled');
    return result;
  }

  const setPriceIds = (
    await db
      .collection(FREIGHT_ITEMS_COLLECTION)
      .find({ pricing: 'set-price' }, { projection: { _id: 1 } })
      .toArray()
  ).map((row) => row._id);

  if (setPriceIds.length > 0) {
    const open = await jobs
      .find(
        {
          freightItemId: { $in: setPriceIds },
          invoiceStatus: 'not-invoiced',
          status: { $nin: ['cancelled', 'futile'] },
        },
        { projection: { _id: 1 } },
      )
      .toArray();

    // Only the ones that actually carry the fee.
    const withFee = (
      await db.collection(JOB_CHARGES_COLLECTION).distinct('jobId', {
        jobId: { $in: open.map((job) => job._id) },
        code: 'service-fee',
        source: 'system',
      })
    ).map((id) => String(id));

    for (const jobId of withFee) {
      try {
        const changed = await dropQuotedServiceFee(jobId);
        if (!changed) {
          // It has the fee but no line for the bin itself — never left at $0.
          log.warn({ jobId }, 'set-price job kept its service fee: it has no line for the item');
          continue;
        }
        await jobRepository.appendEvent({
          jobId,
          label: 'Price updated',
          actor: SYSTEM_ACTOR,
          status: null,
          detail: `Service fee removed — a set-price item is one price — $${changed.previous} → $${changed.next} ex GST`,
        });
        result.feesRemoved += 1;
      } catch (error) {
        // One job that cannot be changed must not stop the rest, nor the boot.
        log.warn({ err: error, jobId }, 'service fee could not be removed from a set-price job');
      }
    }
  }

  await settings.updateOne({ _id: SETTINGS_SINGLETON_ID } as Record<string, unknown>, {
    $set: { [SET_PRICE_FEE_MARK]: new Date() },
  });
  log.info(result, 'job quantities filled; service fee removed from open set-price jobs');
  return result;
}
