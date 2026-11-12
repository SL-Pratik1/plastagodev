import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrateItemQuantities } from '../src/domains/jobs/job.migration.js';

/**
 * The 6 Nov pricing change on a real database: every job gets a quantity, and
 * — ONCE — open set-price jobs have the service fee they were quoted with
 * taken off, totals and all, with a line on the timeline saying so.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_job_migration_test';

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

const db = () => mongoose.connection.db!;
const jobs = () => db().collection('jobs');
const charges = () => db().collection('jobcharges');
const events = () => db().collection('jobevents');
const dec = (value: string) => Types.Decimal128.fromString(value);

const BIN = new Types.ObjectId();
const BAGGED = new Types.ObjectId();

beforeEach(async () => {
  if (!reachable) return;
  for (const name of ['jobs', 'jobcharges', 'jobevents', 'freightitems', 'settings']) {
    await db().collection(name).deleteMany({});
  }
  await db()
    .collection('freightitems')
    .insertMany([
      { _id: BIN, name: 'Hook bin 10 m³', pricing: 'set-price' },
      { _id: BAGGED, name: 'Plasterboard — bagged', pricing: 'plasterboard-rate' },
    ]);
  await db()
    .collection('settings')
    .insertOne({ _id: 'singleton' } as never);
});

let number = 61_000;

/** A job quoted the old way: $190 service fee + a $1,500 bin = $1,690 ex GST. */
async function job(fields: Record<string, unknown> = {}, withFee = true): Promise<Types.ObjectId> {
  const { insertedId } = await jobs().insertOne({
    jobNumber: (number += 1),
    freightItemId: BIN,
    itemQuantity: 1,
    status: 'booked',
    invoiceStatus: 'not-invoiced',
    totalExGst: dec(withFee ? '1690.00' : '1500.00'),
    gst: dec(withFee ? '169.00' : '150.00'),
    totalIncGst: dec(withFee ? '1859.00' : '1650.00'),
    appliedRate: { serviceCharge: dec('190.00'), weightChargeKind: 'set-price' },
    ...fields,
  });
  const lines = [
    { code: 'freight-item', amount: dec('1500.00'), source: 'system' },
    { code: 'extra-load-time', amount: dec('45.00'), source: 'office' },
  ];
  if (withFee) lines.unshift({ code: 'service-fee', amount: dec('190.00'), source: 'system' });
  await charges().insertMany(lines.map((line) => ({ jobId: insertedId, ...line })));
  return insertedId;
}

const totals = async (id: Types.ObjectId) => {
  const row = await jobs().findOne({ _id: id });
  return [String(row?.totalExGst), String(row?.gst), String(row?.totalIncGst)];
};

describe('jobs learn their quantity (every boot)', () => {
  it('gives every job without one a quantity of 1, and leaves a set one alone', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const old = await job({ freightItemId: BAGGED }, false);
    await jobs().updateOne({ _id: old }, { $unset: { itemQuantity: '' } });
    const two = await job({ itemQuantity: 2 }, false);

    const result = await migrateItemQuantities();

    expect(result.quantities).toBe(1);
    expect((await jobs().findOne({ _id: old }))?.itemQuantity).toBe(1);
    expect((await jobs().findOne({ _id: two }))?.itemQuantity).toBe(2);
  });
});

describe('open set-price jobs lose the service fee (once)', () => {
  it('never leaves a job at $0 — one with no line for the bin keeps its fee', async ({ skip }) => {
    if (!reachable) skip();
    const id = await job();
    await charges().deleteMany({ jobId: id, code: 'freight-item' });

    const result = await migrateItemQuantities();

    expect(result.feesRemoved).toBe(0);
    expect(await totals(id)).toEqual(['1690.00', '169.00', '1859.00']);
    expect(await charges().countDocuments({ jobId: id, code: 'service-fee' })).toBe(1);
  });

  it('takes the fee line off, re-totals the job, and says so on its timeline', async ({ skip }) => {
    if (!reachable) skip();
    const id = await job();

    const result = await migrateItemQuantities();

    expect(result.feesRemoved).toBe(1);
    expect(await totals(id)).toEqual(['1500.00', '150.00', '1650.00']);
    const codes = (await charges().find({ jobId: id }).toArray()).map((c) => c.code).sort();
    // The bin line and the office's own extra are untouched.
    expect(codes).toEqual(['extra-load-time', 'freight-item']);
    expect(String((await jobs().findOne({ _id: id }))?.appliedRate?.serviceCharge)).toBe('0.00');
    expect(await events().findOne({ jobId: id })).toMatchObject({
      label: 'Price updated',
      actor: 'PlastaGo (system)',
      detail: 'Service fee removed — a set-price item is one price — $1690.00 → $1500.00 ex GST',
    });
  });

  it('leaves invoiced, cancelled, futile and plasterboard jobs exactly as they were', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const untouched = [
      await job({ status: 'completed', invoiceStatus: 'invoiced' }),
      await job({ status: 'completed', invoiceStatus: 'awaiting-po' }),
      await job({ status: 'cancelled' }),
      await job({ status: 'futile' }),
      await job({ freightItemId: BAGGED }),
    ];
    const completedHeld = await job({ status: 'completed' });

    const result = await migrateItemQuantities();

    expect(result.feesRemoved).toBe(1);
    expect(await totals(completedHeld)).toEqual(['1500.00', '150.00', '1650.00']);
    for (const id of untouched) {
      expect(await totals(id)).toEqual(['1690.00', '169.00', '1859.00']);
      expect(await charges().countDocuments({ jobId: id, code: 'service-fee' })).toBe(1);
    }
  });

  it('works out the GST once on the new subtotal', async ({ skip }) => {
    if (!reachable) skip();
    const id = await job({
      totalExGst: dec('523.35'),
      gst: dec('52.34'),
      totalIncGst: dec('575.69'),
    });

    await migrateItemQuantities();

    // 523.35 − 190.00 = 333.35; GST 33.335 → 33.34 (rounded once, like a quote).
    expect(await totals(id)).toEqual(['333.35', '33.34', '366.69']);
  });

  it('runs one time only — a later boot never changes a price behind the office’s back', async ({
    skip,
  }) => {
    if (!reachable) skip();
    await job();
    await migrateItemQuantities();
    const late = await job();

    const second = await migrateItemQuantities();

    expect(second.feesRemoved).toBe(0);
    expect(await totals(late)).toEqual(['1690.00', '169.00', '1859.00']);
    expect(
      await db()
        .collection('settings')
        .findOne({ _id: 'singleton' } as never),
    ).toHaveProperty('setPriceServiceFeeRemovedAt');
  });

  it('does nothing on a fresh install with no settings yet', async ({ skip }) => {
    if (!reachable) skip();
    await db().collection('settings').deleteMany({});
    const id = await job();

    const result = await migrateItemQuantities();

    expect(result.feesRemoved).toBe(0);
    expect(await totals(id)).toEqual(['1690.00', '169.00', '1859.00']);
  });
});
