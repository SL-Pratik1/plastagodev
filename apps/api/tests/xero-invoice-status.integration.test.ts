import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { InvoiceModel } from '../src/domains/invoices/invoice.model.js';
import { invoiceRepository } from '../src/domains/invoices/invoice.repository.js';
import { XeroSettingModel } from '../src/domains/xero/xero.model.js';
import { xeroRepository } from '../src/domains/xero/xero.repository.js';

/**
 * "Send invoices as: Draft / Approved" (25 Nov) against a real Mongo — skips
 * where there is none. A fake repository cannot show that the choice survives
 * as one row, or that a push's outcome really lands on the invoice.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_xero_status_test';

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
  await Promise.all([XeroSettingModel.deleteMany({}), InvoiceModel.collection.deleteMany({})]);
});

const ADMIN_ID = new mongoose.Types.ObjectId().toHexString();

/** The fields a push reads, inserted raw — the rest of an invoice is not under test. */
async function sentInvoice(extra: Record<string, unknown> = {}): Promise<string> {
  const inserted = await InvoiceModel.collection.insertOne({
    invoiceNumber: 104_200 + Math.floor(Math.random() * 1000),
    accountId: new mongoose.Types.ObjectId(),
    status: 'sent',
    poNumber: 'PO-1',
    issuedOn: '2026-11-25',
    dueOn: '2026-12-02',
    xeroState: 'not-synced',
    xeroInvoiceId: null,
    ...extra,
  });
  return inserted.insertedId.toHexString();
}

describe('the "Send invoices as" setting', () => {
  it('has no row until somebody saves a choice', async ({ skip }) => {
    if (!reachable) skip();
    expect(await xeroRepository.findSetting()).toBeNull();
  });

  it('keeps ONE row, with whoever changed it last', async ({ skip }) => {
    if (!reachable) skip();

    await xeroRepository.saveInvoiceStatus({
      invoiceStatus: 'AUTHORISED',
      userId: ADMIN_ID,
      name: 'Matthew Browne',
    });
    await xeroRepository.saveInvoiceStatus({
      invoiceStatus: 'DRAFT',
      userId: ADMIN_ID,
      name: 'Test SuperAdmin',
    });

    expect(await XeroSettingModel.countDocuments()).toBe(1);
    expect(await xeroRepository.findSetting()).toMatchObject({
      invoiceStatus: 'DRAFT',
      updatedByName: 'Test SuperAdmin',
    });
  });

  it('refuses a status Xero does not have', async ({ skip }) => {
    if (!reachable) skip();
    await expect(
      // Deliberately outside the type: the schema's enum is what is under test.
      XeroSettingModel.create({ _id: 'singleton', invoiceStatus: 'PAID' } as never),
    ).rejects.toThrow();
  });
});

describe('an invoice\'s "sent as"', () => {
  it('is null on an invoice sent before the setting existed', async ({ skip }) => {
    if (!reachable) skip();
    const id = await sentInvoice();

    expect((await xeroRepository.findPushable(id))?.xeroSentAs).toBeNull();
  });

  it('records what it went as and why, and the push reads it back', async ({ skip }) => {
    if (!reachable) skip();
    const id = await sentInvoice();

    await invoiceRepository.recordXeroResult({
      id,
      state: 'synced',
      message: null,
      xeroInvoiceId: 'x-1',
      sentAs: { status: 'DRAFT', reason: '1 of this invoice’s 2 lines has no Xero account code …' },
    });

    const row = await InvoiceModel.findById(id).lean();
    expect(row).toMatchObject({
      xeroState: 'synced',
      xeroSentAs: 'DRAFT',
      xeroSentAsReason: '1 of this invoice’s 2 lines has no Xero account code …',
    });
    expect((await xeroRepository.findPushable(id))?.xeroSentAs).toBe('DRAFT');
  });

  it('keeps the last "sent as" when a later push fails', async ({ skip }) => {
    if (!reachable) skip();
    const id = await sentInvoice({ xeroSentAs: 'AUTHORISED', xeroSentAsReason: null });

    await invoiceRepository.recordXeroResult({ id, state: 'failed', message: 'Xero is down' });

    const row = await InvoiceModel.findById(id).lean();
    expect(row).toMatchObject({ xeroState: 'failed', xeroSentAs: 'AUTHORISED' });
  });

  it('clears the reason once it goes as Approved', async ({ skip }) => {
    if (!reachable) skip();
    const id = await sentInvoice({ xeroSentAs: 'DRAFT', xeroSentAsReason: 'Sent as Draft…' });

    await invoiceRepository.recordXeroResult({
      id,
      state: 'synced',
      message: null,
      sentAs: { status: 'AUTHORISED', reason: null },
    });

    const row = await InvoiceModel.findById(id).lean();
    expect(row).toMatchObject({ xeroSentAs: 'AUTHORISED', xeroSentAsReason: null });
  });
});
