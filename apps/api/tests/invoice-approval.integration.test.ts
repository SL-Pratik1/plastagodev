import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UserModel } from '../src/domains/auth/auth.model.js';
import { InvoiceModel } from '../src/domains/invoices/invoice.model.js';
import { invoiceRepository } from '../src/domains/invoices/invoice.repository.js';
import { NotificationModel } from '../src/domains/notifications/notification.model.js';
import { notificationRepository } from '../src/domains/notifications/notification.repository.js';
import { SETTINGS_SINGLETON_ID, SettingsModel } from '../src/domains/settings/settings.model.js';
import { settingsRepository } from '../src/domains/settings/settings.repository.js';

/**
 * Holding invoices for approval (27 Nov), against a real database.
 *
 * ── Why this needs Mongo ──────────────────────────────────────────────────
 * The service tests run on fakes, and a fake stores whatever it is handed.
 * What only a database can prove:
 *  • a settings document written BEFORE 27 Nov — no `invoiceSending` at all —
 *    reads as Hold, which is what switches production off automatic sending
 *    the moment this ships;
 *  • the Workflow form's save (open to operations) does not touch the switch;
 *  • clearing a job's approval bell matches that job's bells and nobody else's.
 *
 * Skips itself when Mongo is unreachable, so the suite still runs without one.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_invoice_approval_test';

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
  await Promise.all([
    SettingsModel.deleteMany({}),
    NotificationModel.deleteMany({}),
    UserModel.deleteMany({}),
    InvoiceModel.deleteMany({}),
  ]);
  // As written before 27 Nov: no `invoiceSending`, no `invoiceSendingChangedBy`.
  await SettingsModel.collection.insertOne({
    _id: SETTINGS_SINGLETON_ID as unknown as mongoose.Types.ObjectId,
    slaBusinessDays: 5,
    nextJobNumber: 61_300,
    nextInvoiceNumber: 104_100,
    splitAdditionalCharges: true,
    assumedCostPerJob: mongoose.Types.Decimal128.fromString('0'),
  });
});

describe('the Hold / Send automatically switch', () => {
  it('reads Hold on a settings document that has never heard of it', async () => {
    if (!reachable) return;

    await expect(settingsRepository.invoiceSendingMode()).resolves.toBe('hold');
    const settings = await settingsRepository.get();
    expect(settings.invoicing.sending).toEqual({ mode: 'hold', changedBy: null, changedAt: null });
  });

  it('saves Send automatically with who chose it, and reads it back', async () => {
    if (!reachable) return;

    await settingsRepository.saveInvoiceSending({
      mode: 'automatic',
      userId: 'usr0000000000000000000a0',
      name: 'Matt Ryan',
    });

    await expect(settingsRepository.invoiceSendingMode()).resolves.toBe('automatic');
    const { sending } = (await settingsRepository.get()).invoicing;
    expect(sending).toMatchObject({ mode: 'automatic', changedBy: 'Matt Ryan' });
    expect(Date.parse(sending.changedAt ?? '')).toBeGreaterThan(Date.now() - 60_000);
  });

  it('is left alone when the Workflow form is saved', async () => {
    if (!reachable) return;
    await settingsRepository.saveInvoiceSending({
      mode: 'automatic',
      userId: 'usr0000000000000000000a0',
      name: 'Matt Ryan',
    });

    const current = (await settingsRepository.get()).invoicing;
    await settingsRepository.saveInvoicing({ ...current, splitAdditionalCharges: false });

    const after = (await settingsRepository.get()).invoicing;
    expect(after.splitAdditionalCharges).toBe(false);
    expect(after.sending).toEqual(current.sending);
  });

  it('creates the settings document with Hold when none exists yet', async () => {
    if (!reachable) return;
    await SettingsModel.deleteMany({});

    await settingsRepository.saveInvoicing({
      templates: [],
      splitAdditionalCharges: true,
      certificateSignatureName: '',
      certificateSignatureTitle: '',
      certificateSignatureKey: '',
    });

    await expect(settingsRepository.invoiceSendingMode()).resolves.toBe('hold');
  });
});

describe('clearing a job’s approval bell', () => {
  const JOB = '64a000000000000000000001';
  const OTHER_JOB = '64a000000000000000000002';

  async function seedPeople() {
    const office = new mongoose.Types.ObjectId();
    const ops = new mongoose.Types.ObjectId();
    const customer = new mongoose.Types.ObjectId();
    await UserModel.collection.insertMany([
      { _id: office, roles: ['office-staff'], status: 'active', name: 'Priya' },
      { _id: ops, roles: ['operations'], status: 'active', name: 'Dee' },
      { _id: customer, roles: ['customer-administrator'], status: 'active', name: 'Angela' },
    ]);
    return { office, ops, customer };
  }

  function bell(userId: mongoose.Types.ObjectId, subjectKey: string) {
    return {
      userId,
      subjectKey,
      category: 'invoice',
      severity: 'action',
      title: 't',
      body: 'b',
      href: '/admin/invoices',
      at: new Date(),
      readAt: null,
    };
  }

  it('marks that job’s bells read for the office, and nothing else', async () => {
    if (!reachable) return;
    const { office, ops, customer } = await seedPeople();
    await NotificationModel.collection.insertMany([
      bell(office, `invoice-approval:${JOB}:aaa`),
      bell(ops, `invoice-approval:${JOB}:aaa`),
      bell(office, `invoice-approval:${JOB}:bbb+ccc`),
      bell(office, `invoice-approval:${OTHER_JOB}:ddd`),
      bell(office, `auto-invoice-held:${JOB}`),
      // A customer never gets one, but a stray row must not be touched either.
      bell(customer, `invoice-approval:${JOB}:aaa`),
    ]);

    const changed = await notificationRepository.markSubjectsRead(`invoice-approval:${JOB}:`);

    expect(changed).toBe(3);
    const unread = await NotificationModel.find({ readAt: null }, { subjectKey: 1, userId: 1 })
      .lean<Array<{ subjectKey: string; userId: mongoose.Types.ObjectId }>>();
    expect(unread.map((row) => row.subjectKey).sort()).toEqual([
      `auto-invoice-held:${JOB}`,
      `invoice-approval:${JOB}:aaa`,
      `invoice-approval:${OTHER_JOB}:ddd`,
    ]);
    expect(unread.find((row) => row.subjectKey === `invoice-approval:${JOB}:aaa`)?.userId).toEqual(
      customer,
    );
  });

  /*
   * 1 Dec live QA — marked read only, the centre kept listing "Job #61497 —
   * invoice waiting for approval… press Approve & send" after it was sent.
   */
  it('rewords them as done, read or not, so the centre stops asking', async () => {
    if (!reachable) return;
    const { office, ops } = await seedPeople();
    await NotificationModel.collection.insertMany([
      { ...bell(office, `invoice-approval:${JOB}:aaa`), jobNumber: 61_497 },
      { ...bell(ops, `invoice-approval:${JOB}:aaa`), jobNumber: 61_497, readAt: new Date() },
      { ...bell(office, `invoice-approval:${OTHER_JOB}:ddd`), jobNumber: 61_498 },
    ]);

    await notificationRepository.markSubjectsRead(`invoice-approval:${JOB}:`, {
      title: 'invoice sent',
      body: 'Gone to the customer.',
    });

    const rows = await NotificationModel.find({}, { subjectKey: 1, title: 1, body: 1, severity: 1, readAt: 1 })
      .sort({ subjectKey: 1 })
      .lean<Array<{ subjectKey: string; title: string; body: string; severity: string; readAt: Date | null }>>();
    const resolved = rows.filter((row) => row.subjectKey.startsWith(`invoice-approval:${JOB}:`));
    expect(resolved).toHaveLength(2);
    for (const row of resolved) {
      expect(row).toMatchObject({ title: 'Job #61497 — invoice sent', body: 'Gone to the customer.', severity: 'info' });
      expect(row.readAt).not.toBeNull();
    }
    // Another job's bell is untouched.
    expect(rows.find((row) => row.subjectKey.includes(OTHER_JOB))).toMatchObject({ title: 't', readAt: null });
  });

  it('treats the prefix literally — a dot or a plus is not a pattern', async () => {
    if (!reachable) return;
    const { office } = await seedPeople();
    await NotificationModel.collection.insertMany([bell(office, 'invoice-approvalX64a')]);

    await expect(notificationRepository.markSubjectsRead('invoice-approval.')).resolves.toBe(0);
    await expect(notificationRepository.markSubjectsRead('')).resolves.toBe(0);
  });
});

describe('the Invoices page counts', () => {
  it('counts waiting for approval and awaiting a PO, and nothing else', async () => {
    if (!reachable) return;
    const base = {
      kind: 'base',
      accountId: new mongoose.Types.ObjectId(),
      accountName: 'Clarendon Homes',
      brandId: new mongoose.Types.ObjectId(),
    };
    await InvoiceModel.collection.insertMany([
      { ...base, invoiceNumber: 1, status: 'draft' },
      { ...base, invoiceNumber: 2, status: 'draft' },
      { ...base, invoiceNumber: 3, status: 'awaiting-po' },
      { ...base, invoiceNumber: 4, status: 'sent' },
      { ...base, invoiceNumber: 5, status: 'unknown' },
    ]);

    await expect(invoiceRepository.counts()).resolves.toEqual({
      waitingForApproval: 2,
      awaitingPo: 1,
    });
  });
});
