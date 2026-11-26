import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  accountRepository,
  type CreateAccountInput,
  type UpdateAccountInput,
} from '../src/domains/accounts/account.repository.js';
import { AccountModel, ContactModel } from '../src/domains/accounts/account.model.js';
import { ZONE } from './helpers/fake-settings.js';

/**
 * What a customer's certificates show (Matt, 16 Nov: "There needs to be 2
 * different types of recycling certificates: m² & kg / kg only"), chosen on the
 * customer since 24 Nov — on a real database.
 *
 * ── What these protect ───────────────────────────────────────────────────
 *  • The choice made on Create customer is stored and read back.
 *  • Edit details changes it; a save that leaves it out keeps it.
 *  • A customer saved before the choice existed reads as m² and kg, which is
 *    what every certificate printed until then.
 */
const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_account_certificate_type_test';

let reachable = false;
let codeNumber = 0;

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
  await AccountModel.deleteMany({});
  await ContactModel.deleteMany({});
});

const OFFICE_SCOPE = { accountId: null };

async function createCustomer(overrides: Partial<CreateAccountInput> = {}): Promise<string> {
  codeNumber += 1;
  const created = await accountRepository.create({
    code: `CER${String(codeNumber).padStart(3, '0')}`,
    name: 'Clarendon Homes Pty Ltd',
    accountType: 'builder',
    brandId: new mongoose.Types.ObjectId().toHexString(),
    rateCardId: new mongoose.Types.ObjectId().toHexString(),
    poPolicy: 'not-required',
    captureMode: 'area-and-weight',
    abn: '12345678901',
    paymentTermsDays: 30,
    primaryZoneId: ZONE.sydney,
    notes: '',
    contact: null,
    receivesCertificates: true,
    certificateDelivery: 'email',
    certificateEmails: ['esg@clarendon.com.au'],
    certificateType: 'm2-and-kg',
    termsRequired: false,
    ...overrides,
  });
  return created.id;
}

const details: UpdateAccountInput = {
  name: 'Clarendon Homes Pty Ltd',
  tradingName: null,
  abn: '12345678901',
  addressLine: null,
  suburb: null,
  postcode: null,
  certificateEmails: ['esg@clarendon.com.au'],
  notes: '',
  contact: null,
};

describe('what a customer’s certificates show (16 Nov, on the customer since 24 Nov)', () => {
  it('stores the choice made when the customer is created', async ({ skip }) => {
    if (!reachable) skip();
    const id = await createCustomer({ certificateType: 'kg-only' });

    const account = await accountRepository.findById(id, OFFICE_SCOPE);

    expect(account?.certificateType).toBe('kg-only');
  });

  it('changes it on Edit details, and keeps it when a save leaves it out', async ({ skip }) => {
    if (!reachable) skip();
    const id = await createCustomer();

    await accountRepository.update(id, { ...details, certificateType: 'kg-only' });
    expect((await accountRepository.findById(id, OFFICE_SCOPE))?.certificateType).toBe('kg-only');

    await accountRepository.update(id, details);
    expect((await accountRepository.findById(id, OFFICE_SCOPE))?.certificateType).toBe('kg-only');
  });

  it('reads a customer from before the choice existed as m² and kg', async ({ skip }) => {
    if (!reachable) skip();
    const id = await createCustomer();
    await AccountModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(id) },
      { $unset: { certificateType: '' } },
    );

    const account = await accountRepository.findById(id, OFFICE_SCOPE);

    expect(account?.certificateType).toBe('m2-and-kg');
  });

  it('refuses a value that is neither', async ({ skip }) => {
    if (!reachable) skip();

    await expect(
      createCustomer({
        certificateType: 'tonnes' as unknown as CreateAccountInput['certificateType'],
      }),
    ).rejects.toThrow();
  });
});
