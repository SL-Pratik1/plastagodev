import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  accountRepository,
  type CreateAccountInput,
} from '../src/domains/accounts/account.repository.js';
import { AccountModel, ContactModel } from '../src/domains/accounts/account.model.js';
import { PickupReportSettingModel } from '../src/domains/reports/pickup-report-email.model.js';
import { pickupReportRepository } from '../src/domains/reports/pickup-report-email.repository.js';
import { ZONE } from './helpers/fake-settings.js';

/**
 * A new customer's monthly pickup report starts ON (25 Nov), on a real database.
 *
 * ── What these protect ───────────────────────────────────────────────────
 *  • Creating a customer — either door, both run `accountRepository.create` —
 *    writes its report setting turned on, with no typed address, so the
 *    report follows the Accounts contact.
 *  • It is written with or without an Accounts contact.
 */
const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_pickup_report_default_test';

let reachable = false;
let codeNumber = 0;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    await PickupReportSettingModel.syncIndexes();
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
  await PickupReportSettingModel.deleteMany({});
});

async function createCustomer(overrides: Partial<CreateAccountInput> = {}): Promise<string> {
  codeNumber += 1;
  const created = await accountRepository.create({
    code: `PRD${String(codeNumber).padStart(3, '0')}`,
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
    receivesCertificates: false,
    certificateDelivery: 'email',
    certificateEmails: [],
    certificateType: 'm2-and-kg',
    termsRequired: false,
    ...overrides,
  });
  return created.id;
}

describe('a new customer’s monthly pickup report (25 Nov)', () => {
  it('starts on, with no typed address, when there is an Accounts contact', async ({ skip }) => {
    if (!reachable) skip();
    const id = await createCustomer({
      contact: { name: 'Accounts Ann', email: 'ap@clarendon.com.au' },
    });

    expect(await pickupReportRepository.findSetting(id)).toEqual({
      accountId: id,
      enabled: true,
      emails: [],
      freightItemIds: [],
    });
  });

  it('starts on even with no contact — the card warns until an email is added', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const id = await createCustomer();

    expect((await pickupReportRepository.findSetting(id))?.enabled).toBe(true);
    expect(await pickupReportRepository.enabledSettings()).toHaveLength(1);
  });
});
