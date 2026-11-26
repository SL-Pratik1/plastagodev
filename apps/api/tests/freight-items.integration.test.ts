import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { settleModelInit } from '../src/db/mongo.js';
import {
  migrateFreightItems,
  seedFreightItemIds,
} from '../src/domains/freight-items/freight-item.migration.js';
import { FREIGHT_ITEMS_COLLECTION } from '../src/domains/freight-items/freight-item.model.js';
import { JOBS_COLLECTION } from '../src/domains/jobs/job.model.js';
import {
  FREIGHT_ITEM_PRICES_COLLECTION,
  ZONE_RATES_COLLECTION,
  ZoneModel,
} from '../src/domains/settings/settings.model.js';
import { settingsRepository } from '../src/domains/settings/settings.repository.js';

/**
 * Freight items on a real database (Matt, 2 Nov): the boot migration that
 * turns the five fixed values into records, and the prices that hang off each
 * rate row. Mongo is what decides whether an update matched, so this cannot be
 * proved against a fake.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_freight_items_test';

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

beforeEach(async () => {
  if (!reachable) return;
  for (const name of [
    FREIGHT_ITEMS_COLLECTION,
    FREIGHT_ITEM_PRICES_COLLECTION,
    JOBS_COLLECTION,
    ZONE_RATES_COLLECTION,
    'zones',
    'ratecards',
    'brands',
  ]) {
    await mongoose.connection.db!.collection(name).deleteMany({});
  }
});

const col = (name: string) => mongoose.connection.db!.collection(name);
const decimal = (value: string) => mongoose.Types.Decimal128.fromString(value);

describe('migrating the five fixed freight items', () => {
  it('makes the items, points every job at one and moves the hook-bin prices', async ({ skip }) => {
    if (!reachable) skip();
    const { insertedIds: jobIds } = await col(JOBS_COLLECTION).insertMany([
      { jobNumber: 1, freightItem: 'plasterboard-bagged' },
      { jobNumber: 2, freightItem: 'plasterboard-hand-load' },
      { jobNumber: 3, freightItem: 'hook-bin-5' },
    ]);
    const { insertedId: rowId } = await col(ZONE_RATES_COLLECTION).insertOne({
      rateCardId: '6a0000000000000000000def',
      zoneId: new mongoose.Types.ObjectId(),
      serviceCharge: decimal('220.00'),
      ratePerM2: decimal('0.16'),
      hookBin5: decimal('350.00'),
      hookBin10: null,
      hookBin15: decimal('0.00'),
      effectiveFrom: new Date('2026-01-01'),
      effectiveTo: null,
    });

    const result = await migrateFreightItems();

    // A fresh install: all five made. Two prices: the $0.00 one is carried as typed.
    // No brand exists in this database, so nothing could be branded yet.
    expect(result).toEqual({ items: 5, jobs: 3, prices: 2, brands: 0 });

    const items = await col(FREIGHT_ITEMS_COLLECTION).find().sort({ displayOrder: 1 }).toArray();
    expect(items.map((item) => [item.name, item.pricing, item.role])).toEqual([
      ['Plasterboard — bagged', 'plasterboard-rate', 'bagged'],
      ['Plasterboard — hand load', 'plasterboard-rate', 'hand-load'],
      ['Hook bin 5 m³', 'set-price', null],
      ['Hook bin 10 m³', 'set-price', null],
      ['Hook bin 15 m³', 'set-price', null],
    ]);
    const idOf = (name: string) => items.find((item) => item.name === name)!._id.toHexString();

    const jobs = await col(JOBS_COLLECTION).find({ _id: { $in: Object.values(jobIds) } }).sort({ jobNumber: 1 }).toArray();
    expect(jobs.map((job) => (job.freightItemId as mongoose.Types.ObjectId).toHexString())).toEqual([
      idOf('Plasterboard — bagged'),
      idOf('Plasterboard — hand load'),
      idOf('Hook bin 5 m³'),
    ]);
    expect(jobs.every((job) => !('freightItem' in job))).toBe(true);

    const prices = await col(FREIGHT_ITEM_PRICES_COLLECTION).find({ zoneRateId: rowId }).toArray();
    expect(
      prices
        .map((price) => [price.freightItemId.toHexString(), price.price.toString()])
        .sort(),
    ).toEqual([
      [idOf('Hook bin 15 m³'), '0.00'],
      [idOf('Hook bin 5 m³'), '350.00'],
    ].sort());
    const row = await col(ZONE_RATES_COLLECTION).findOne({ _id: rowId });
    expect(row).not.toHaveProperty('hookBin5');
    expect(row).not.toHaveProperty('hookBin10');
    expect(row).not.toHaveProperty('hookBin15');
  });

  it('does nothing the second time', async ({ skip }) => {
    if (!reachable) skip();
    await col(JOBS_COLLECTION).insertOne({ jobNumber: 1, freightItem: 'hook-bin-10' });

    await migrateFreightItems();
    expect(await migrateFreightItems()).toEqual({ items: 0, jobs: 0, prices: 0, brands: 0 });
    expect(await col(FREIGHT_ITEMS_COLLECTION).countDocuments()).toBe(5);
  });

  it('reuses an item the office renamed, and never brings back hook bins nobody uses', async ({ skip }) => {
    if (!reachable) skip();
    const { insertedId: bagged } = await col(FREIGHT_ITEMS_COLLECTION).insertOne({
      name: 'Bagged plasterboard',
      pricing: 'plasterboard-rate',
      role: 'bagged',
      archived: false,
      displayOrder: 0,
    });
    await col(FREIGHT_ITEMS_COLLECTION).insertOne({
      name: 'Hand load',
      pricing: 'plasterboard-rate',
      role: 'hand-load',
      archived: false,
      displayOrder: 1,
    });
    await col(JOBS_COLLECTION).insertOne({ jobNumber: 7, freightItem: 'plasterboard-bagged' });

    const result = await migrateFreightItems();

    expect(result).toEqual({ items: 0, jobs: 1, prices: 0, brands: 0 });
    expect(await col(FREIGHT_ITEMS_COLLECTION).countDocuments()).toBe(2);
    const job = await col(JOBS_COLLECTION).findOne({ jobNumber: 7 });
    expect((job?.freightItemId as mongoose.Types.ObjectId).equals(bagged)).toBe(true);
  });

  it('gives scripts all five ids, made where missing and reused after', async ({ skip }) => {
    if (!reachable) skip();
    const first = await seedFreightItemIds();
    const second = await seedFreightItemIds();

    expect(Object.keys(first)).toHaveLength(5);
    expect(second).toEqual(first);
    expect(await col(FREIGHT_ITEMS_COLLECTION).countDocuments()).toBe(5);
  });

  /* Matt, 6 Nov: the freight item decides the brand. Items start on the business's own. */
  it('gives every item without a brand the FIRST trading brand, and never undoes a choice', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const older = new mongoose.Types.ObjectId();
    const archived = new mongoose.Types.ObjectId();
    const brickgo = new mongoose.Types.ObjectId();
    await col('brands').insertMany([
      { _id: archived, name: 'EasyLift', active: false, createdAt: new Date('2024-01-01') },
      { _id: older, name: 'PlastaGo', active: true, createdAt: new Date('2025-01-01') },
      { _id: brickgo, name: 'BrickGo', active: true, createdAt: new Date('2026-11-01') },
    ]);
    await migrateFreightItems();
    const bricks = await col(FREIGHT_ITEMS_COLLECTION).insertOne({ name: 'Bricks', brandId: brickgo });

    const second = await migrateFreightItems();

    const rows = await col(FREIGHT_ITEMS_COLLECTION).find({}).toArray();
    // The five made above went to PlastaGo — the oldest TRADING brand, not the archived one.
    expect(rows.filter((row) => String(row.brandId) === String(older))).toHaveLength(5);
    expect(String((await col(FREIGHT_ITEMS_COLLECTION).findOne({ _id: bricks.insertedId }))?.brandId)).toBe(
      String(brickgo),
    );
    expect(second.brands).toBe(0);
  });
});

describe('set-price item prices on a rate card', () => {
  async function zone(label: string, displayOrder: number): Promise<string> {
    const created = await ZoneModel.create({ slug: label.toLowerCase(), label, displayOrder, archived: false });
    return created._id.toHexString();
  }

  it('are written with a schedule, priced from it, shown on it, and removed with it', async ({ skip }) => {
    if (!reachable) skip();
    const ids = await seedFreightItemIds();
    const sydney = await zone('Sydney', 0);
    // The card's id is minted by Mongo (5 Nov) — read it back rather than naming it.
    const qaCard = await settingsRepository.createRateCard({
      label: 'QA card',
      effectiveFrom: '2026-01-01',
      zones: [
        {
          zoneId: sydney,
          serviceCharge: '220.00',
          ratePerM2: '0.16',
          weightChargeKind: 'per-m2',
          fixedWeightCharge: null,
          itemPrices: [{ freightItemId: ids['hook-bin-10'], price: '420.00' }],
          itemRates: [],
        },
      ],
    });

    const rate = await settingsRepository.resolveRate(qaCard, sydney, '2026-03-01');
    expect(rate).not.toBeNull();
    expect(await settingsRepository.itemPrice(rate!.zoneRateId, ids['hook-bin-10'])).toBe('420.00');
    expect(await settingsRepository.itemPrice(rate!.zoneRateId, ids['hook-bin-5'])).toBeNull();

    const settings = await settingsRepository.get();
    expect(settings.pricing.freightItems).toHaveLength(5);
    const card = settings.pricing.rateCards.find((candidate) => candidate.id === qaCard);
    expect(card?.schedules[0]?.zones[0]?.itemPrices).toEqual([
      { freightItemId: ids['hook-bin-10'], price: '420.00' },
    ]);

    // A later schedule without the item: it is not offered from then on, and
    // the earlier schedule keeps its price for jobs dated inside it.
    await settingsRepository.issueSchedule(qaCard, '2026-06-01', [
      { zoneId: sydney, serviceCharge: '230.00', ratePerM2: '0.17', weightChargeKind: 'per-m2', fixedWeightCharge: null, itemPrices: [], itemRates: [] },
    ]);
    const later = await settingsRepository.resolveRate(qaCard, sydney, '2026-07-01');
    expect(await settingsRepository.itemPrice(later!.zoneRateId, ids['hook-bin-10'])).toBeNull();
    const earlier = await settingsRepository.resolveRate(qaCard, sydney, '2026-03-01');
    expect(await settingsRepository.itemPrice(earlier!.zoneRateId, ids['hook-bin-10'])).toBe('420.00');

    await settingsRepository.deleteRateCard(qaCard);
    expect(await col(FREIGHT_ITEM_PRICES_COLLECTION).countDocuments()).toBe(0);
  });

  it('come across when a new zone copies another zone’s rates', async ({ skip }) => {
    if (!reachable) skip();
    const ids = await seedFreightItemIds();
    const sydney = await zone('Sydney', 0);
    // The card's id is minted by Mongo (5 Nov) — read it back rather than naming it.
    const qaCard = await settingsRepository.createRateCard({
      label: 'QA card',
      effectiveFrom: '2026-01-01',
      zones: [
        {
          zoneId: sydney,
          serviceCharge: '220.00',
          ratePerM2: '0.16',
          weightChargeKind: 'per-m2',
          fixedWeightCharge: null,
          itemPrices: [{ freightItemId: ids['hook-bin-5'], price: '350.00' }],
          itemRates: [],
        },
      ],
    });

    const { id: coast } = await settingsRepository.createZoneCopyingRates({
      slug: 'central-coast',
      label: 'Central Coast',
      displayOrder: 1,
      copyRatesFromZoneId: sydney,
    });

    const rate = await settingsRepository.resolveRate(qaCard, coast, '2026-03-01');
    expect(await settingsRepository.itemPrice(rate!.zoneRateId, ids['hook-bin-5'])).toBe('350.00');
  });
});
