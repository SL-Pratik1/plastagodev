import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { InvoiceModel } from '../src/domains/invoices/invoice.model.js';
import { listInvoices } from '../src/domains/portal/portal.repository.js';

/**
 * The portal's Overdue box, badge and filter (30 Nov live check).
 *
 * Nothing ever sets an invoice's status to `overdue`, so on live the box read
 * $0.00 for good, the badge said "Outstanding" on an invoice weeks past due,
 * and the Overdue filter listed nothing. The rule is now the admin
 * dashboard's: marked overdue, or sent and due before today — in Sydney.
 *
 * Real Mongo, because the rule IS the query. Skips without a local server.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_portal_overdue_test';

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
  if (reachable) await InvoiceModel.deleteMany({});
});

const ACCOUNT = new mongoose.Types.ObjectId();
const OTHER_ACCOUNT = new mongoose.Types.ObjectId();
const BRAND = new mongoose.Types.ObjectId();

/** Today in Sydney, and a day either side — the business day, not UTC's. */
function sydneyDay(offsetDays: number): string {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
  const day = new Date(`${today}T00:00:00.000Z`);
  day.setUTCDate(day.getUTCDate() + offsetDays);
  return day.toISOString().slice(0, 10);
}

async function invoice(input: {
  invoiceNumber: number;
  status: string;
  dueOn: string | null;
  poNumber?: string;
  accountId?: mongoose.Types.ObjectId;
}): Promise<void> {
  const money = mongoose.Types.Decimal128.fromString('110.00');
  await InvoiceModel.collection.insertOne({
    invoiceNumber: input.invoiceNumber,
    kind: 'base',
    status: input.status,
    accountId: input.accountId ?? ACCOUNT,
    accountName: 'Overdue Test Builders',
    brandId: BRAND,
    jobId: null,
    jobNumber: null,
    poNumber: input.poNumber ?? null,
    issuedOn: input.dueOn === null ? null : sydneyDay(-20),
    dueOn: input.dueOn,
    subtotalExGst: mongoose.Types.Decimal128.fromString('100.00'),
    gst: mongoose.Types.Decimal128.fromString('10.00'),
    totalIncGst: money,
    paidAt: null,
  });
}

async function list(status?: string, q?: string) {
  const { data } = await listInvoices(ACCOUNT.toHexString(), {
    page: 1,
    pageSize: 50,
    ...(status ? { status } : {}),
    ...(q ? { q } : {}),
  });
  return data;
}

/** The four the tests share: due yesterday, today and tomorrow, and one marked by hand. */
async function seedDueDates(): Promise<void> {
  await invoice({ invoiceNumber: 104_001, status: 'sent', dueOn: sydneyDay(-1), poNumber: 'PO-A1' });
  await invoice({ invoiceNumber: 104_002, status: 'sent', dueOn: sydneyDay(0), poNumber: 'PO-A2' });
  await invoice({ invoiceNumber: 104_003, status: 'sent', dueOn: sydneyDay(1), poNumber: 'PO-B3' });
  await invoice({ invoiceNumber: 104_004, status: 'overdue', dueOn: sydneyDay(-9), poNumber: 'PO-B4' });
  await invoice({ invoiceNumber: 104_005, status: 'paid', dueOn: sydneyDay(-30), poNumber: 'PO-A5' });
}

describe('the portal reads overdue off the due date (30 Nov)', () => {
  it('badges a sent invoice due before today as overdue, and nothing due today or later', async ({
    skip,
  }) => {
    if (!reachable) skip();
    await seedDueDates();

    const byNumber = new Map((await list()).map((row) => [row.invoiceNumber, row.status]));

    expect(byNumber.get(104_001)).toBe('overdue');
    // Due today is not late yet.
    expect(byNumber.get(104_002)).toBe('sent');
    expect(byNumber.get(104_003)).toBe('sent');
    expect(byNumber.get(104_004)).toBe('overdue');
    // A paid invoice is never overdue, however old its due date.
    expect(byNumber.get(104_005)).toBe('paid');
  });

  it('lists both kinds of overdue under the Overdue filter', async ({ skip }) => {
    if (!reachable) skip();
    await seedDueDates();

    const rows = await list('overdue');

    expect(rows.map((row) => row.invoiceNumber).sort()).toEqual([104_001, 104_004]);
    expect(rows.every((row) => row.status === 'overdue')).toBe(true);
  });

  it('keeps the past-due one out of the plain sent filter, and both in outstanding', async ({
    skip,
  }) => {
    if (!reachable) skip();
    await seedDueDates();

    expect((await list('sent')).map((row) => row.invoiceNumber).sort()).toEqual([
      104_002, 104_003,
    ]);
    expect((await list('outstanding')).map((row) => row.invoiceNumber).sort()).toEqual([
      104_001, 104_002, 104_003, 104_004,
    ]);
  });

  // The filter and the search both narrow with an `$or`; neither may replace the other.
  it('applies the Overdue filter and a search together', async ({ skip }) => {
    if (!reachable) skip();
    await seedDueDates();

    expect((await list('overdue', 'PO-A')).map((row) => row.invoiceNumber)).toEqual([104_001]);
    expect((await list('overdue', 'PO-B')).map((row) => row.invoiceNumber)).toEqual([104_004]);
  });

  it('never shows another customer’s overdue invoice', async ({ skip }) => {
    if (!reachable) skip();
    await seedDueDates();
    await invoice({
      invoiceNumber: 104_099,
      status: 'sent',
      dueOn: sydneyDay(-3),
      accountId: OTHER_ACCOUNT,
    });

    expect((await list('overdue')).map((row) => row.invoiceNumber)).not.toContain(104_099);
  });
});
