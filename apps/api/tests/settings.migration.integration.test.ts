import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { settleModelInit } from '../src/db/mongo.js';
import { ACCOUNTS_COLLECTION } from '../src/domains/accounts/account.model.js';
import { INVOICES_COLLECTION } from '../src/domains/invoices/invoice.model.js';
import { JOBS_COLLECTION } from '../src/domains/jobs/job.model.js';
import { migrateSettingsIds } from '../src/domains/settings/settings.migration.js';
import {
  ADDITIONAL_SERVICES_COLLECTION,
  INVOICE_TEMPLATES_COLLECTION,
  RATE_CARDS_COLLECTION,
  ZONE_RATES_COLLECTION,
} from '../src/domains/settings/settings.model.js';
import { settingsRepository } from '../src/domains/settings/settings.repository.js';

/**
 * Rate cards, invoice templates and extra services → Mongo ids (5 Nov), on a
 * real database: the boot step, and pricing on the data it leaves behind.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_settings_id_migration_test';

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    await settleModelInit();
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

const COLLECTIONS = [
  RATE_CARDS_COLLECTION,
  ZONE_RATES_COLLECTION,
  INVOICE_TEMPLATES_COLLECTION,
  ADDITIONAL_SERVICES_COLLECTION,
  ACCOUNTS_COLLECTION,
  INVOICES_COLLECTION,
  JOBS_COLLECTION,
];

beforeEach(async () => {
  if (!reachable) return;
  for (const name of COLLECTIONS) await col(name).deleteMany({});
});

const col = (name: string) => mongoose.connection.db!.collection(name);
const decimal = (value: string) => mongoose.Types.Decimal128.fromString(value);
const SYDNEY = new mongoose.Types.ObjectId();

/** The shape the database had before 5 Nov: slugs as ids, and links by slug. */
async function legacyData() {
  await col(RATE_CARDS_COLLECTION).insertMany([
    { _id: 'tier-1' as never, label: 'Tier 1', effectiveFrom: new Date('2026-01-01'), effectiveTo: null },
    { _id: 'default' as never, label: 'Default Customer Rates', effectiveFrom: new Date('2026-01-01'), effectiveTo: null },
  ]);
  await col(ZONE_RATES_COLLECTION).insertMany(
    ['tier-1', 'default'].map((card) => ({
      rateCardId: card,
      zoneId: SYDNEY,
      serviceCharge: decimal(card === 'tier-1' ? '200.00' : '220.00'),
      ratePerM2: decimal('0.16'),
      effectiveFrom: new Date('2026-01-01'),
      effectiveTo: null,
    })),
  );
  await col(INVOICE_TEMPLATES_COLLECTION).insertOne({
    _id: 'pg-m2' as never,
    name: 'PlastaGo Recycling Invoice (m²)',
    brandId: new mongoose.Types.ObjectId(),
    showsWeight: false,
    layout: 'standard',
    accentColour: '#1a4d3a',
  });
  await col(ADDITIONAL_SERVICES_COLLECTION).insertOne({
    _id: 'futile-pickup' as never,
    label: 'Futile pickup',
    kind: 'fixed',
    value: decimal('120.00'),
    requiresApproval: true,
    driverRaisable: true,
    systemGenerated: false,
  });
  await col(ACCOUNTS_COLLECTION).insertMany([
    { code: 'CLA001', rateCardId: 'tier-1', invoiceTemplateId: 'pg-m2' },
    { code: 'OLD001', rateCardId: 'a-card-long-gone', invoiceTemplateId: 'a-template-long-gone' },
  ]);
  await col(INVOICES_COLLECTION).insertOne({ invoiceNumber: 1, templateId: 'pg-m2' });
  await col(JOBS_COLLECTION).insertMany([
    { jobNumber: 1, appliedRate: { rateCardId: 'tier-1', rateCardLabel: 'Tier 1' } },
    { jobNumber: 2, appliedRate: { rateCardId: 'a-card-long-gone', rateCardLabel: 'Gone' } },
  ]);
}

describe('converting slug ids to Mongo ids', () => {
  it('gives every card, template and service an ObjectId and moves every link', async ({ skip }) => {
    if (!reachable) skip();
    await legacyData();

    const result = await migrateSettingsIds();

    const cards = await col(RATE_CARDS_COLLECTION).find().toArray();
    expect(cards.every((card) => card._id instanceof mongoose.Types.ObjectId)).toBe(true);
    expect(cards.map((card) => [card.label, card.isDefault]).sort()).toEqual([
      ['Default Customer Rates', true],
      ['Tier 1', false],
    ]);
    const tier1 = cards.find((card) => card.label === 'Tier 1')!._id;
    const fallback = cards.find((card) => card.isDefault)!._id;

    expect(
      (await col(ZONE_RATES_COLLECTION).find().toArray()).map((row) => row.rateCardId).sort(),
    ).toEqual([tier1, fallback].sort());

    const template = (await col(INVOICE_TEMPLATES_COLLECTION).findOne())!;
    expect(template._id).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(template.name).toBe('PlastaGo Recycling Invoice (m²)');

    const accounts = await col(ACCOUNTS_COLLECTION).find().sort({ code: 1 }).toArray();
    expect(accounts[0]).toMatchObject({ code: 'CLA001', rateCardId: tier1, invoiceTemplateId: template._id });
    // A vanished card → the default card (how it was already priced);
    // a vanished template → null (follow the brand, as it already did).
    expect(accounts[1]).toMatchObject({ code: 'OLD001', rateCardId: fallback, invoiceTemplateId: null });

    expect((await col(INVOICES_COLLECTION).findOne())?.templateId).toEqual(template._id);

    const jobs = await col(JOBS_COLLECTION).find().sort({ jobNumber: 1 }).toArray();
    expect(jobs[0]?.appliedRate.rateCardId).toEqual(tier1);
    // History naming a vanished card keeps the slug beside it, and loses the link.
    expect(jobs[1]?.appliedRate).toEqual({ rateCardLabel: 'Gone', formerRateCardSlug: 'a-card-long-gone' });

    const service = (await col(ADDITIONAL_SERVICES_COLLECTION).findOne())!;
    expect(service._id).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(service.code).toBe('futile-pickup');

    expect(result.dangling).toEqual({
      'accounts.rateCardId': 1,
      'accounts.invoiceTemplateId': 1,
      'jobs.appliedRate.rateCardId': 1,
    });
  });

  it('prices from the converted data, including the fallback to the default card', async ({ skip }) => {
    if (!reachable) skip();
    await legacyData();
    await migrateSettingsIds();

    const tier1 = (await settingsRepository.findRateCardByLabel('tier 1'))!.id;
    const own = await settingsRepository.resolveRate(tier1, SYDNEY.toHexString(), '2026-03-01');
    expect(own).toMatchObject({ rateCardId: tier1, label: 'Tier 1', serviceCharge: '200.00' });

    // A card with no rate for the zone falls back to the default card, by its flag.
    const metricon = await settingsRepository.createRateCard({
      label: 'Metricon',
      effectiveFrom: '2026-01-01',
      zones: [],
    });
    const fallback = await settingsRepository.resolveRate(metricon, SYDNEY.toHexString(), '2026-03-01');
    expect(fallback).toMatchObject({ label: 'Default Customer Rates', serviceCharge: '220.00' });

    expect(await settingsRepository.findAdditionalService('futile-pickup')).toMatchObject({
      code: 'futile-pickup',
      value: '120.00',
    });
  });

  it('changes nothing the second time', async ({ skip }) => {
    if (!reachable) skip();
    await legacyData();
    await migrateSettingsIds();
    const before = await col(RATE_CARDS_COLLECTION).find().sort({ label: 1 }).toArray();

    expect(await migrateSettingsIds()).toEqual({
      rateCards: {},
      templates: {},
      services: 0,
      references: {},
      dangling: {},
    });
    expect(await col(RATE_CARDS_COLLECTION).find().sort({ label: 1 }).toArray()).toEqual(before);
  });
});
