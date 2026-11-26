import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FreightItemWriteSchema } from '@plastago/shared';
import { settleModelInit } from '../src/db/mongo.js';
import { freightItemRepository } from '../src/domains/freight-items/freight-item.repository.js';
import { FreightItemModel } from '../src/domains/freight-items/freight-item.model.js';
import { InvoiceLineModel } from '../src/domains/invoices/invoice.model.js';
import { invoiceRepository } from '../src/domains/invoices/invoice.repository.js';
import { JobChargeModel, JobModel } from '../src/domains/jobs/job.model.js';
import { AdditionalServiceModel } from '../src/domains/settings/settings.model.js';

/**
 * Xero codes (Matt, 16 Nov: "Xero ledger account" and "Xero Item Code (For
 * Multi Rate, there will need to be 2: one for Service Charge and one for
 * Weight Charge)") on a freight item — on a real database. (Which certificate
 * a customer gets moved from the freight item to the customer on 24 Nov.)
 *
 * ── What these protect ───────────────────────────────────────────────────
 *  • A priced line takes its freight item's codes — the service charge and
 *    the weight charge their OWN item codes on a Multi Rate item.
 *  • An extra (recycling bags, a fuel levy) takes its charge's codes.
 *  • A line with no charge behind it, or a blank code, sends none.
 *  • A Single Rate item never keeps a weight item code.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_xero_codes_test';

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
  for (const model of [FreightItemModel, InvoiceLineModel, JobChargeModel, JobModel, AdditionalServiceModel]) {
    await model.collection.deleteMany({});
  }
});

const BRAND = new mongoose.Types.ObjectId();

/** A raw row, so the test is about the lookup rather than the models' validators. */
async function charge(jobId: mongoose.Types.ObjectId, code: string) {
  const _id = new mongoose.Types.ObjectId();
  await JobChargeModel.collection.insertOne({ _id, jobId, code });
  return _id;
}

describe('each invoice line’s Xero codes', () => {
  it('gives a Multi Rate job’s service and weight lines their own item codes, and extras theirs', async ({
    skip,
  }) => {
    if (!reachable) skip();

    const plasterboard = await freightItemRepository.create({
      name: 'Plasterboard — bagged',
      pricing: 'plasterboard-rate',
      brandId: BRAND.toHexString(),
      xeroAccountCode: '200',
      xeroItemCode: 'PG-SVC',
      xeroWeightItemCode: 'PG-WGT',
    });
    await AdditionalServiceModel.collection.insertMany([
      { code: 'recycling-bags', label: 'Recycling bags', kind: 'fixed', xeroAccountCode: '210', xeroItemCode: 'BAGS' },
      { code: 'fuel-levy', label: 'Fuel levy', kind: 'fixed', xeroAccountCode: null, xeroItemCode: null },
    ]);

    const job = new mongoose.Types.ObjectId();
    await JobModel.collection.insertOne({
      _id: job,
      freightItemId: new mongoose.Types.ObjectId(plasterboard.id),
    });
    const invoiceId = new mongoose.Types.ObjectId();
    const lines = {
      service: new mongoose.Types.ObjectId(),
      weight: new mongoose.Types.ObjectId(),
      bags: new mongoose.Types.ObjectId(),
      levy: new mongoose.Types.ObjectId(),
      loose: new mongoose.Types.ObjectId(),
    };
    await InvoiceLineModel.collection.insertMany([
      { _id: lines.service, invoiceId, sourceChargeId: await charge(job, 'service-fee') },
      { _id: lines.weight, invoiceId, sourceChargeId: await charge(job, 'area-charge') },
      { _id: lines.bags, invoiceId, sourceChargeId: await charge(job, 'recycling-bags') },
      { _id: lines.levy, invoiceId, sourceChargeId: await charge(job, 'fuel-levy') },
      { _id: lines.loose, invoiceId, sourceChargeId: null },
    ]);

    const codes = await invoiceRepository.xeroCodesForLines(invoiceId.toHexString());

    expect(codes.get(lines.service.toHexString())).toEqual({ accountCode: '200', itemCode: 'PG-SVC' });
    expect(codes.get(lines.weight.toHexString())).toEqual({ accountCode: '200', itemCode: 'PG-WGT' });
    expect(codes.get(lines.bags.toHexString())).toEqual({ accountCode: '210', itemCode: 'BAGS' });
    expect(codes.get(lines.levy.toHexString())).toEqual({ accountCode: null, itemCode: null });
    expect(codes.has(lines.loose.toHexString())).toBe(false);
  });

  it('gives a Single Rate job’s price line the item’s one item code', async ({ skip }) => {
    if (!reachable) skip();

    const bin = await freightItemRepository.create({
      name: 'Hook bin 10 m³',
      pricing: 'set-price',
      brandId: BRAND.toHexString(),
      xeroAccountCode: '200',
      xeroItemCode: 'HB10',
    });
    const job = new mongoose.Types.ObjectId();
    await JobModel.collection.insertOne({ _id: job, freightItemId: new mongoose.Types.ObjectId(bin.id) });
    const invoiceId = new mongoose.Types.ObjectId();
    const line = new mongoose.Types.ObjectId();
    await InvoiceLineModel.collection.insertOne({
      _id: line,
      invoiceId,
      sourceChargeId: await charge(job, 'freight-item'),
    });

    const codes = await invoiceRepository.xeroCodesForLines(invoiceId.toHexString());
    expect(codes.get(line.toHexString())).toEqual({ accountCode: '200', itemCode: 'HB10' });
  });
});

describe('a freight item’s codes and certificate', () => {
  it('drops a weight item code from a Single Rate item, and blanks become none', async ({ skip }) => {
    if (!reachable) skip();

    const bin = await freightItemRepository.create({
      name: 'Hook bin 15 m³',
      pricing: 'set-price',
      brandId: BRAND.toHexString(),
      xeroAccountCode: '  ',
      xeroItemCode: 'HB15',
      xeroWeightItemCode: 'NOT-FOR-A-BIN',
    });

    expect(bin).toMatchObject({
      xeroAccountCode: null,
      xeroItemCode: 'HB15',
      xeroWeightItemCode: null,
    });
  });

  it('leaves codes alone when left out', async ({ skip }) => {
    if (!reachable) skip();

    const item = await freightItemRepository.create({
      name: 'Plasterboard — hand load',
      pricing: 'plasterboard-rate',
      brandId: BRAND.toHexString(),
      xeroItemCode: 'PG-SVC',
    });

    await freightItemRepository.update(item.id, {
      name: 'Plasterboard — hand load',
      pricing: 'plasterboard-rate',
      brandId: BRAND.toHexString(),
    });
    const after = await freightItemRepository.findById(item.id);
    expect(after).toMatchObject({ xeroItemCode: 'PG-SVC' });
    // What a certificate shows is the customer's choice since 24 Nov, not the item's.
    expect(after).not.toHaveProperty('certificateType');
  });

  it('reads an item from before the Xero codes as having none', async ({ skip }) => {
    if (!reachable) skip();

    const _id = new mongoose.Types.ObjectId();
    await FreightItemModel.collection.insertOne({
      _id,
      name: 'Old bin',
      pricing: 'set-price',
      role: null,
      brandId: BRAND,
      archived: false,
      displayOrder: 9,
    });

    expect(await freightItemRepository.findById(_id.toHexString())).toMatchObject({
      xeroAccountCode: null,
      xeroItemCode: null,
    });
  });
});

describe('what a Xero code may be', () => {
  it('refuses one longer than Xero allows, or with characters Xero does not take', () => {
    const base = { name: 'Bin', pricing: 'set-price', brandId: BRAND.toHexString() } as const;

    expect(FreightItemWriteSchema.safeParse({ ...base, xeroAccountCode: '200' }).success).toBe(true);
    expect(FreightItemWriteSchema.safeParse({ ...base, xeroAccountCode: 'ABCDEFGHIJK' }).success).toBe(false);
    expect(FreightItemWriteSchema.safeParse({ ...base, xeroItemCode: 'HB10;DROP' }).success).toBe(false);
    expect(FreightItemWriteSchema.safeParse({ ...base, xeroItemCode: 'x'.repeat(31) }).success).toBe(false);
  });
});
