import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  migrateAccountsToOwnBrand,
  migrateCertificateDelivery,
} from '../src/domains/accounts/account.migration.js';
import { ACCOUNTS_COLLECTION } from '../src/domains/accounts/account.model.js';

/**
 * Certificate delivery (Matt, 2 Nov) on a real database: each customer's one
 * certificate email becomes a list, and every customer is marked "emailed" —
 * which is what every certificate customer was until now. Runs on every boot.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_account_migration_test';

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
  await mongoose.connection.db!.collection(ACCOUNTS_COLLECTION).deleteMany({});
});

const accounts = () => mongoose.connection.db!.collection(ACCOUNTS_COLLECTION);

describe('migrating certificate delivery', () => {
  it('turns the one address into a list, and marks everyone as emailed', async ({ skip }) => {
    if (!reachable) skip();
    const { insertedIds } = await accounts().insertMany([
      { code: 'CLA001', certificateEmail: ' ESG@Clarendon.com.au ', receivesCertificates: true },
      { code: 'WIS001', certificateEmail: null, receivesCertificates: false },
      { code: 'NEW001', certificateEmail: '' },
    ]);

    const result = await migrateCertificateDelivery();

    expect(result).toEqual({ emails: 3, delivery: 3 });
    const [clarendon, wisdom, fresh] = await Promise.all(
      [0, 1, 2].map((i) => accounts().findOne({ _id: insertedIds[i] })),
    );
    expect(clarendon).toMatchObject({ certificateEmails: ['esg@clarendon.com.au'], certificateDelivery: 'email' });
    expect(wisdom).toMatchObject({ certificateEmails: [], certificateDelivery: 'email' });
    expect(fresh?.certificateEmails).toEqual([]);
    expect(clarendon).not.toHaveProperty('certificateEmail');
  });

  it('leaves an account already on the new shape exactly as it is', async ({ skip }) => {
    if (!reachable) skip();
    const { insertedId } = await accounts().insertOne({
      code: 'POR001',
      certificateEmails: ['a@b.com.au', 'c@d.com.au'],
      certificateDelivery: 'portal',
    });

    expect(await migrateCertificateDelivery()).toEqual({ emails: 0, delivery: 0 });
    expect(await accounts().findOne({ _id: insertedId })).toMatchObject({
      certificateEmails: ['a@b.com.au', 'c@d.com.au'],
      certificateDelivery: 'portal',
    });
  });

  it('does nothing the second time', async ({ skip }) => {
    if (!reachable) skip();
    await accounts().insertOne({ code: 'CLA001', certificateEmail: 'esg@clarendon.com.au' });

    await migrateCertificateDelivery();
    expect(await migrateCertificateDelivery()).toEqual({ emails: 0, delivery: 0 });
  });
});

/*
 * Matt, 6 Nov: the freight item decides the brand, so the customer's brand is
 * hidden — and every customer is moved, once, onto the business's own brand.
 */
describe('moving customers to the business’s own brand (once)', () => {
  const brands = () => mongoose.connection.db!.collection('brands');
  const settings = () => mongoose.connection.db!.collection('settings');
  const jobs = () => mongoose.connection.db!.collection('jobs');

  it('moves every customer to the first trading brand, leaves their jobs alone, and never runs twice', async ({
    skip,
  }) => {
    if (!reachable) skip();
    await brands().deleteMany({});
    await settings().deleteMany({});
    await jobs().deleteMany({});
    const own = new mongoose.Types.ObjectId();
    const other = new mongoose.Types.ObjectId();
    const retired = new mongoose.Types.ObjectId();
    await brands().insertMany([
      { _id: retired, name: 'EasyLift', active: false, createdAt: new Date('2024-01-01') },
      { _id: own, name: 'PlastaGo', active: true, createdAt: new Date('2025-01-01') },
      { _id: other, name: 'BrickGo', active: true, createdAt: new Date('2026-11-01') },
    ]);
    await settings().insertOne({ _id: 'singleton' } as never);
    const { insertedIds } = await accounts().insertMany([
      { code: 'PLA001', brandId: own },
      { code: 'BRI001', brandId: other },
      { code: 'EAS001', brandId: retired },
    ]);
    const { insertedId: jobId } = await jobs().insertOne({ accountId: insertedIds[1], brandId: other });

    expect(await migrateAccountsToOwnBrand()).toBe(2);
    for (const i of [0, 1, 2]) {
      expect(String((await accounts().findOne({ _id: insertedIds[i] }))?.brandId)).toBe(String(own));
    }
    // The job keeps the brand it was booked under.
    expect(String((await jobs().findOne({ _id: jobId }))?.brandId)).toBe(String(other));

    // A later customer on another brand is not moved by a later boot.
    await accounts().insertOne({ code: 'BRI002', brandId: other });
    expect(await migrateAccountsToOwnBrand()).toBe(0);
    expect(String((await accounts().findOne({ code: 'BRI002' }))?.brandId)).toBe(String(other));
  });
});
