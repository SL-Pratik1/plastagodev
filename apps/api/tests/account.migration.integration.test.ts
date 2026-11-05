import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrateCertificateDelivery } from '../src/domains/accounts/account.migration.js';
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
