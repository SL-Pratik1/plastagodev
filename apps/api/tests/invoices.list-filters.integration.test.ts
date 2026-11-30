import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { InvoiceModel } from '../src/domains/invoices/invoice.model.js';
import {
  invoiceRepository,
  type ListInvoicesQuery,
} from '../src/domains/invoices/invoice.repository.js';
import { ListInvoicesQuerySchema } from '../src/domains/invoices/invoice.schemas.js';

/**
 * The Invoices page's filters and search (30 Nov), against a real database —
 * skips where there is none.
 *
 * Three of them did nothing or worse: "Issued: This month / Not yet issued"
 * answered 422, "Payment" was dropped by the query schema, and the search box
 * could not find an invoice by its number. Only Mongo can show the filters
 * select the right rows — a fake runs whatever filter it is handed.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_invoice_list_filters_test';
const OFFICE = { accountId: null };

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

/** Sydney's date, `days` from today — issue and due dates are Sydney dates. */
function sydneyDate(days = 0): string {
  const at = new Date(Date.now() + days * 86_400_000);
  return at.toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
}

const today = sydneyDate();
const firstOfMonth = `${today.slice(0, 7)}-01`;
const ACCOUNT = new mongoose.Types.ObjectId();

async function invoice(
  invoiceNumber: number,
  fields: {
    status: string;
    accountName?: string;
    poNumber?: string | null;
    issuedOn?: string | null;
    dueOn?: string | null;
  },
): Promise<void> {
  const money = mongoose.Types.Decimal128.fromString('100.00');
  await InvoiceModel.collection.insertOne({
    invoiceNumber,
    kind: 'base',
    status: fields.status,
    brandId: new mongoose.Types.ObjectId(),
    accountId: ACCOUNT,
    accountName: fields.accountName ?? 'Montana Homes Pty Ltd',
    jobId: null,
    jobNumber: null,
    poNumber: fields.poNumber ?? null,
    issuedOn: fields.issuedOn ?? null,
    dueOn: fields.dueOn ?? null,
    paymentTermsDays: 7,
    subtotalExGst: money,
    gst: money,
    totalIncGst: money,
    paidAt: null,
  });
}

/** What the page sends, through the route's own schema — a 422 shows up here. */
async function numbersFor(params: Record<string, string>): Promise<number[]> {
  const query = ListInvoicesQuerySchema.parse(params) as ListInvoicesQuery;
  const page = await invoiceRepository.list(query, OFFICE);
  return page.data.map((row) => row.invoiceNumber).sort((a, b) => a - b);
}

beforeEach(async () => {
  if (!reachable) return;
  await InvoiceModel.deleteMany({});

  // Waiting for approval — raised, never issued.
  await invoice(104_101, { status: 'draft', poNumber: 'PO-4471' });
  // Sent today, due in a week.
  await invoice(104_102, {
    status: 'sent',
    issuedOn: today,
    dueOn: sydneyDate(7),
    accountName: 'Western Star Civil and Construction',
  });
  // Sent long ago, past its due date — still says "sent": nothing flips it.
  await invoice(104_103, { status: 'sent', issuedOn: sydneyDate(-60), dueOn: sydneyDate(-53) });
  await invoice(104_104, { status: 'overdue', issuedOn: sydneyDate(-70), dueOn: sydneyDate(-63) });
  await invoice(104_105, { status: 'paid', issuedOn: sydneyDate(-40), dueOn: sydneyDate(-33) });
  await invoice(104_106, { status: 'unknown', issuedOn: sydneyDate(-200), dueOn: null });
  await invoice(104_107, { status: 'awaiting-po' });
});

describe('Issued — This month and Not yet issued no longer answer 422', () => {
  it('accepts every choice the page offers', () => {
    for (const issuedWindow of ['this-month', 'last-7', 'last-30', 'last-90', 'unissued']) {
      expect(ListInvoicesQuerySchema.safeParse({ issuedWindow }).success).toBe(true);
    }
  });

  it('This month runs from the 1st of the Sydney month to today', async () => {
    if (!reachable) return;
    await invoice(104_108, { status: 'sent', issuedOn: firstOfMonth, dueOn: sydneyDate(7) });

    const numbers = await numbersFor({ issuedWindow: 'this-month' });

    expect(numbers).toContain(104_102);
    expect(numbers).toContain(104_108);
    expect(numbers).not.toContain(104_103);
    expect(numbers).not.toContain(104_101);
  });

  it('Not yet issued is every invoice with no issue date', async () => {
    if (!reachable) return;

    expect(await numbersFor({ issuedWindow: 'unissued' })).toEqual([104_101, 104_107]);
  });

  it('still refuses a window nobody offers', () => {
    expect(ListInvoicesQuerySchema.safeParse({ issuedWindow: 'next-year' }).success).toBe(false);
  });
});

describe('Payment is applied, not ignored', () => {
  it('Outstanding is owed and not paid — sent or overdue', async () => {
    if (!reachable) return;

    expect(await numbersFor({ payment: 'outstanding' })).toEqual([104_102, 104_103, 104_104]);
  });

  it('Overdue includes a sent invoice past its due date, as the dashboard counts it', async () => {
    if (!reachable) return;

    expect(await numbersFor({ payment: 'overdue' })).toEqual([104_103, 104_104]);
  });

  it('Paid and Unknown are their own states', async () => {
    if (!reachable) return;

    expect(await numbersFor({ payment: 'paid' })).toEqual([104_105]);
    expect(await numbersFor({ payment: 'unknown' })).toEqual([104_106]);
  });

  it('narrows together with the State filter', async () => {
    if (!reachable) return;

    expect(await numbersFor({ payment: 'overdue', status: 'sent' })).toEqual([104_103]);
  });

  it('refuses a payment state nobody offers', () => {
    expect(ListInvoicesQuerySchema.safeParse({ payment: 'part-paid' }).success).toBe(false);
  });
});

describe('Search finds an invoice by its number', () => {
  it('finds it by the number alone', async () => {
    if (!reachable) return;

    expect(await numbersFor({ q: '104103' })).toEqual([104_103]);
  });

  it('finds it by the number as printed, with the brand prefix', async () => {
    if (!reachable) return;

    expect(await numbersFor({ q: 'PGE-104103' })).toEqual([104_103]);
  });

  it('finds part of a customer’s name, whatever the case', async () => {
    if (!reachable) return;

    expect(await numbersFor({ q: 'western star' })).toEqual([104_102]);
  });

  it('finds part of a PO', async () => {
    if (!reachable) return;

    expect(await numbersFor({ q: '4471' })).toEqual([104_101]);
  });

  it('treats what is typed as text, not a pattern', async () => {
    if (!reachable) return;

    expect(await numbersFor({ q: '(Pty' })).toEqual([]);
    expect(await numbersFor({ q: '.*' })).toEqual([]);
  });

  it('combines with a filter', async () => {
    if (!reachable) return;

    expect(await numbersFor({ q: 'Montana', payment: 'paid' })).toEqual([104_105]);
  });
});
