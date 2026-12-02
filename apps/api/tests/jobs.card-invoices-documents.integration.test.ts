import type { Role } from '@plastago/shared';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { InvoiceModel } from '../src/domains/invoices/invoice.model.js';
import { JobDocumentModel, JobModel } from '../src/domains/jobs/job.model.js';
import { CallUpModel } from '../src/domains/queues/call-up.model.js';
import { callUpRepository } from '../src/domains/queues/call-up.repository.js';
import { PoExtractionModel, PurchaseOrderModel } from '../src/domains/queues/purchase-order.model.js';
import { setStorageForTesting, type StorageProvider } from '../src/integrations/storage.js';

/**
 * The job card's Invoice and Documents tabs (Matthew, 1 Dec), against a real
 * Mongo.
 *
 *  • *"All invoices should show in the job card"* — the job read lists every
 *    invoice of the job, drafts and awaiting-PO included, to a caller who may
 *    see money, and none to one who may not.
 *  • *"I want to confirm that purchase orders and call-up documents will make
 *    it into the Documents tab"* — the job read lists the purchase order's
 *    stored file and every call-up email's, each with a link; the call-up
 *    email's file is now kept when it arrives, and a storage failure does not
 *    stop the call-up being recorded.
 *
 * The extractor is a stub — never the real vendor — and storage is an
 * in-memory provider behind the storage module's own test seam.
 */

const vendor = vi.hoisted(() => ({
  extraction: {} as Record<string, unknown>,
  downloads: 0,
}));

vi.mock('../src/integrations/extractor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/integrations/extractor.js')>();
  return {
    ...actual,
    extractorClient: {
      enabled: true,
      getExtraction: () => Promise.resolve(vendor.extraction),
      downloadFile: () => {
        vendor.downloads += 1;
        return Promise.resolve({
          body: Buffer.from('%PDF-1.4 call-up notice'),
          contentType: 'application/pdf',
        });
      },
    },
  };
});

/*
 * Pins the template ids the webhook sorts documents by — otherwise the
 * developer's own `.env` decides which path a document takes.
 */
vi.mock('../src/config/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config/env.js')>();
  return {
    ...actual,
    env: {
      ...actual.env,
      EXTRACTOR_DOCUMENT_ID: 'tpl-po',
      EXTRACTOR_CALL_UP_DOCUMENT_ID: 'tpl-call-up',
    },
  };
});

const { jobService } = await import('../src/domains/jobs/job.service.js');
const { poReviewService } = await import('../src/domains/queues/po-review.service.js');

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
// `dbName` wins over any database in the URI: this never touches a real one.
const TEST_DB = 'plastago_job_card_files_test';

/* ── Storage: in memory ──────────────────────────────────────────────────── */

const objects = new Map<string, Buffer>();
let putFails = false;

const memoryStorage: StorageProvider = {
  name: 'test',
  presignUpload: () => Promise.reject(new Error('not used')),
  presignDownload: (key) => Promise.resolve(`https://files.test/${key}`),
  put: (key, body) => {
    if (putFails) return Promise.reject(new Error('bucket unavailable'));
    objects.set(key, body);
    return Promise.resolve();
  },
  get: () => Promise.reject(new Error('not used')),
  remove: (key) => {
    objects.delete(key);
    return Promise.resolve();
  },
  exists: (key) => Promise.resolve(objects.has(key)),
};

let reachable = false;

beforeAll(async () => {
  setStorageForTesting(memoryStorage);
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    reachable = true;
  } catch {
    reachable = false;
  }
});

afterAll(async () => {
  setStorageForTesting(undefined);
  if (reachable) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

beforeEach(async () => {
  objects.clear();
  putFails = false;
  vendor.downloads = 0;
  if (!reachable) return;
  await Promise.all([
    JobModel.deleteMany({}),
    JobDocumentModel.deleteMany({}),
    InvoiceModel.deleteMany({}),
    PurchaseOrderModel.deleteMany({}),
    PoExtractionModel.deleteMany({}),
    CallUpModel.deleteMany({}),
  ]);
});

/* ── Fixtures ────────────────────────────────────────────────────────────── */

const ACCOUNT_ID = new mongoose.Types.ObjectId();
const BRAND_ID = new mongoose.Types.ObjectId();
const OTHER_BRAND_ID = new mongoose.Types.ObjectId();
const D = (value: string) => mongoose.Types.Decimal128.fromString(value);
const oid = (id: string) => new mongoose.Types.ObjectId(id);

function caller(roles: Role[]) {
  return {
    userId: new mongoose.Types.ObjectId().toHexString(),
    name: 'Priya Raman',
    roles,
    accountId: null,
  };
}
const OFFICE = caller(['office-staff']);
const ALLOCATOR = caller(['allocator']);

/** A finished job — through the raw collection, as the other job integration tests do. */
async function seedJob(purchaseOrderId: mongoose.Types.ObjectId | null = null): Promise<string> {
  const _id = new mongoose.Types.ObjectId();
  await JobModel.collection.insertOne({
    _id,
    jobNumber: 70_301,
    status: 'completed',
    invoiceStatus: 'waiting-approval',
    brandId: BRAND_ID,
    accountId: ACCOUNT_ID,
    accountName: 'Clarendon Homes',
    builderName: 'Clarendon Homes',
    siteName: 'Lot 214 Allambie Circuit',
    suburb: 'Oran Park',
    zoneId: new mongoose.Types.ObjectId(),
    freightItemId: new mongoose.Types.ObjectId(),
    driverId: null,
    runId: null,
    bookedByUserId: null,
    readyDate: '2026-11-27',
    poNumber: '79904106',
    purchaseOrderId,
    expectedAreaM2: 120,
    totalExGst: D('400.00'),
    gst: D('40.00'),
    totalIncGst: D('440.00'),
    createdAt: new Date('2026-11-20T00:00:00.000Z'),
  });
  return _id.toHexString();
}

async function seedInvoice(
  jobId: string,
  fields: {
    number: number;
    kind: 'base' | 'additional-charges';
    status: string;
    total: string;
    issuedOn: string | null;
    sentAt: Date | null;
    createdAt: Date;
    brandId?: mongoose.Types.ObjectId;
  },
): Promise<string> {
  const _id = new mongoose.Types.ObjectId();
  await InvoiceModel.collection.insertOne({
    _id,
    invoiceNumber: fields.number,
    kind: fields.kind,
    status: fields.status,
    accountId: ACCOUNT_ID,
    accountName: 'Clarendon Homes',
    brandId: fields.brandId ?? BRAND_ID,
    jobId: oid(jobId),
    jobNumber: 70_301,
    poNumber: null,
    issuedOn: fields.issuedOn,
    sentAt: fields.sentAt,
    xeroInvoiceId: null,
    subtotalExGst: D('0.00'),
    gst: D('0.00'),
    totalIncGst: D(fields.total),
    createdAt: fields.createdAt,
  });
  return _id.toHexString();
}

const EXTRACTION_ID = new mongoose.Types.ObjectId('6aa1296322fa384a1165608d');
const PO_KEY = `purchase-orders/${EXTRACTION_ID.toHexString()}/originals/po.pdf`;

/** A confirmed order with (or without) its stored file, and the extraction it came from. */
async function seedOrder(
  options: { storageKey?: string | null; withExtraction?: boolean } = {},
): Promise<mongoose.Types.ObjectId> {
  const storageKey = options.storageKey === undefined ? PO_KEY : options.storageKey;
  const withExtraction = options.withExtraction ?? true;
  if (withExtraction) {
    await PoExtractionModel.collection.insertOne({
      _id: EXTRACTION_ID,
      attachmentName: 'Clarendon PO 79904106.pdf',
      storageKey,
    });
  }
  const _id = new mongoose.Types.ObjectId();
  await PurchaseOrderModel.collection.insertOne({
    _id,
    poNumber: '79904106',
    accountId: ACCOUNT_ID,
    accountName: 'Clarendon Homes',
    receivedAt: new Date('2026-08-01T02:00:00.000Z'),
    storageKey,
    extractionId: withExtraction ? EXTRACTION_ID : null,
    createdByName: 'Priya Raman',
    createdAt: new Date('2026-08-02T00:00:00.000Z'),
  });
  return _id;
}

/* ── Bug 2: every invoice on the job card ───────────────────────────────── */

describe('the Invoice tab lists every invoice of the job (Matthew, 1 Dec)', () => {
  it('base and additional, oldest first, a draft included', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    // Seeded newest first, so the order below is the read's and not the insert's.
    const additional = await seedInvoice(jobId, {
      number: 104_235,
      kind: 'additional-charges',
      status: 'draft',
      total: '99.00',
      issuedOn: '2026-12-01',
      sentAt: null,
      createdAt: new Date('2026-12-01T03:00:00.000Z'),
      brandId: OTHER_BRAND_ID,
    });
    const base = await seedInvoice(jobId, {
      number: 104_234,
      kind: 'base',
      status: 'sent',
      total: '440.00',
      issuedOn: '2026-11-30',
      sentAt: new Date('2026-11-30T01:00:00.000Z'),
      createdAt: new Date('2026-11-30T00:30:00.000Z'),
    });

    const job = await jobService.get(jobId, OFFICE);

    expect(job.invoices).toEqual([
      {
        id: base,
        invoiceNumber: 104_234,
        brandId: BRAND_ID.toHexString(),
        kind: 'base',
        status: 'sent',
        totalIncGst: '440.00',
        issuedOn: '2026-11-30',
        sentAt: '2026-11-30T01:00:00.000Z',
      },
      {
        id: additional,
        invoiceNumber: 104_235,
        // Its OWN brand — the console prints that brand's prefix on it.
        brandId: OTHER_BRAND_ID.toHexString(),
        kind: 'additional-charges',
        status: 'draft',
        totalIncGst: '99.00',
        issuedOn: '2026-12-01',
        sentAt: null,
      },
    ]);
  });

  it('includes one awaiting its purchase order', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    await seedInvoice(jobId, {
      number: 104_240,
      kind: 'additional-charges',
      status: 'awaiting-po',
      total: '120.00',
      issuedOn: '2026-12-01',
      sentAt: null,
      createdAt: new Date('2026-12-01T03:00:00.000Z'),
    });

    const job = await jobService.get(jobId, OFFICE);

    expect(job.invoices?.map((invoice) => invoice.status)).toEqual(['awaiting-po']);
  });

  it('is empty on a job not invoiced yet', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();

    expect((await jobService.get(jobId, OFFICE)).invoices).toEqual([]);
  });

  it('gives a caller who may not see money no invoices at all', async ({ skip }) => {
    if (!reachable) skip();
    const jobId = await seedJob();
    await seedInvoice(jobId, {
      number: 104_234,
      kind: 'base',
      status: 'sent',
      total: '440.00',
      issuedOn: '2026-11-30',
      sentAt: new Date('2026-11-30T01:00:00.000Z'),
      createdAt: new Date('2026-11-30T00:30:00.000Z'),
    });

    const job = await jobService.get(jobId, ALLOCATOR);

    expect(job.invoices).toEqual([]);
    expect(job.totalIncGst).toBeNull();
  });
});

/* ── Bug 4: the purchase order's file on the Documents tab ──────────────── */

describe('the purchase order on the Documents tab (Matthew, 1 Dec)', () => {
  it('lists the order’s stored file with a link, named as it arrived', async ({ skip }) => {
    if (!reachable) skip();
    objects.set(PO_KEY, Buffer.from('%PDF'));
    const orderId = await seedOrder();
    const jobId = await seedJob(orderId);

    const job = await jobService.get(jobId, OFFICE);

    expect(job.documents).toEqual([
      {
        id: orderId.toHexString(),
        name: 'Clarendon PO 79904106.pdf',
        kind: 'purchase-order',
        uploadedAt: '2026-08-01T02:00:00.000Z',
        uploadedBy: 'Purchase order email',
        sizeKb: null,
        url: `https://files.test/${PO_KEY}`,
      },
    ]);
  });

  it('lists nothing for an order with no stored file', async ({ skip }) => {
    if (!reachable) skip();
    const orderId = await seedOrder({ storageKey: null });
    const jobId = await seedJob(orderId);

    expect((await jobService.get(jobId, OFFICE)).documents).toEqual([]);
  });

  it('names it after the order when the extraction cannot say', async ({ skip }) => {
    if (!reachable) skip();
    objects.set(PO_KEY, Buffer.from('%PDF'));
    const orderId = await seedOrder({ withExtraction: false });
    const jobId = await seedJob(orderId);

    const [document] = (await jobService.get(jobId, OFFICE)).documents;

    expect(document?.name).toBe('PO 79904106.pdf');
  });

  it('still lists a file that has gone from storage, without a link', async ({ skip }) => {
    if (!reachable) skip();
    const orderId = await seedOrder();
    const jobId = await seedJob(orderId);

    const [document] = (await jobService.get(jobId, OFFICE)).documents;

    expect(document?.kind).toBe('purchase-order');
    expect(document?.url).toBeNull();
  });

  /*
   * The order states what it is worth, and M1.5 keeps the allocator off money
   * — the same rule that blanks the job's totals for them.
   */
  it('is not given to a caller who may not see money', async ({ skip }) => {
    if (!reachable) skip();
    objects.set(PO_KEY, Buffer.from('%PDF'));
    const orderId = await seedOrder();
    const jobId = await seedJob(orderId);

    expect((await jobService.get(jobId, ALLOCATOR)).documents).toEqual([]);
  });
});

/* ── Bug 4: the call-up email's file ────────────────────────────────────── */

const CALL_UP_EXTRACTION = '6aa1296322fa384a1165609e';

function callUpEmail(): Record<string, unknown> {
  return {
    id: CALL_UP_EXTRACTION,
    fileName: 'CallupReport_External.PDF',
    fileType: 'application/pdf',
    status: 'completed',
    documentId: 'tpl-call-up',
    documentName: 'Call-up',
    fileUrl: 'https://vendor.example/call-up.pdf',
    email: 'notices@clarendon.com.au',
    emailSubject: 'Call up — Lot 214',
    createdAt: '2026-11-25T02:00:00.000Z',
    error: null,
    extractedData: {
      po_number: '4500123456',
      ready_date: '27/11/2026',
      notification_type: 'new',
    },
  };
}

describe('a call-up email keeps its file (Matthew, 1 Dec)', () => {
  it('stores the file when the call-up arrives, and the job read lists it', async ({ skip }) => {
    if (!reachable) skip();
    vendor.extraction = callUpEmail();

    const result = await poReviewService.ingestFromExtractor(CALL_UP_EXTRACTION);

    const row = await CallUpModel.findById(result?.id).lean();
    expect(row?.attachmentName).toBe('CallupReport_External.PDF');
    expect(row?.storageKey).toContain(`call-ups/${CALL_UP_EXTRACTION}/originals/`);
    expect(row?.storageKey && objects.has(row.storageKey)).toBe(true);

    // Booking it is the call-up service's work, tested there; here it simply lands on a job.
    const jobId = await seedJob();
    await CallUpModel.updateOne({ _id: row?._id }, { $set: { jobId: oid(jobId) } });

    const job = await jobService.get(jobId, OFFICE);

    expect(job.documents).toEqual([
      {
        id: String(row?._id),
        name: 'CallupReport_External.PDF',
        kind: 'call-up',
        uploadedAt: '2026-11-25T02:00:00.000Z',
        uploadedBy: 'Call-up email',
        sizeKb: null,
        url: `https://files.test/${String(row?.storageKey)}`,
      },
    ]);
    // A call-up is a date and a site — the allocator's own work.
    expect((await jobService.get(jobId, ALLOCATOR)).documents).toHaveLength(1);
  });

  it('still records the call-up when storage refuses the file', async ({ skip }) => {
    if (!reachable) skip();
    vendor.extraction = callUpEmail();
    putFails = true;

    const result = await poReviewService.ingestFromExtractor(CALL_UP_EXTRACTION);

    const row = await CallUpModel.findById(result?.id).lean();
    expect(row?.poNumber).toBe('4500123456');
    expect(row?.storageKey).toBeNull();
    // The name is kept regardless.
    expect(row?.attachmentName).toBe('CallupReport_External.PDF');

    const jobId = await seedJob();
    await CallUpModel.updateOne({ _id: row?._id }, { $set: { jobId: oid(jobId) } });
    expect((await jobService.get(jobId, OFFICE)).documents).toEqual([]);
  });

  it('does not copy the file again when the vendor retries the same email', async ({ skip }) => {
    if (!reachable) skip();
    vendor.extraction = callUpEmail();

    const first = await poReviewService.ingestFromExtractor(CALL_UP_EXTRACTION);
    const second = await poReviewService.ingestFromExtractor(CALL_UP_EXTRACTION);

    expect(second?.id).toBe(first?.id);
    expect(vendor.downloads).toBe(1);
    expect(objects.size).toBe(1);
    expect(await CallUpModel.countDocuments({})).toBe(1);
  });

  /*
   * ⚠️ `strictQuery` drops a filter key the schema does not declare without a
   * word — `externalId` was once undeclared and every email after the first
   * was "already seen". Here an undeclared `storageKey` would list every
   * call-up of the job, file or not.
   */
  it('finds call-ups by their file — the new fields are real schema paths', async ({ skip }) => {
    if (!reachable) skip();
    expect(CallUpModel.schema.path('storageKey')).toBeDefined();
    expect(CallUpModel.schema.path('attachmentName')).toBeDefined();

    const jobId = await seedJob();
    const emailed = await callUpRepository.record({
      purchaseOrderId: null,
      poNumber: '4500123456',
      accountId: null,
      accountName: null,
      receivedAt: new Date('2026-11-25T02:00:00.000Z'),
      source: 'email',
      kind: 'new',
      readyDate: '2026-11-27',
      previousReadyDate: null,
      state: 'needs-review',
      reason: null,
      jobId,
      jobNumber: 70_301,
      note: '',
      externalId: CALL_UP_EXTRACTION,
      raisedBy: null,
      storageKey: 'call-ups/x/originals/a.pdf',
      attachmentName: 'Call up.pdf',
    });
    // Raised by hand on the same job: no file, so nothing to list.
    await callUpRepository.record({
      purchaseOrderId: null,
      poNumber: '4500123456',
      accountId: null,
      accountName: null,
      receivedAt: new Date('2026-11-26T02:00:00.000Z'),
      source: 'phone',
      kind: 'reschedule',
      readyDate: '2026-11-28',
      previousReadyDate: null,
      state: 'needs-review',
      reason: null,
      jobId,
      jobNumber: 70_301,
      note: '',
      externalId: null,
      raisedBy: 'Priya Raman',
    });

    const found = await callUpRepository.storedOriginalsForJob(jobId);

    expect(found.map((row) => row.id)).toEqual([emailed.id]);
    expect(await CallUpModel.countDocuments({ storageKey: { $type: 'string' } })).toBe(1);
    expect(await CallUpModel.countDocuments({ attachmentName: 'Call up.pdf' })).toBe(1);
  });
});

/* ── One list, oldest first ─────────────────────────────────────────────── */

describe('filed and emailed documents together', () => {
  it('are one list in the order they arrived, the filed one unchanged', async ({ skip }) => {
    if (!reachable) skip();
    objects.set(PO_KEY, Buffer.from('%PDF'));
    const callUpKey = 'call-ups/6aa1296322fa384a1165609e/originals/c.pdf';
    objects.set(callUpKey, Buffer.from('%PDF'));
    const orderId = await seedOrder();
    const jobId = await seedJob(orderId);

    await JobDocumentModel.create({
      jobId: oid(jobId),
      name: 'Weighbridge docket 2026-11-27.pdf',
      kind: 'weighbridge-docket',
      uploadedAt: new Date('2026-11-27T06:00:00.000Z'),
      uploadedBy: 'Office',
      sizeKb: 140,
      storageKey: null,
    });
    await CallUpModel.collection.insertOne({
      poNumber: '79904106',
      receivedAt: new Date('2026-11-25T02:00:00.000Z'),
      source: 'email',
      kind: 'new',
      state: 'applied',
      jobId: oid(jobId),
      note: '',
      externalId: '6aa1296322fa384a1165609e',
      storageKey: callUpKey,
      attachmentName: null,
    });

    const job = await jobService.get(jobId, OFFICE);

    expect(job.documents.map((document) => [document.kind, document.name])).toEqual([
      ['purchase-order', 'Clarendon PO 79904106.pdf'],
      // No name kept: named after the order, with the stored file's extension.
      ['call-up', 'Call-up 79904106.pdf'],
      ['weighbridge-docket', 'Weighbridge docket 2026-11-27.pdf'],
    ]);
    const filed = job.documents[2];
    expect(filed?.sizeKb).toBe(140);
    expect(filed?.url).toBeNull();
  });
});
