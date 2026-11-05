import mongoose from 'mongoose';
import { PasswordLinkModel, StaffCredentialModel, TrustedDeviceModel } from './password.model.js';

/**
 * Repository for staff passwords, set-password links and trusted PCs
 * (Matt, 2 Nov). Ids cross this boundary as hex strings; the secrets never
 * arrive here at all — only their digests.
 */

const id = (value: string) => new mongoose.Types.ObjectId(value);

export interface CredentialRecord {
  passwordHash: string;
  passwordSetAt: Date;
  failedAttempts: number;
  lockedUntil: Date | null;
}

export interface PasswordLinkRecord {
  id: string;
  userId: string;
  purpose: 'set' | 'reset';
  expiresAt: Date;
  usedAt: Date | null;
}

export interface TrustedDeviceRecord {
  id: string;
  userId: string;
  expiresAt: Date;
}

export const passwordRepository = {
  /* ── The password ──────────────────────────────────────────────────── */

  async findCredential(userId: string): Promise<CredentialRecord | null> {
    if (!mongoose.isValidObjectId(userId)) return null;
    return StaffCredentialModel.findOne({ userId: id(userId) })
      .select({ passwordHash: 1, passwordSetAt: 1, failedAttempts: 1, lockedUntil: 1 })
      .lean<CredentialRecord>()
      .exec();
  },

  /** Sets (or replaces) the password, and clears any lock — it was just proven. */
  async setPassword(userId: string, passwordHash: string, at: Date): Promise<void> {
    await StaffCredentialModel.updateOne(
      { userId: id(userId) },
      { $set: { passwordHash, passwordSetAt: at, failedAttempts: 0, lockedUntil: null } },
      { upsert: true },
    ).exec();
  },

  /**
   * Counts one wrong password, atomically, and locks the account on the
   * `maxAttempts`-th. Returns true only for the request that LOCKED it, so the
   * owner is emailed once, not once per further guess.
   *
   * One pipeline update: two guesses arriving together must count twice, and
   * neither may read a count the other is about to change.
   */
  async recordFailure(
    userId: string,
    maxAttempts: number,
    lockUntil: Date,
  ): Promise<{ justLocked: boolean }> {
    const reached = { $gte: [{ $add: ['$failedAttempts', 1] }, maxAttempts] };
    const updated = await StaffCredentialModel.findOneAndUpdate(
      { userId: id(userId) },
      [
        {
          $set: {
            lockedUntil: { $cond: [reached, lockUntil, '$lockedUntil'] },
            failedAttempts: { $cond: [reached, 0, { $add: ['$failedAttempts', 1] }] },
          },
        },
      ],
      { new: true, projection: { lockedUntil: 1 }, updatePipeline: true },
    )
      .lean<{ lockedUntil: Date | null }>()
      .exec();

    return { justLocked: updated?.lockedUntil?.getTime() === lockUntil.getTime() };
  },

  async clearFailures(userId: string): Promise<void> {
    await StaffCredentialModel.updateOne(
      { userId: id(userId), failedAttempts: { $gt: 0 } },
      { $set: { failedAttempts: 0 } },
    ).exec();
  },

  /* ── Set-password links ────────────────────────────────────────────── */

  async createLink(input: {
    userId: string;
    tokenHash: string;
    purpose: 'set' | 'reset';
    expiresAt: Date;
    requestIp: string | null;
  }): Promise<void> {
    await PasswordLinkModel.create({
      ...input,
      userId: id(input.userId),
      purgeAt: new Date(input.expiresAt.getTime() + 24 * 60 * 60 * 1000),
    });
  },

  async findLink(tokenHash: string): Promise<PasswordLinkRecord | null> {
    const row = await PasswordLinkModel.findOne({ tokenHash })
      .lean<{
        _id: mongoose.Types.ObjectId;
        userId: mongoose.Types.ObjectId;
        purpose: 'set' | 'reset';
        expiresAt: Date;
        usedAt: Date | null;
      }>()
      .exec();
    return row
      ? {
          id: row._id.toHexString(),
          userId: row.userId.toHexString(),
          purpose: row.purpose,
          expiresAt: row.expiresAt,
          usedAt: row.usedAt,
        }
      : null;
  },

  /**
   * Spends a link, atomically. False when it was already spent — the guard
   * against one link setting two passwords, from a double click or a replay.
   */
  async useLink(linkId: string, at: Date): Promise<boolean> {
    if (!mongoose.isValidObjectId(linkId)) return false;
    const result = await PasswordLinkModel.updateOne(
      { _id: id(linkId), usedAt: null, expiresAt: { $gt: at } },
      { $set: { usedAt: at } },
    ).exec();
    return result.modifiedCount === 1;
  },

  /** Retires every unused link of a person's — a newer one, or a new password, supersedes them. */
  async retireLinks(userId: string, at: Date): Promise<void> {
    await PasswordLinkModel.updateMany(
      { userId: id(userId), usedAt: null },
      { $set: { usedAt: at } },
    ).exec();
  },

  async countRecentLinks(userId: string, since: Date): Promise<number> {
    return PasswordLinkModel.countDocuments({
      userId: id(userId),
      createdAt: { $gte: since },
    }).exec();
  },

  /* ── Trusted PCs ───────────────────────────────────────────────────── */

  async trustDevice(input: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
    userAgent: string;
    ip: string | null;
  }): Promise<void> {
    await TrustedDeviceModel.create({ ...input, userId: id(input.userId) });
  },

  /** A live trusted PC by its digest, or null. Expired rows are ignored before MongoDB purges them. */
  async findTrustedDevice(tokenHash: string, now: Date): Promise<TrustedDeviceRecord | null> {
    const row = await TrustedDeviceModel.findOne({ tokenHash, expiresAt: { $gt: now } })
      .lean<{ _id: mongoose.Types.ObjectId; userId: mongoose.Types.ObjectId; expiresAt: Date }>()
      .exec();
    return row
      ? { id: row._id.toHexString(), userId: row.userId.toHexString(), expiresAt: row.expiresAt }
      : null;
  },

  async touchTrustedDevice(deviceId: string, at: Date): Promise<void> {
    if (!mongoose.isValidObjectId(deviceId)) return;
    await TrustedDeviceModel.updateOne({ _id: id(deviceId) }, { $set: { lastUsedAt: at } }).exec();
  },

  /** Forgets every PC a person trusted — on a password change, so a stolen laptop stops working. */
  async forgetDevices(userId: string): Promise<void> {
    await TrustedDeviceModel.deleteMany({ userId: id(userId) }).exec();
  },
};
