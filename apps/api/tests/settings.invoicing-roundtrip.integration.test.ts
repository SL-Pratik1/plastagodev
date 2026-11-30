import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { BrandWrite } from '@plastago/shared';
import { BrandModel } from '../src/domains/brands/brand.model.js';
import { brandRepository } from '../src/domains/brands/brand.repository.js';
import { SETTINGS_SINGLETON_ID, SettingsModel } from '../src/domains/settings/settings.model.js';
import { settingsRepository } from '../src/domains/settings/settings.repository.js';

/**
 * Saving the invoicing block and a brand, and reading back what was saved.
 *
 * ── Why this has to be an integration test ────────────────────────────────
 * ⚠️ It exists for a bug a fake could not have caught, and did not.
 *
 * `saveInvoicing` once wrote a hand-written `$set` that had drifted from the
 * contract: seven fields were missing, so an administrator who had just typed
 * their ABN watched it silently revert, and no invoice could carry one. The
 * in-memory fake stored whatever it was handed, so every service test passed.
 *
 * Since 2 Nov the letterhead lives on the BRAND, so the brand write is the one
 * that has to be proved here: a fake proves the SERVICE's rules, and only a
 * database proves the repository actually persists them.
 *
 * Skips itself when Mongo is unreachable, so the suite still runs on a machine
 * without one.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_invoicing_roundtrip_test';

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    reachable = true;
    await BrandModel.syncIndexes();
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
  await SettingsModel.deleteMany({});
  await BrandModel.deleteMany({});
  await SettingsModel.create({ _id: SETTINGS_SINGLETON_ID, assumedCostPerJob: '120.00' });
});

const FULL_BRAND: BrandWrite = {
  name: 'PlastaGo',
  companyName: 'Plasta-Go Pty Ltd',
  abn: '51824753556',
  address: '1 Recycling Way, Smithfield NSW 2164',
  phone: '02 9111 2222',
  email: 'accounts@plastago.com.au',
  colour: '#1a4d3a',
  invoicePrefix: 'PGE',
  paymentTermsDays: 30,
  paymentTermsText: 'Payment due within 30 days.',
  footerText: 'Thank you for recycling with us.',
  bankAccountName: 'Plasta-Go Pty Ltd',
  bankBsb: '062-000',
  bankAccount: '12345678',
  showGbcaBadge: false,
  certificateOutcomeText: '',
};

describe('the invoicing block', () => {
  it('persists the workflow switch and the certificate signer', async ({ skip }) => {
    if (!reachable) skip();

    await settingsRepository.saveInvoicing({
      templates: [],
      splitAdditionalCharges: false,
      certificateSignatureName: 'Matt Ryan',
      certificateSignatureTitle: 'Director',
      certificateSignatureKey: '',
    });

    const { invoicing } = await settingsRepository.get();
    expect(invoicing).toMatchObject({
      splitAdditionalCharges: false,
      certificateSignatureName: 'Matt Ryan',
      certificateSignatureTitle: 'Director',
    });
  });
});

describe('a brand', () => {
  it('persists every field the contract carries, and reads them back', async ({ skip }) => {
    if (!reachable) skip();

    const id = await brandRepository.create(FULL_BRAND, null);
    const stored = await brandRepository.get(id);

    // Every field, compared one by one so a missing one names itself.
    for (const [field, value] of Object.entries(FULL_BRAND)) {
      expect({ field, value: stored?.[field as keyof BrandWrite] }).toEqual({ field, value });
    }
    expect(stored).toMatchObject({ active: true, logoUrl: null, gbcaBadgeUrl: null });
  });

  it('round-trips an edit, and the edit never touches the images', async ({ skip }) => {
    if (!reachable) skip();

    const id = await brandRepository.create(FULL_BRAND, null);
    await brandRepository.setLogoKey(id, 'plastago/brands/x/logo/1.png');

    await brandRepository.update(id, { ...FULL_BRAND, phone: '1300 395 438' }, null);

    const letterhead = await brandRepository.findLetterhead(id);
    expect(letterhead?.phone).toBe('1300 395 438');
    expect(letterhead?.logoKey).toBe('plastago/brands/x/logo/1.png');
  });

  it('refuses a second brand with the same name or prefix, whatever the case', async ({ skip }) => {
    if (!reachable) skip();

    await brandRepository.create(FULL_BRAND, null);

    // The unique indexes are the backstop for a race the service's own check cannot see.
    await expect(
      brandRepository.create({ ...FULL_BRAND, name: 'plastago', invoicePrefix: 'XYZ' }, null),
    ).rejects.toMatchObject({ code: 11000 });
    await expect(
      brandRepository.create({ ...FULL_BRAND, name: 'EasyLift', invoicePrefix: 'pge' }, null),
    ).rejects.toMatchObject({ code: 11000 });

    // Any number of brands may print bare numbers.
    await brandRepository.create({ ...FULL_BRAND, name: 'EasyLift', invoicePrefix: '' }, null);
    await brandRepository.create({ ...FULL_BRAND, name: 'BrickGo', invoicePrefix: '' }, null);
    expect(await BrandModel.countDocuments()).toBe(3);
  });

  it('switches the badge off when its image is cleared', async ({ skip }) => {
    if (!reachable) skip();

    const id = await brandRepository.create(FULL_BRAND, null);
    await brandRepository.setGbcaBadgeKey(id, 'plastago/brands/x/gbca-badge/1.png');
    await brandRepository.update(id, { ...FULL_BRAND, showGbcaBadge: true }, null);

    await brandRepository.setGbcaBadgeKey(id, '');

    expect(await brandRepository.findLetterhead(id)).toMatchObject({
      gbcaBadgeKey: '',
      showGbcaBadge: false,
    });
  });
});
