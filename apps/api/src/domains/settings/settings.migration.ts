import mongoose, { Types } from 'mongoose';
import { logger } from '../../lib/logger.js';
import { ACCOUNTS_COLLECTION } from '../accounts/account.model.js';
import { INVOICES_COLLECTION } from '../invoices/invoice.model.js';
import { JOBS_COLLECTION } from '../jobs/job.model.js';
import {
  ADDITIONAL_SERVICES_COLLECTION,
  INVOICE_TEMPLATES_COLLECTION,
  RATE_CARDS_COLLECTION,
  ZONE_RATES_COLLECTION,
} from './settings.model.js';

const log = logger.child({ module: 'settings-id-migration' });

/**
 * Rate cards, invoice templates and extra services → Mongo ids (5 Nov).
 *
 * ── What it does ────────────────────────────────────────────────────────────
 * Each of the three kept its typed slug as its `_id` (`tier-1`,
 * `pg-kg-m2`, `futile-pickup`), and other records linked to it by that text.
 *
 *  1. Every slug-keyed RATE CARD becomes the same card with an ObjectId — or
 *     reuses one an interrupted earlier run already made, found by its label.
 *     The card that was `default` is marked `isDefault`.
 *  2. Every link to a card is repointed: `accounts.rateCardId`,
 *     `zonerates.rateCardId`, `jobs.appliedRate.rateCardId`.
 *     ⚠️ An account or rate row naming a card that no longer exists is pointed
 *     at the default card — exactly how it was priced already, because a
 *     missing card fell back to `default`. A job's frozen snapshot naming a
 *     vanished card keeps the slug as `appliedRate.formerRateCardSlug` and
 *     loses the link: it is history (its label is frozen beside it), and a
 *     re-price of such a job already falls back to the customer's own card.
 *  3. The same for INVOICE TEMPLATES: `accounts.invoiceTemplateId` and
 *     `invoices.templateId`. One naming a vanished template becomes null —
 *     "follow the brand", which is what a missing template already did.
 *  4. EXTRA SERVICES get an ObjectId, and the slug moves to their own `code`
 *     field. Nothing linked to them by `_id`: charges name them by code.
 *  5. The slug-keyed rows are deleted LAST, once nothing points at them.
 *
 * ── Why it is safe to run on every boot ────────────────────────────────────
 * Every step only matches what is still in the old shape — a string where an
 * id belongs — so on a migrated database it is a handful of empty reads. A run
 * interrupted halfway finishes on the next one.
 *
 * ⚠️ Raw collections, not models: the models describe the NEW shape and would
 * refuse to cast a slug before it could be rewritten.
 */

/** The slug the old code named as the fallback card. */
const LEGACY_DEFAULT_CARD = 'default';
const BY_NAME = { locale: 'en', strength: 2 } as const;
const STRING_ID = { _id: { $type: 'string' } } as Record<string, unknown>;

export interface SettingsIdMigrationResult {
  /** Old slug → new id, for each kind. Empty when there was nothing to convert. */
  rateCards: Record<string, string>;
  templates: Record<string, string>;
  services: number;
  /** Rewritten links, per collection field. */
  references: Record<string, number>;
  /** Links that named a record that no longer exists. */
  dangling: Record<string, number>;
}

interface LegacyCard {
  _id: string;
  label?: string;
  effectiveFrom?: Date;
  effectiveTo?: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
}

interface LegacyTemplate {
  _id: string;
  name?: string;
  [field: string]: unknown;
}

export async function migrateSettingsIds(): Promise<SettingsIdMigrationResult> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('migrateSettingsIds needs a connected database');

  const result: SettingsIdMigrationResult = {
    rateCards: {},
    templates: {},
    services: 0,
    references: {},
    dangling: {},
  };
  const count = (into: Record<string, number>, key: string, by: number) => {
    if (by > 0) into[key] = (into[key] ?? 0) + by;
  };

  const cards = db.collection(RATE_CARDS_COLLECTION);
  const zoneRates = db.collection(ZONE_RATES_COLLECTION);
  const templates = db.collection(INVOICE_TEMPLATES_COLLECTION);
  const services = db.collection(ADDITIONAL_SERVICES_COLLECTION);
  const accounts = db.collection(ACCOUNTS_COLLECTION);
  const invoices = db.collection(INVOICES_COLLECTION);
  const jobs = db.collection(JOBS_COLLECTION);

  /* ── 1. Rate cards ──────────────────────────────────────────────────────── */

  const legacyCards = await cards
    .find<LegacyCard>(STRING_ID)
    .sort({ createdAt: 1, _id: 1 })
    .toArray();

  // The fallback first, so it is the card every other one resolves after.
  legacyCards.sort(
    (a, b) => Number(b._id === LEGACY_DEFAULT_CARD) - Number(a._id === LEGACY_DEFAULT_CARD),
  );

  let hasDefault = (await cards.countDocuments({ isDefault: true })) > 0;
  const now = new Date();

  for (const old of legacyCards) {
    const label = old.label?.trim() || old._id;
    const existing = await cards.findOne<{ _id: Types.ObjectId }>(
      { _id: { $type: 'objectId' }, label } as Record<string, unknown>,
      { collation: BY_NAME, projection: { _id: 1 } },
    );
    const makeDefault = old._id === LEGACY_DEFAULT_CARD && !hasDefault;

    let id: Types.ObjectId;
    if (existing) {
      id = existing._id;
      if (makeDefault) await cards.updateOne({ _id: id }, { $set: { isDefault: true } });
    } else {
      id = new Types.ObjectId();
      await cards.insertOne({
        _id: id,
        label,
        isDefault: makeDefault,
        effectiveFrom: old.effectiveFrom ?? now,
        effectiveTo: old.effectiveTo ?? null,
        createdAt: old.createdAt ?? now,
        updatedAt: now,
      });
    }
    if (makeDefault) hasDefault = true;
    result.rateCards[old._id] = id.toHexString();
  }

  /* ── 2. Every link to a card ────────────────────────────────────────────── */

  const cardIds = asIds(result.rateCards);
  const defaultCard = await cards.findOne<{ _id: Types.ObjectId }>(
    { isDefault: true },
    { projection: { _id: 1 } },
  );

  for (const [collection, field, onDangling] of [
    [accounts, 'rateCardId', 'default'],
    [zoneRates, 'rateCardId', 'default'],
    [jobs, 'appliedRate.rateCardId', 'keep'],
  ] as const) {
    const slugs = (await collection.distinct(field, { [field]: { $type: 'string' } })) as string[];
    for (const slug of slugs) {
      const id = cardIds.get(slug) ?? (onDangling === 'default' ? defaultCard?._id : undefined);
      if (!cardIds.has(slug)) count(result.dangling, `${collection.collectionName}.${field}`, 1);
      if (!id) {
        // History naming a vanished card: keep the slug beside it, drop the link.
        await collection.updateMany({ [field]: slug }, [
          { $set: { 'appliedRate.formerRateCardSlug': slug } },
          { $unset: field },
        ]);
        continue;
      }
      const updated = await collection.updateMany({ [field]: slug }, { $set: { [field]: id } });
      count(result.references, `${collection.collectionName}.${field}`, updated.modifiedCount);
    }
  }

  /* ── 3. Invoice templates, and their links ──────────────────────────────── */

  const legacyTemplates = await templates
    .find<LegacyTemplate>(STRING_ID)
    .sort({ createdAt: 1, _id: 1 })
    .toArray();

  for (const old of legacyTemplates) {
    const name = typeof old.name === 'string' && old.name.trim() !== '' ? old.name : old._id;
    const existing = await templates.findOne<{ _id: Types.ObjectId }>(
      { _id: { $type: 'objectId' }, name } as Record<string, unknown>,
      { collation: BY_NAME, projection: { _id: 1 } },
    );

    let id: Types.ObjectId;
    if (existing) {
      id = existing._id;
    } else {
      id = new Types.ObjectId();
      const { _id: _slug, ...fields } = old;
      await templates.insertOne({ ...fields, _id: id, name, updatedAt: now });
    }
    result.templates[old._id] = id.toHexString();
  }

  const templateIds = asIds(result.templates);
  for (const [collection, field] of [
    [accounts, 'invoiceTemplateId'],
    [invoices, 'templateId'],
  ] as const) {
    const slugs = (await collection.distinct(field, { [field]: { $type: 'string' } })) as string[];
    for (const slug of slugs) {
      const id = templateIds.get(slug) ?? null;
      if (id === null) count(result.dangling, `${collection.collectionName}.${field}`, 1);
      // A vanished template reads as "follow the brand" — what it already did.
      const updated = await collection.updateMany({ [field]: slug }, { $set: { [field]: id } });
      count(result.references, `${collection.collectionName}.${field}`, updated.modifiedCount);
    }
  }

  /* ── 4. Extra services: the slug becomes their `code` ───────────────────── */

  const legacyServices = await services
    .find<{ _id: string } & Record<string, unknown>>(STRING_ID)
    .toArray();
  for (const old of legacyServices) {
    const already = await services.findOne({ _id: { $type: 'objectId' }, code: old._id } as Record<
      string,
      unknown
    >);
    if (!already) {
      const { _id: code, ...fields } = old;
      await services.insertOne({ ...fields, _id: new Types.ObjectId(), code, updatedAt: now });
      result.services += 1;
    }
  }

  /* ── 5. The slug-keyed rows go last ─────────────────────────────────────── */

  if (legacyCards.length > 0) await cards.deleteMany(STRING_ID);
  if (legacyTemplates.length > 0) await templates.deleteMany(STRING_ID);
  if (legacyServices.length > 0) await services.deleteMany(STRING_ID);

  const changed =
    Object.keys(result.rateCards).length +
    Object.keys(result.templates).length +
    result.services +
    Object.keys(result.references).length;
  if (changed > 0) log.info(result, 'rate cards, templates and extra services now use Mongo ids');
  if (Object.keys(result.dangling).length > 0) {
    log.warn(
      { dangling: result.dangling },
      'some links named a rate card or template that no longer exists — see the migration notes',
    );
  }
  return result;
}

/**
 * Slug → ObjectId for what this run converted. Enough on a re-run too: the old
 * rows are only deleted in step 5, after every link has moved, so a run that
 * died earlier finds them again and maps them to the same ids (by label/name).
 */
function asIds(converted: Record<string, string>): Map<string, Types.ObjectId> {
  return new Map(Object.entries(converted).map(([slug, id]) => [slug, new Types.ObjectId(id)]));
}
