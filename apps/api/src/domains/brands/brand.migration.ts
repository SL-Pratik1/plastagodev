import mongoose, { Types } from 'mongoose';
import { logger } from '../../lib/logger.js';
import { ACCOUNTS_COLLECTION } from '../accounts/account.model.js';
import { USERS_COLLECTION } from '../auth/auth.model.js';
import { INVOICES_COLLECTION } from '../invoices/invoice.model.js';
import { JOBS_COLLECTION } from '../jobs/job.model.js';
import {
  INVOICE_TEMPLATES_COLLECTION,
  SETTINGS_COLLECTION,
  SETTINGS_SINGLETON_ID,
} from '../settings/settings.model.js';
import { BRANDS_COLLECTION } from './brand.model.js';

const log = logger.child({ module: 'brand-migration' });

/**
 * Brands → Mongo ids, and the letterhead → the brand (2 Nov).
 *
 * ── What it does ────────────────────────────────────────────────────────────
 *  1. Every slug-keyed brand (`_id: "plastago"`), and every slug still named by
 *     an account, job, invoice, template or staff member, becomes a brand with
 *     an ObjectId — or reuses one already created with the same name.
 *  2. Every reference is rewritten from the slug to that ObjectId.
 *  3. The old slug-keyed brand documents are removed — and any converted brand
 *     other than PlastaGo that no account, job, invoice or template uses
 *     (EasyLift, BrickGo: never set up) is deleted, and unticked from staff.
 *  4. If there is still no brand at all (a brand-new install), "PlastaGo" is
 *     created — nothing can be booked or invoiced without one.
 *  5. The letterhead that lived in Settings → Invoicing (company, ABN, logo,
 *     bank, prefix, payment terms, footer, GBCA) is copied onto the PlastaGo
 *     brand — only into fields still empty there — and then removed from
 *     settings, so there is one copy of it.
 *
 * ── Why it is safe to run on every boot ────────────────────────────────────
 * Each step only acts on what is still in the old shape: a slug where an id
 * belongs, a settings field that should not be there. On a migrated database
 * every query below matches nothing, so the whole thing is a handful of
 * indexed reads. A run interrupted halfway finishes on the next one, because
 * an already-created brand is found again by its name.
 *
 * ⚠️ Raw collections, not models, on purpose: the models now describe the NEW
 * shape, and casting a slug through them would throw before it could be
 * rewritten.
 *
 *     npm run migrate:brands --workspace=@plastago/api
 */

/** What the three original slugs were called, for a database that lost the brand rows. */
const LEGACY_NAMES: Readonly<Record<string, string>> = {
  plastago: 'PlastaGo',
  easylift: 'EasyLift',
  brickgo: 'BrickGo',
};

/** The brand the shared letterhead belonged to. */
const LETTERHEAD_SLUG = 'plastago';
const DEFAULT_BRAND_NAME = 'PlastaGo';

/** Collections whose `brandId` is a single reference. */
const SINGLE_REFERENCES = [
  ACCOUNTS_COLLECTION,
  JOBS_COLLECTION,
  INVOICES_COLLECTION,
  INVOICE_TEMPLATES_COLLECTION,
] as const;

/**
 * Settings field → brand field. The left side is removed from settings once
 * copied; the right side is only written where the brand's is still empty.
 */
const LETTERHEAD_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ['companyName', 'companyName'],
  ['companyAbn', 'abn'],
  ['companyAddress', 'address'],
  ['companyPhone', 'phone'],
  ['companyEmail', 'email'],
  ['logoKey', 'logoKey'],
  ['termsText', 'paymentTermsText'],
  ['footerText', 'footerText'],
  ['bankBsb', 'bankBsb'],
  ['bankAccount', 'bankAccount'],
  ['bankAccountName', 'bankAccountName'],
  ['invoiceNumberPrefix', 'invoicePrefix'],
];

/** Removed from settings but not copied as text: handled one by one below. */
const OTHER_MOVED_FIELDS = ['defaultPaymentTermsDays', 'showGbcaBadge'] as const;

const NAME_COLLATION = { locale: 'en', strength: 2 } as const;

export interface BrandMigrationResult {
  /** Slug → the brand id it now is. Empty when there was nothing to convert. */
  converted: Record<string, string>;
  references: Record<string, number>;
  /** Old slugs whose brand was removed because nothing used it — see step 3b. */
  removed: string[];
  createdDefault: boolean;
  letterheadMoved: boolean;
}

interface LegacyBrand {
  _id: string;
  label?: string;
  abn?: string | null;
  tradingName?: string | null;
  active?: boolean;
}

export async function migrateBrands(): Promise<BrandMigrationResult> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('MongoDB is not connected');

  const brands = db.collection(BRANDS_COLLECTION);
  const users = db.collection(USERS_COLLECTION);

  /* ── 1. Which slugs are still about ─────────────────────────────────────── */

  const legacy = await brands
    .find<LegacyBrand>({ _id: { $type: 'string' } } as Record<string, unknown>)
    .toArray();

  const referenced = await Promise.all([
    ...SINGLE_REFERENCES.map((name) =>
      db.collection(name).distinct('brandId', { brandId: { $type: 'string' } }),
    ),
    users.distinct('brandIds', { brandIds: { $type: 'string' } }),
  ]);

  const slugs = new Set<string>(legacy.map((row) => row._id));
  for (const values of referenced) {
    for (const value of values as unknown[]) {
      if (typeof value === 'string' && value !== '') slugs.add(value);
    }
  }

  /* ── 2. A brand per slug, then every reference repointed ────────────────── */

  const converted: Record<string, string> = {};
  const references: Record<string, number> = {};
  const now = new Date();

  /*
   * PlastaGo first: brands list in the order they were added, and the first
   * trading one is what a new customer or template starts on. Migrated rows
   * share one `createdAt`, so the ObjectId — minted in this loop's order —
   * breaks the tie.
   */
  const ordered = [...slugs].sort(
    (a, b) => Number(b === LETTERHEAD_SLUG) - Number(a === LETTERHEAD_SLUG),
  );

  for (const slug of ordered) {
    const old = legacy.find((row) => row._id === slug);
    const name = old?.label?.trim() || LEGACY_NAMES[slug] || slug;

    const existing = await brands.findOne<{ _id: Types.ObjectId }>(
      { _id: { $type: 'objectId' }, name } as Record<string, unknown>,
      { collation: NAME_COLLATION, projection: { _id: 1 } },
    );

    let id: Types.ObjectId;
    if (existing) {
      id = existing._id;
    } else {
      id = new Types.ObjectId();
      await brands.insertOne({
        _id: id,
        name,
        companyName: old?.tradingName?.trim() ?? '',
        abn: (old?.abn ?? '').replace(/\s/g, ''),
        address: '',
        phone: '',
        email: '',
        colour: '#1a4d3a',
        invoicePrefix: '',
        paymentTermsDays: 7,
        paymentTermsText: '',
        footerText: '',
        bankAccountName: '',
        bankBsb: '',
        bankAccount: '',
        logoKey: '',
        gbcaBadgeKey: '',
        showGbcaBadge: false,
        active: old?.active ?? true,
        updatedById: null,
        createdAt: now,
        updatedAt: now,
      });
    }
    converted[slug] = id.toHexString();

    for (const collection of SINGLE_REFERENCES) {
      const result = await db
        .collection(collection)
        .updateMany({ brandId: slug }, { $set: { brandId: id } });
      references[collection] = (references[collection] ?? 0) + result.modifiedCount;
    }
  }

  /*
   * Staff, whose `brandIds` is an ARRAY — rewritten whole, in one update.
   *
   * ⚠️ Not one slug at a time. The users validator (applied before this runs)
   * requires EVERY element to be an ObjectId, so swapping only `plastago` in
   * `['plastago', 'easylift']` leaves a half-converted array the validator
   * refuses — and the migration fails on the first person with two brands.
   * Found by `brands.migration.integration.test.ts`.
   */
  const branches = Object.entries(converted).map(([slug, id]) => ({
    case: { $eq: ['$$brand', slug] },
    then: new Types.ObjectId(id),
  }));
  if (branches.length > 0) {
    const staff = await users.updateMany({ brandIds: { $in: Object.keys(converted) } }, [
      {
        $set: {
          brandIds: {
            $map: {
              input: '$brandIds',
              as: 'brand',
              in: { $switch: { branches, default: '$$brand' } },
            },
          },
        },
      },
    ]);
    references[USERS_COLLECTION] = staff.modifiedCount;
  }

  /*
   * ── 3. The slug-keyed rows go last ───────────────────────────────────────
   * Only after every reference has moved: deleted first, a crash in between
   * would leave references to a brand whose name nothing remembers.
   */
  if (legacy.length > 0) {
    await brands.deleteMany({ _id: { $type: 'string' } } as Record<string, unknown>);
  }

  /*
   * ── 3b. The old brands nobody trades on are removed (2 Nov) ─────────────
   * EasyLift and BrickGo were seeded as placeholders and never set up — no
   * ABN, no bank, no logo. Kept, they would sit in every brand picker as an
   * empty letterhead a customer could be put on by mistake; the office can
   * add a brand properly in Settings → Brands whenever it is real.
   *
   * ⚠️ Only a brand converted in THIS run, never PlastaGo, and only when no
   * account, job, invoice or template points at it — deleting one that is
   * used would leave those records naming a brand that does not exist. A
   * staff member's tick for it is simply removed. Brands the office creates
   * later are never touched: the next run converts nothing.
   */
  const removed: string[] = [];
  for (const [slug, id] of Object.entries(converted)) {
    if (slug === LETTERHEAD_SLUG) continue;
    const brandId = new Types.ObjectId(id);

    const uses = await Promise.all(
      SINGLE_REFERENCES.map((name) =>
        db.collection(name).countDocuments({ brandId }, { limit: 1 }),
      ),
    );
    if (uses.some((count) => count > 0)) continue;

    await users.updateMany(
      { brandIds: brandId },
      {
        $pull: {
          brandIds: brandId,
        } as unknown as mongoose.mongo.PullOperator<mongoose.mongo.Document>,
      },
    );
    await brands.deleteOne({ _id: brandId });
    removed.push(slug);
  }

  /* ── 4. Never no brand at all ──────────────────────────────────────────── */

  let createdDefault = false;
  if ((await brands.countDocuments({})) === 0) {
    await brands.insertOne({
      _id: new Types.ObjectId(),
      name: DEFAULT_BRAND_NAME,
      companyName: '',
      abn: '',
      address: '',
      phone: '',
      email: '',
      colour: '#1a4d3a',
      invoicePrefix: '',
      paymentTermsDays: 7,
      paymentTermsText: '',
      footerText: '',
      bankAccountName: '',
      bankBsb: '',
      bankAccount: '',
      logoKey: '',
      gbcaBadgeKey: '',
      showGbcaBadge: false,
      active: true,
      updatedById: null,
      createdAt: now,
      updatedAt: now,
    });
    createdDefault = true;
  }

  /* ── 5. The shared letterhead → the PlastaGo brand ──────────────────────── */

  const letterheadMoved = await moveLetterhead(converted[LETTERHEAD_SLUG] ?? null);

  const changed = Object.keys(converted).length > 0 || createdDefault || letterheadMoved;
  if (changed) {
    log.info(
      { converted, references, removed, createdDefault, letterheadMoved },
      'brands migrated',
    );
  }

  return { converted, references, removed, createdDefault, letterheadMoved };
}

/**
 * Copies the old Settings → Invoicing letterhead onto one brand, then removes
 * it from settings.
 *
 * The target is the brand the `plastago` slug became, or — on a re-run after
 * that step — the brand named PlastaGo, or failing that the oldest brand. Only
 * EMPTY brand fields are filled, so an administrator who has already edited the
 * brand never has their work overwritten by the old copy.
 */
async function moveLetterhead(plastagoId: string | null): Promise<boolean> {
  const db = mongoose.connection.db;
  if (!db) return false;

  const settings = db.collection(SETTINGS_COLLECTION);
  const brands = db.collection(BRANDS_COLLECTION);

  const movedFields = [...LETTERHEAD_FIELDS.map(([from]) => from), ...OTHER_MOVED_FIELDS];
  const old = await settings.findOne<Record<string, unknown>>({
    _id: SETTINGS_SINGLETON_ID,
    $or: movedFields.map((field) => ({ [field]: { $exists: true } })),
  } as Record<string, unknown>);
  if (!old) return false;

  const target =
    (plastagoId
      ? await brands.findOne<Record<string, unknown>>({ _id: new Types.ObjectId(plastagoId) })
      : null) ??
    (await brands.findOne<Record<string, unknown>>(
      { name: DEFAULT_BRAND_NAME },
      { collation: NAME_COLLATION },
    )) ??
    (await brands.find<Record<string, unknown>>({}).sort({ createdAt: 1, _id: 1 }).limit(1).next());
  if (!target) return false;

  const fill: Record<string, unknown> = {};
  for (const [from, to] of LETTERHEAD_FIELDS) {
    const value = typeof old[from] === 'string' ? old[from].trim() : '';
    const current = typeof target[to] === 'string' ? target[to] : '';
    if (value !== '' && current === '') {
      fill[to] = to === 'abn' ? value.replace(/\s/g, '') : value;
    }
  }

  // The default the office set becomes the brand's — unless the brand has its own already.
  if (typeof old.defaultPaymentTermsDays === 'number' && target.paymentTermsDays === 7) {
    fill.paymentTermsDays = old.defaultPaymentTermsDays;
  }

  /*
   * ⚠️ The GBCA tick is NOT carried over.
   *
   * It used to print a line of text. A brand's badge prints an uploaded IMAGE,
   * and there is no image yet — so ticked here it would print nothing while
   * claiming to print something. The badge is switched on again once Matt
   * uploads this year's.
   */
  if (Object.keys(fill).length > 0) {
    await brands.updateOne(
      { _id: target._id as Types.ObjectId },
      { $set: { ...fill, updatedAt: new Date() } },
    );
  }

  await settings.updateOne({ _id: SETTINGS_SINGLETON_ID } as Record<string, unknown>, {
    $unset: Object.fromEntries(movedFields.map((field) => [field, ''])),
  });

  log.info({ brandId: String(target._id), filled: Object.keys(fill) }, 'letterhead moved to brand');
  return true;
}

/** Set on the settings document once the wording below has been converted. */
const TERMS_WORDING_MARK = 'brandTermsDaysTagAt';

/**
 * The payment wording learns `{days}` (3 Nov) — ONCE.
 *
 * A brand's wording was printed as typed, so "within 7 days" sat under a
 * 30-day customer's due date. Each brand's own default number in its wording
 * ("7 days" for a 7-day brand) becomes "{days} days", which every invoice now
 * fills in from the customer's terms.
 *
 * ⚠️ One time only, marked on the settings document: if the office later
 * types a fixed number on purpose, the next boot must not take it back. A
 * wording that already uses `{days}`, or never names the brand's number, is
 * left exactly as it is.
 */
export async function migrateBrandTermsWording(): Promise<number> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('migrateBrandTermsWording needs a connected database');

  const settings = db.collection(SETTINGS_COLLECTION);
  const singleton = await settings.findOne(
    { _id: SETTINGS_SINGLETON_ID } as Record<string, unknown>,
    { projection: { [TERMS_WORDING_MARK]: 1 } },
  );
  // A fresh install has no settings yet, and no wording to convert.
  if (!singleton || TERMS_WORDING_MARK in singleton) return 0;

  const brands = db.collection(BRANDS_COLLECTION);
  let changed = 0;
  for (const brand of await brands
    .find({}, { projection: { paymentTermsText: 1, paymentTermsDays: 1 } })
    .toArray()) {
    const text = typeof brand.paymentTermsText === 'string' ? brand.paymentTermsText : '';
    const days = typeof brand.paymentTermsDays === 'number' ? brand.paymentTermsDays : null;
    if (days === null || /\{\s*days\s*\}/i.test(text)) continue;

    const own = new RegExp(String.raw`\b${String(days)}(\s+days?)\b`, 'i');
    if (!own.test(text)) continue;
    await brands.updateOne(
      { _id: brand._id },
      { $set: { paymentTermsText: text.replace(own, '{days}$1') } },
    );
    changed += 1;
  }

  await settings.updateOne({ _id: SETTINGS_SINGLETON_ID } as Record<string, unknown>, {
    $set: { [TERMS_WORDING_MARK]: new Date() },
  });
  if (changed > 0)
    log.info({ brands: changed }, 'payment wording now follows each customer’s terms');
  return changed;
}
