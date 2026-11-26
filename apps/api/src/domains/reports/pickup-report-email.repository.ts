import type { PickupReportSend } from '@plastago/shared';
import mongoose from 'mongoose';
import { PickupReportSendModel, PickupReportSettingModel } from './pickup-report-email.model.js';

/**
 * Storage for the monthly pickup report email (Matt, 16 Nov). The only module
 * that touches its two collections.
 */

export interface PickupReportSetting {
  accountId: string;
  enabled: boolean;
  emails: string[];
  freightItemIds: string[];
}

export type FinishedStatus = Exclude<PickupReportSend['status'], 'sending'>;

/**
 * A send still marked "sending" this long after it started was cut off — a
 * restart mid-send — and may be tried again.
 */
const STALE_SEND_MS = 30 * 60_000;

const oid = (id: string) => new mongoose.Types.ObjectId(id);

function toSetting(row: {
  accountId: mongoose.Types.ObjectId;
  enabled: boolean;
  emails?: string[] | null;
  freightItemIds?: mongoose.Types.ObjectId[] | null;
}): PickupReportSetting {
  return {
    accountId: row.accountId.toHexString(),
    enabled: row.enabled,
    emails: row.emails ?? [],
    freightItemIds: (row.freightItemIds ?? []).map((id) => id.toHexString()),
  };
}

function isDuplicateKey(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 11000
  );
}

export const pickupReportRepository = {
  async findSetting(accountId: string): Promise<PickupReportSetting | null> {
    if (!mongoose.isValidObjectId(accountId)) return null;
    const row = await PickupReportSettingModel.findOne({ accountId: oid(accountId) }).lean();
    return row ? toSetting(row) : null;
  },

  async saveSetting(
    accountId: string,
    input: { enabled: boolean; emails: readonly string[]; freightItemIds: readonly string[] },
    by: { id: string; name: string },
  ): Promise<void> {
    await PickupReportSettingModel.updateOne(
      { accountId: oid(accountId) },
      {
        $set: {
          enabled: input.enabled,
          emails: [...input.emails],
          freightItemIds: input.freightItemIds.map(oid),
          updatedById: mongoose.isValidObjectId(by.id) ? oid(by.id) : null,
          updatedBy: by.name,
        },
      },
      { upsert: true },
    );
  },

  /** Every customer with the monthly email turned on. */
  async enabledSettings(): Promise<PickupReportSetting[]> {
    const rows = await PickupReportSettingModel.find({ enabled: true }).lean();
    return rows.map(toSetting);
  },

  async recentSends(accountId: string, limit: number): Promise<PickupReportSend[]> {
    if (!mongoose.isValidObjectId(accountId)) return [];
    const rows = await PickupReportSendModel.find({ accountId: oid(accountId) })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    return rows.map((row) => ({
      month: row.month,
      trigger: row.trigger,
      status: row.status,
      recipients: row.recipients,
      pickups: row.pickups,
      by: row.by ?? null,
      note: row.note ?? null,
      at: (row.updatedAt ?? row.createdAt).toISOString(),
    }));
  },

  /**
   * Claims a customer's AUTOMATIC send for a month. The id to finish it with,
   * or null when it is already done — sent, skipped, switched off — or another
   * server is sending it right now.
   *
   * A failed send, or one cut off mid-way, is claimed again: that is the retry
   * on the days after the 1st.
   */
  async claimScheduled(accountId: string, month: string): Promise<string | null> {
    try {
      const created = await PickupReportSendModel.create({
        accountId: oid(accountId),
        month,
        trigger: 'schedule',
        status: 'sending',
      });
      return created._id.toHexString();
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }

    const retried = await PickupReportSendModel.findOneAndUpdate(
      {
        accountId: oid(accountId),
        month,
        trigger: 'schedule',
        $or: [
          { status: 'failed' },
          { status: 'sending', updatedAt: { $lt: new Date(Date.now() - STALE_SEND_MS) } },
        ],
      },
      { $set: { status: 'sending', note: null } },
      { new: true },
    ).lean();
    return retried ? retried._id.toHexString() : null;
  },

  /** An office "Send now" — never limited, always recorded. */
  async startOfficeSend(
    accountId: string,
    month: string,
    by: { id: string; name: string },
  ): Promise<string> {
    const created = await PickupReportSendModel.create({
      accountId: oid(accountId),
      month,
      trigger: 'office',
      status: 'sending',
      byId: mongoose.isValidObjectId(by.id) ? oid(by.id) : null,
      by: by.name,
    });
    return created._id.toHexString();
  },

  async finishSend(
    id: string,
    outcome: {
      status: FinishedStatus;
      recipients: readonly string[];
      pickups: number;
      note: string | null;
    },
  ): Promise<void> {
    await PickupReportSendModel.updateOne(
      { _id: oid(id) },
      {
        $set: {
          status: outcome.status,
          recipients: [...outcome.recipients],
          pickups: outcome.pickups,
          note: outcome.note,
        },
      },
    );
  },
};
