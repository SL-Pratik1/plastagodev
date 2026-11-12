import type { FreightItemPricing, FreightItemRole } from '@plastago/shared';
import mongoose, { type Types } from 'mongoose';
import { logger } from '../../lib/logger.js';
import { BRANDS_COLLECTION } from '../brands/brand.model.js';
import { JOBS_COLLECTION } from '../jobs/job.model.js';
import {
  FREIGHT_ITEM_PRICES_COLLECTION,
  ZONE_RATES_COLLECTION,
} from '../settings/settings.model.js';
import { FREIGHT_ITEMS_COLLECTION } from './freight-item.model.js';

const log = logger.child({ module: 'freight-item-migration' });

/**
 * Freight items → records (Matt, 2 Nov).
 *
 * ── What it does ────────────────────────────────────────────────────────────
 *  1. Makes the five items that used to be fixed in the code — or finds them,
 *     if an earlier run made them: bagged and hand load by their role, the
 *     hook bins by name.
 *  2. Points every job at its item by `_id` (`freightItemId`) and removes the
 *     old text value (`freightItem`).
 *  3. Moves each zone-rate row's three hook-bin prices into `freightitemprices`
 *     against the same row, and removes the columns.
 *
 * Bagged and hand load are always made — the portal books them. The hook bins
 * are made on a fresh install (they were always offered), or when a job or a
 * rate still names them; once an office has switched them off or renamed
 * them, nothing here brings them back.
 *
 * ── Why it is safe to run on every boot ────────────────────────────────────
 * Each step only touches what is still in the old shape. On a migrated
 * database every query below matches nothing. A run interrupted halfway
 * finishes on the next: an item already made is found again, a price already
 * moved is not written twice.
 *
 * ⚠️ Raw collections, not models: the models describe the NEW shape.
 */

/** The text values jobs held before 3 Nov. Only seeds and the TransVirtual import still name them. */
export type LegacyFreightItemKey =
  'plasterboard-bagged' | 'plasterboard-hand-load' | 'hook-bin-5' | 'hook-bin-10' | 'hook-bin-15';

interface LegacyItem {
  key: LegacyFreightItemKey;
  name: string;
  pricing: FreightItemPricing;
  role: FreightItemRole | null;
  /** The zone-rate column its price lived in, for a hook bin. */
  column: string | null;
}

const LEGACY_ITEMS: readonly LegacyItem[] = [
  {
    key: 'plasterboard-bagged',
    name: 'Plasterboard — bagged',
    pricing: 'plasterboard-rate',
    role: 'bagged',
    column: null,
  },
  {
    key: 'plasterboard-hand-load',
    name: 'Plasterboard — hand load',
    pricing: 'plasterboard-rate',
    role: 'hand-load',
    column: null,
  },
  {
    key: 'hook-bin-5',
    name: 'Hook bin 5 m³',
    pricing: 'set-price',
    role: null,
    column: 'hookBin5',
  },
  {
    key: 'hook-bin-10',
    name: 'Hook bin 10 m³',
    pricing: 'set-price',
    role: null,
    column: 'hookBin10',
  },
  {
    key: 'hook-bin-15',
    name: 'Hook bin 15 m³',
    pricing: 'set-price',
    role: null,
    column: 'hookBin15',
  },
];

const HOOK_BIN_COLUMNS = LEGACY_ITEMS.flatMap((item) => (item.column ? [item.column] : []));
const BY_NAME = { locale: 'en', strength: 2 } as const;

export interface FreightItemMigrationResult {
  /** Items made by this run. */
  items: number;
  jobs: number;
  prices: number;
  /** Items given the business's own brand because they had none (6 Nov). */
  brands: number;
}

export async function migrateFreightItems(): Promise<FreightItemMigrationResult> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('migrateFreightItems needs a connected database');

  const items = db.collection(FREIGHT_ITEMS_COLLECTION);
  const jobs = db.collection(JOBS_COLLECTION);
  const zoneRates = db.collection(ZONE_RATES_COLLECTION);
  const prices = db.collection(FREIGHT_ITEM_PRICES_COLLECTION);

  const freshInstall = (await items.countDocuments({}, { limit: 1 })) === 0;
  const result: FreightItemMigrationResult = { items: 0, jobs: 0, prices: 0, brands: 0 };

  /* 1. The five items, made or found. */
  const idByKey = new Map<string, Types.ObjectId>();
  for (const [order, legacy] of LEGACY_ITEMS.entries()) {
    const stillNamed =
      (await jobs.countDocuments({ freightItem: legacy.key }, { limit: 1 })) > 0 ||
      (legacy.column !== null &&
        (await zoneRates.countDocuments({ [legacy.column]: { $ne: null } }, { limit: 1 })) > 0);
    if (!freshInstall && legacy.role === null && !stillNamed) continue;

    const existing = legacy.role
      ? await items.findOne({ role: legacy.role }, { projection: { _id: 1 } })
      : await items.findOne({ name: legacy.name }, { projection: { _id: 1 }, collation: BY_NAME });

    if (existing) {
      idByKey.set(legacy.key, existing._id);
      continue;
    }

    const now = new Date();
    const { insertedId } = await items.insertOne({
      name: legacy.name,
      pricing: legacy.pricing,
      role: legacy.role,
      archived: false,
      displayOrder: order,
      createdAt: now,
      updatedAt: now,
    });
    idByKey.set(legacy.key, insertedId);
    result.items += 1;
  }

  /* 2. Every job → its item's `_id`. */
  for (const [key, id] of idByKey) {
    const moved = await jobs.updateMany(
      { freightItem: key },
      { $set: { freightItemId: id }, $unset: { freightItem: '' } },
    );
    result.jobs += moved.modifiedCount;
  }

  const unknown = await jobs.countDocuments({ freightItem: { $exists: true } });
  if (unknown > 0) {
    log.warn({ jobs: unknown }, 'jobs name a freight item that never existed — left as they are');
  }

  /* 3. Hook-bin prices → `freightitemprices`, against the same zone-rate row. */
  const withColumns = await zoneRates
    .find(
      { $or: HOOK_BIN_COLUMNS.map((column) => ({ [column]: { $exists: true } })) },
      { projection: Object.fromEntries(HOOK_BIN_COLUMNS.map((column) => [column, 1])) },
    )
    .toArray();

  for (const row of withColumns) {
    for (const legacy of LEGACY_ITEMS) {
      if (legacy.column === null) continue;
      const price: unknown = row[legacy.column];
      const itemId = idByKey.get(legacy.key);
      if (price === null || price === undefined || !itemId) continue;

      const now = new Date();
      const written = await prices.updateOne(
        { zoneRateId: row._id, freightItemId: itemId },
        { $setOnInsert: { price, createdAt: now, updatedAt: now } },
        { upsert: true },
      );
      result.prices += written.upsertedCount;
    }
  }

  if (withColumns.length > 0) {
    await zoneRates.updateMany(
      { _id: { $in: withColumns.map((row) => row._id) } },
      { $unset: Object.fromEntries(HOOK_BIN_COLUMNS.map((column) => [column, ''])) },
    );
  }

  /* 4. Every item has a brand — the business's own, until the office says otherwise (6 Nov). */
  result.brands = await assignItemBrands();

  if (result.items + result.jobs + result.prices + result.brands > 0) {
    log.info(result, 'freight items migrated');
  }
  return result;
}

/**
 * Gives every freight item without a brand the business's OWN brand (6 Nov) —
 * the first active one, in the order brands were added, which is PlastaGo on
 * every database (see `brandRepository.list`). Each boot, idempotent: only an
 * item with no brand is touched, so a brand the office picked is never undone.
 *
 * Zero when there is no brand yet (a fresh database before its first boot step
 * made one) — the next boot fills it.
 */
export async function assignItemBrands(): Promise<number> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('assignItemBrands needs a connected database');

  const own = await db
    .collection(BRANDS_COLLECTION)
    .find({ active: true }, { projection: { _id: 1 } })
    .sort({ createdAt: 1, _id: 1 })
    .limit(1)
    .next();
  if (!own) return 0;

  const filled = await db
    .collection(FREIGHT_ITEMS_COLLECTION)
    // `null` matches a missing field too.
    .updateMany({ brandId: null }, { $set: { brandId: own._id } });
  return filled.modifiedCount;
}

/**
 * The five original items' ids, for scripts — the seeds and the TransVirtual
 * import. Never used by the running API.
 *
 * Found as the migration finds them (bagged and hand load by role, hook bins
 * by name) and made where missing, so a seed on an empty database works and a
 * re-run reuses what is there.
 */
export async function seedFreightItemIds(): Promise<Record<LegacyFreightItemKey, string>> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('seedFreightItemIds needs a connected database');
  const items = db.collection(FREIGHT_ITEMS_COLLECTION);

  const ids: Partial<Record<LegacyFreightItemKey, string>> = {};
  for (const [order, legacy] of LEGACY_ITEMS.entries()) {
    const filter = legacy.role ? { role: legacy.role } : { name: legacy.name };
    const now = new Date();
    const found = await items.findOneAndUpdate(
      filter,
      {
        $setOnInsert: {
          name: legacy.name,
          pricing: legacy.pricing,
          role: legacy.role,
          archived: false,
          displayOrder: order,
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true, returnDocument: 'after', projection: { _id: 1 }, collation: BY_NAME },
    );
    if (!found) throw new Error(`could not make the ${legacy.name} freight item`);
    ids[legacy.key] = found._id.toHexString();
  }
  // A seeded item is invoiced under the business's own brand, like any other.
  await assignItemBrands();
  return ids as Record<LegacyFreightItemKey, string>;
}
