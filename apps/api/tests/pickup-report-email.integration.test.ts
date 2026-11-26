import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  PickupReportSendModel,
  PickupReportSettingModel,
} from '../src/domains/reports/pickup-report-email.model.js';
import { pickupReportRepository } from '../src/domains/reports/pickup-report-email.repository.js';

/**
 * The monthly pickup report's once-a-month guarantee, on a real database
 * (Matt, 16 Nov). The service tests stand a fake in for this; what is pinned
 * here is the unique index itself — two servers, or a restart, cannot send a
 * customer the same month twice — and the retry of a failed or cut-off send.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_pickup_report_test';

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    await PickupReportSendModel.syncIndexes();
    await PickupReportSettingModel.syncIndexes();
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
  await PickupReportSendModel.deleteMany({});
  await PickupReportSettingModel.deleteMany({});
});

const ACCOUNT = new mongoose.Types.ObjectId().toHexString();
const OFFICE = { id: new mongoose.Types.ObjectId().toHexString(), name: 'Priya Raman' };

describe('the automatic send, once a month', () => {
  it('lets one claim through, however many ask at once', async (context) => {
    if (!reachable) context.skip();

    const claims = await Promise.all(
      Array.from({ length: 5 }, () => pickupReportRepository.claimScheduled(ACCOUNT, '2026-10')),
    );

    expect(claims.filter((claim) => claim !== null)).toHaveLength(1);
  });

  it('does not claim a month already sent or skipped', async (context) => {
    if (!reachable) context.skip();
    const id = await pickupReportRepository.claimScheduled(ACCOUNT, '2026-10');
    if (!id) throw new Error('expected a claim');
    await pickupReportRepository.finishSend(id, {
      status: 'sent',
      recipients: ['a@b.com'],
      pickups: 3,
      note: null,
    });

    expect(await pickupReportRepository.claimScheduled(ACCOUNT, '2026-10')).toBeNull();
    // A different month is its own send.
    expect(await pickupReportRepository.claimScheduled(ACCOUNT, '2026-11')).not.toBeNull();
  });

  it('claims a failed send again — the next day’s retry', async (context) => {
    if (!reachable) context.skip();
    const id = await pickupReportRepository.claimScheduled(ACCOUNT, '2026-10');
    if (!id) throw new Error('expected a claim');
    await pickupReportRepository.finishSend(id, {
      status: 'failed',
      recipients: [],
      pickups: 3,
      note: 'down',
    });

    expect(await pickupReportRepository.claimScheduled(ACCOUNT, '2026-10')).toBe(id);
  });

  it('claims a send cut off half an hour ago, but not one still going', async (context) => {
    if (!reachable) context.skip();
    const id = await pickupReportRepository.claimScheduled(ACCOUNT, '2026-10');
    if (!id) throw new Error('expected a claim');
    expect(await pickupReportRepository.claimScheduled(ACCOUNT, '2026-10')).toBeNull();

    await PickupReportSendModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(id) },
      { $set: { updatedAt: new Date(Date.now() - 31 * 60_000) } },
    );
    expect(await pickupReportRepository.claimScheduled(ACCOUNT, '2026-10')).toBe(id);
  });

  it('never limits the office’s "Send now", and lists sends newest first', async (context) => {
    if (!reachable) context.skip();
    const automatic = await pickupReportRepository.claimScheduled(ACCOUNT, '2026-10');
    if (!automatic) throw new Error('expected a claim');
    await pickupReportRepository.finishSend(automatic, {
      status: 'sent',
      recipients: ['a@b.com'],
      pickups: 3,
      note: null,
    });
    const first = await pickupReportRepository.startOfficeSend(ACCOUNT, '2026-10', OFFICE);
    await pickupReportRepository.finishSend(first, {
      status: 'sent',
      recipients: ['a@b.com'],
      pickups: 3,
      note: null,
    });
    const second = await pickupReportRepository.startOfficeSend(ACCOUNT, '2026-10', OFFICE);
    await pickupReportRepository.finishSend(second, {
      status: 'skipped',
      recipients: [],
      pickups: 0,
      note: 'none',
    });

    const recent = await pickupReportRepository.recentSends(ACCOUNT, 5);
    expect(recent).toHaveLength(3);
    expect(recent[0]).toMatchObject({ trigger: 'office', status: 'skipped', by: 'Priya Raman' });
  });
});

describe('the setting', () => {
  it('is one row per customer, updated in place', async (context) => {
    if (!reachable) context.skip();
    const items = [new mongoose.Types.ObjectId().toHexString()];

    await pickupReportRepository.saveSetting(
      ACCOUNT,
      { enabled: true, emails: ['a@b.com'], freightItemIds: items },
      OFFICE,
    );
    await pickupReportRepository.saveSetting(
      ACCOUNT,
      { enabled: false, emails: ['c@d.com'], freightItemIds: [] },
      OFFICE,
    );

    expect(await PickupReportSettingModel.countDocuments({})).toBe(1);
    expect(await pickupReportRepository.findSetting(ACCOUNT)).toEqual({
      accountId: ACCOUNT,
      enabled: false,
      emails: ['c@d.com'],
      freightItemIds: [],
    });
    expect(await pickupReportRepository.enabledSettings()).toHaveLength(0);
  });
});
