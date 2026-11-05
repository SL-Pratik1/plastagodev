import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { settleModelInit } from '../src/db/mongo.js';
import { ACCOUNTS_COLLECTION } from '../src/domains/accounts/account.model.js';
import { USERS_COLLECTION } from '../src/domains/auth/auth.model.js';
import { authRepository } from '../src/domains/auth/auth.repository.js';
import { migrateBrands, migrateBrandTermsWording } from '../src/domains/brands/brand.migration.js';
import { BRANDS_COLLECTION } from '../src/domains/brands/brand.model.js';
import { INVOICES_COLLECTION } from '../src/domains/invoices/invoice.model.js';
import { JOBS_COLLECTION } from '../src/domains/jobs/job.model.js';
import {
  INVOICE_TEMPLATES_COLLECTION,
  SETTINGS_COLLECTION,
  SETTINGS_SINGLETON_ID,
} from '../src/domains/settings/settings.model.js';

/**
 * Brands → Mongo ids, on a real database, in the order the API boots (2 Nov).
 *
 * ── Why this has to be an integration test ────────────────────────────────
 * ⚠️ This migration runs against PRODUCTION on the first boot of the new code,
 * and every account, job, invoice, template and staff member depends on it.
 * Its failure modes are all database-shaped — a validator that refuses the new
 * rows, an index that cannot be built over the old ones, an array element left
 * as a slug — and no fake can show any of them.
 *
 * So the database starts in the shape production is in today: slug-keyed
 * brands, the OLD validators in force, the letterhead in settings.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_brand_migration_test';

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    reachable = true;
  } catch {
    reachable = false;
  }
});

afterAll(async () => {
  if (reachable) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

beforeEach(async () => {
  if (!reachable) return;
  await mongoose.connection.dropDatabase();
});

const db = () => mongoose.connection.db!;

/**
 * The validators production carries TODAY — brand ids pinned to the three slugs.
 *
 * `collMod` where the collection exists, `create` where it does not — the same
 * as the app — because Mongoose re-creates `users` on its own after a drop.
 */
async function applyOldValidators(): Promise<void> {
  const SLUGS = ['plastago', 'easylift', 'brickgo'];
  const rules = [
    {
      collection: BRANDS_COLLECTION,
      schema: {
        bsonType: 'object',
        required: ['_id', 'label', 'active'],
        properties: {
          _id: { enum: SLUGS },
          label: { bsonType: 'string' },
          active: { bsonType: 'bool' },
        },
      },
    },
    {
      collection: USERS_COLLECTION,
      schema: {
        bsonType: 'object',
        properties: { brandIds: { bsonType: 'array', items: { enum: SLUGS } } },
      },
    },
  ];

  const existing = new Set(
    (await db().listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name),
  );
  for (const { collection, schema } of rules) {
    const options = {
      validator: { $jsonSchema: schema },
      validationLevel: 'strict',
      validationAction: 'error',
    };
    if (existing.has(collection)) await db().command({ collMod: collection, ...options });
    else {
      // Mongoose may create it between the check and here — then it is a collMod after all.
      await db()
        .createCollection(collection, options)
        .catch(async (error: { code?: number }) => {
          if (error.code !== 48) throw error;
          await db().command({ collMod: collection, ...options });
        });
    }
  }
}

/** The fields the users validator requires of every staff record. */
const STAFF = { role: 'super-admin', roles: ['super-admin'], status: 'active' };

/** Today's data: three slug brands, references by slug, and the letterhead in settings. */
async function seedLegacy(): Promise<void> {
  await applyOldValidators();
  // Production has none of the new brand indexes yet — Mongoose may have built
  // them on the empty test collection, so they go before the old rows arrive.
  await db().collection(BRANDS_COLLECTION).dropIndexes();

  await db()
    .collection(BRANDS_COLLECTION)
    .insertMany([
      { _id: 'plastago', label: 'PlastaGo', active: true, abn: null, tradingName: null },
      { _id: 'easylift', label: 'EasyLift', active: true, abn: null, tradingName: null },
      { _id: 'brickgo', label: 'BrickGo', active: false, abn: null, tradingName: null },
    ] as unknown as mongoose.mongo.OptionalId<mongoose.mongo.Document>[]);

  await db()
    .collection(SETTINGS_COLLECTION)
    .insertOne({
      _id: SETTINGS_SINGLETON_ID as unknown as mongoose.Types.ObjectId,
      splitAdditionalCharges: true,
      defaultPaymentTermsDays: 14,
      invoiceNumberPrefix: 'PGA',
      logoKey: 'plastago/settings/singleton/logo/a.png',
      companyName: 'Plasta-Go Pty Ltd',
      companyAbn: '22 669 797 915',
      companyAddress: '1 Recycling Way, Smithfield NSW 2164',
      companyPhone: '1300 395 438',
      companyEmail: 'accounts@plastago.com.au',
      termsText: 'Payment due within 14 days.',
      footerText: 'PlastaGo Pty Ltd',
      bankBsb: '062-000',
      bankAccount: '12345678',
      bankAccountName: 'Plasta-Go Pty Ltd',
      showGbcaBadge: true,
      certificateSignatureName: 'Matt Ryan',
    });

  await db()
    .collection(ACCOUNTS_COLLECTION)
    .insertMany([
      { code: 'CLA001', name: 'Clarendon Homes', brandId: 'plastago' },
      { code: 'LIF001', name: 'Lift Co', brandId: 'easylift' },
    ]);
  await db().collection(JOBS_COLLECTION).insertOne({ jobNumber: 61_300, brandId: 'plastago' });
  await db()
    .collection(INVOICES_COLLECTION)
    .insertOne({ invoiceNumber: 104_100, brandId: 'plastago' });
  await db()
    .collection(INVOICE_TEMPLATES_COLLECTION)
    .insertMany([
      { _id: 'pg-m2', name: 'PlastaGo', brandId: 'plastago' },
      { _id: 'el-m2', name: 'EasyLift', brandId: 'easylift' },
    ] as unknown as mongoose.mongo.OptionalId<mongoose.mongo.Document>[]);
  await db()
    .collection(USERS_COLLECTION)
    .insertMany([
      { ...STAFF, name: 'Matt', brandIds: ['plastago', 'easylift', 'brickgo'] },
      { ...STAFF, name: 'Driver', brandIds: [] },
    ]);
}

/**
 * Exactly what `index.ts` does on boot — `settleModelInit` included. Without
 * it the FIRST test raced Mongoose's own start-up index builds: MongoDB refused
 * the validator change mid-build, and the old validator then rejected the
 * migration's first new brand. Seen once in a full parallel run (3 Nov).
 */
async function boot() {
  await settleModelInit();
  await authRepository.ensureSchemaValidators();
  const result = await migrateBrands();
  await authRepository.createIndexes();
  return result;
}

describe('migrating a database that still has slug brands', () => {
  it('turns every brand into a record with a Mongo id, keeping names and status', async ({
    skip,
  }) => {
    if (!reachable) skip();
    await seedLegacy();

    const result = await boot();

    expect(Object.keys(result.converted).sort()).toEqual(['brickgo', 'easylift', 'plastago']);
    // BrickGo is used by nothing here, so it goes; EasyLift has a customer and a template, so it stays.
    expect(result.removed).toEqual(['brickgo']);
    const brands = await db().collection(BRANDS_COLLECTION).find().toArray();
    expect(brands).toHaveLength(2);
    for (const brand of brands) expect(brand._id).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(brands.map((brand) => [brand.name, brand.active]).sort()).toEqual([
      ['EasyLift', true],
      ['PlastaGo', true],
    ]);

    // PlastaGo is the first trading brand in added order — what a new customer starts on.
    const first = await db()
      .collection(BRANDS_COLLECTION)
      .find({ active: true })
      .sort({ createdAt: 1, _id: 1 })
      .limit(1)
      .next();
    expect(first?.name).toBe('PlastaGo');
  });

  it('points every account, job, invoice, template and staff member at the new id', async ({
    skip,
  }) => {
    if (!reachable) skip();
    await seedLegacy();

    const { converted } = await boot();
    const plastago = new mongoose.Types.ObjectId(converted.plastago);
    const easylift = new mongoose.Types.ObjectId(converted.easylift);

    const clarendon = await db()
      .collection(ACCOUNTS_COLLECTION)
      .findOne({ name: 'Clarendon Homes' });
    const liftCo = await db().collection(ACCOUNTS_COLLECTION).findOne({ name: 'Lift Co' });
    expect(clarendon?.brandId).toEqual(plastago);
    expect(liftCo?.brandId).toEqual(easylift);
    expect((await db().collection(JOBS_COLLECTION).findOne())?.brandId).toEqual(plastago);
    expect((await db().collection(INVOICES_COLLECTION).findOne())?.brandId).toEqual(plastago);

    const templates = await db().collection(INVOICE_TEMPLATES_COLLECTION).find().toArray();
    expect(templates.find((t) => t._id === ('pg-m2' as unknown))?.brandId).toEqual(plastago);
    expect(templates.find((t) => t._id === ('el-m2' as unknown))?.brandId).toEqual(easylift);

    // BrickGo was removed (nothing used it), so it is unticked; the rest are ids.
    const matt = await db().collection(USERS_COLLECTION).findOne({ name: 'Matt' });
    expect(matt?.brandIds).toEqual([plastago, easylift]);

    // Nothing anywhere still names a brand by slug.
    for (const name of [
      ACCOUNTS_COLLECTION,
      JOBS_COLLECTION,
      INVOICES_COLLECTION,
      INVOICE_TEMPLATES_COLLECTION,
    ]) {
      expect(
        await db()
          .collection(name)
          .countDocuments({ brandId: { $type: 'string' } }),
      ).toBe(0);
    }
    expect(
      await db()
        .collection(USERS_COLLECTION)
        .countDocuments({ brandIds: { $type: 'string' } }),
    ).toBe(0);
  });

  it('moves the Settings letterhead onto PlastaGo and out of settings', async ({ skip }) => {
    if (!reachable) skip();
    await seedLegacy();

    const { converted, letterheadMoved } = await boot();

    expect(letterheadMoved).toBe(true);
    const plastago = await db()
      .collection(BRANDS_COLLECTION)
      .findOne({ _id: new mongoose.Types.ObjectId(converted.plastago) });
    expect(plastago).toMatchObject({
      companyName: 'Plasta-Go Pty Ltd',
      abn: '22669797915',
      address: '1 Recycling Way, Smithfield NSW 2164',
      phone: '1300 395 438',
      email: 'accounts@plastago.com.au',
      invoicePrefix: 'PGA',
      paymentTermsDays: 14,
      paymentTermsText: 'Payment due within 14 days.',
      footerText: 'PlastaGo Pty Ltd',
      bankAccountName: 'Plasta-Go Pty Ltd',
      bankBsb: '062-000',
      bankAccount: '12345678',
      logoKey: 'plastago/settings/singleton/logo/a.png',
      // The old tick printed TEXT; the brand's badge is an image nobody has uploaded yet.
      showGbcaBadge: false,
    });

    const settings = await db().collection(SETTINGS_COLLECTION).findOne();
    for (const moved of [
      'companyName',
      'companyAbn',
      'invoiceNumberPrefix',
      'defaultPaymentTermsDays',
      'bankBsb',
      'logoKey',
      'showGbcaBadge',
    ]) {
      expect(settings && moved in settings).toBe(false);
    }
    // What stays in settings, stays.
    expect(settings).toMatchObject({
      splitAdditionalCharges: true,
      certificateSignatureName: 'Matt Ryan',
    });
  });

  it('leaves the new validators and indexes in force', async ({ skip }) => {
    if (!reachable) skip();
    await seedLegacy();
    await boot();

    // A slug can no longer reach a staff member's brands…
    await expect(
      db()
        .collection(USERS_COLLECTION)
        .insertOne({ ...STAFF, name: 'Late', brandIds: ['plastago'] }),
    ).rejects.toMatchObject({ code: 121 });
    // …and two brands cannot share a name, whatever the case.
    await expect(
      db().collection(BRANDS_COLLECTION).insertOne({ name: 'plastago', active: true }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('does nothing on the next boot', async ({ skip }) => {
    if (!reachable) skip();
    await seedLegacy();
    const first = await boot();
    const before = await db().collection(BRANDS_COLLECTION).find().sort({ name: 1 }).toArray();

    const second = await boot();

    expect(second).toEqual({
      converted: {},
      references: {},
      removed: [],
      createdDefault: false,
      letterheadMoved: false,
    });
    const after = await db().collection(BRANDS_COLLECTION).find().sort({ name: 1 }).toArray();
    expect(after.map((brand) => String(brand._id))).toEqual(
      before.map((brand) => String(brand._id)),
    );
    expect(Object.keys(first.converted)).toHaveLength(3);
  });

  it('finishes a run that was interrupted after creating a brand', async ({ skip }) => {
    if (!reachable) skip();
    await seedLegacy();
    await authRepository.ensureSchemaValidators();
    // As if a previous run had created PlastaGo's new row, then died.
    const early = new mongoose.Types.ObjectId();
    await db()
      .collection(BRANDS_COLLECTION)
      .insertOne({ _id: early, name: 'PlastaGo', active: true });

    const { converted } = await boot();

    // The row already made is reused rather than a duplicate being minted.
    expect(converted.plastago).toBe(early.toHexString());
    expect(await db().collection(BRANDS_COLLECTION).countDocuments({ name: 'PlastaGo' })).toBe(1);
  });

  /*
   * The state production is expected to be in (2 Nov): EasyLift and BrickGo
   * were seeded but never traded, so nothing but a staff tick names them.
   */
  it('removes the old brands nothing uses, unticks them from staff, and keeps PlastaGo', async ({
    skip,
  }) => {
    if (!reachable) skip();
    await seedLegacy();
    await db().collection(ACCOUNTS_COLLECTION).deleteOne({ name: 'Lift Co' });
    await db()
      .collection(INVOICE_TEMPLATES_COLLECTION)
      .deleteOne({ _id: 'el-m2' as unknown as mongoose.Types.ObjectId });

    const { converted, removed } = await boot();

    expect(removed.sort()).toEqual(['brickgo', 'easylift']);
    const brands = await db().collection(BRANDS_COLLECTION).find().toArray();
    expect(brands.map((brand) => brand.name)).toEqual(['PlastaGo']);

    const plastago = new mongoose.Types.ObjectId(converted.plastago);
    const matt = await db().collection(USERS_COLLECTION).findOne({ name: 'Matt' });
    expect(matt?.brandIds).toEqual([plastago]);
    // The letterhead still landed on PlastaGo.
    expect(brands[0]).toMatchObject({ companyName: 'Plasta-Go Pty Ltd', invoicePrefix: 'PGA' });
  });
});

describe('a brand-new database', () => {
  it('starts with one PlastaGo brand, and a second boot adds nothing', async ({ skip }) => {
    if (!reachable) skip();

    const first = await boot();
    const second = await boot();

    expect(first.createdDefault).toBe(true);
    expect(second.createdDefault).toBe(false);
    const brands = await db().collection(BRANDS_COLLECTION).find().toArray();
    expect(brands.map((brand) => brand.name)).toEqual(['PlastaGo']);
  });
});

describe('the payment wording learning {days} (3 Nov)', () => {
  const settings = () => db().collection(SETTINGS_COLLECTION);
  const brands = () => db().collection(BRANDS_COLLECTION);
  const singleton = { _id: SETTINGS_SINGLETON_ID } as Record<string, unknown>;

  async function seed(text: string, days = 7) {
    await settings().insertOne({ ...singleton, slaBusinessDays: 5 });
    const { insertedId } = await brands().insertOne({
      name: 'PlastaGo',
      active: true,
      paymentTermsDays: days,
      paymentTermsText: text,
    });
    return insertedId;
  }

  it('turns the brand’s own number into {days}, once', async ({ skip }) => {
    if (!reachable) skip();
    const id = await seed('Payment due within 7 days of the invoice date. Disputes within 7 days.');

    expect(await migrateBrandTermsWording()).toBe(1);
    const brand = await brands().findOne({ _id: id });
    // Only the first mention — the payment terms — not every number in the text.
    expect(brand?.paymentTermsText).toBe(
      'Payment due within {days} days of the invoice date. Disputes within 7 days.',
    );
    expect(await settings().findOne(singleton)).toHaveProperty('brandTermsDaysTagAt');
  });

  it('never takes back a number the office types afterwards', async ({ skip }) => {
    if (!reachable) skip();
    const id = await seed('Payment due within 7 days.');
    await migrateBrandTermsWording();
    await brands().updateOne(
      { _id: id },
      { $set: { paymentTermsText: 'Payment due within 7 days.' } },
    );

    expect(await migrateBrandTermsWording()).toBe(0);
    expect((await brands().findOne({ _id: id }))?.paymentTermsText).toBe(
      'Payment due within 7 days.',
    );
  });

  it('leaves wording that does not name the brand’s days as it is', async ({ skip }) => {
    if (!reachable) skip();
    const id = await seed('Payment due within 14 days.', 7);

    expect(await migrateBrandTermsWording()).toBe(0);
    expect((await brands().findOne({ _id: id }))?.paymentTermsText).toBe(
      'Payment due within 14 days.',
    );
  });
});
