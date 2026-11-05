import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { settleModelInit } from '../src/db/mongo.js';
import { authRepository } from '../src/domains/auth/auth.repository.js';
import {
  PasswordLinkModel,
  StaffCredentialModel,
  TrustedDeviceModel,
} from '../src/domains/auth/password.model.js';
import { passwordRepository } from '../src/domains/auth/password.repository.js';

/**
 * Staff passwords on a real database (Matt, 2 Nov) — the guarantees a fake
 * cannot show: the lock under concurrent guesses, a link spent exactly once
 * under a double click, and the session flags on Better Auth's own rows.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_password_test';

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    reachable = true;
    await settleModelInit();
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
    StaffCredentialModel.deleteMany({}),
    PasswordLinkModel.deleteMany({}),
    TrustedDeviceModel.deleteMany({}),
    mongoose.connection.db!.collection('session').deleteMany({}),
  ]);
});

const USER = new mongoose.Types.ObjectId().toHexString();

describe('the password lock', () => {
  it('locks on the fifth wrong guess exactly once, however many arrive together', async ({
    skip,
  }) => {
    if (!reachable) skip();
    await passwordRepository.setPassword(USER, 'hash', new Date());
    const lockUntil = new Date(Date.now() + 15 * 60 * 1000);

    const results = await Promise.all(
      Array.from({ length: 5 }, () => passwordRepository.recordFailure(USER, 5, lockUntil)),
    );

    expect(results.filter((r) => r.justLocked)).toHaveLength(1);
    const stored = await passwordRepository.findCredential(USER);
    expect(stored?.lockedUntil?.getTime()).toBe(lockUntil.getTime());
    expect(stored?.failedAttempts).toBe(0);
  });

  it('a new password clears the lock and the count', async ({ skip }) => {
    if (!reachable) skip();
    await passwordRepository.setPassword(USER, 'hash', new Date());
    await passwordRepository.recordFailure(USER, 1, new Date(Date.now() + 60_000));

    await passwordRepository.setPassword(USER, 'new-hash', new Date());

    expect(await passwordRepository.findCredential(USER)).toMatchObject({
      passwordHash: 'new-hash',
      failedAttempts: 0,
      lockedUntil: null,
    });
  });
});

describe('a set-password link', () => {
  it('is spent exactly once, however many uses arrive together', async ({ skip }) => {
    if (!reachable) skip();
    await passwordRepository.createLink({
      userId: USER,
      tokenHash: 'digest-1',
      purpose: 'set',
      expiresAt: new Date(Date.now() + 60_000),
      requestIp: null,
    });
    const link = await passwordRepository.findLink('digest-1');

    const uses = await Promise.all(
      Array.from({ length: 6 }, () => passwordRepository.useLink(link!.id, new Date())),
    );
    expect(uses.filter(Boolean)).toHaveLength(1);
  });

  it('cannot be spent once it has expired', async ({ skip }) => {
    if (!reachable) skip();
    await passwordRepository.createLink({
      userId: USER,
      tokenHash: 'digest-2',
      purpose: 'reset',
      expiresAt: new Date(Date.now() - 1000),
      requestIp: null,
    });
    const link = await passwordRepository.findLink('digest-2');
    expect(await passwordRepository.useLink(link!.id, new Date())).toBe(false);
  });
});

describe('a trusted PC', () => {
  it('is found while live, ignored once expired, and forgotten on demand', async ({ skip }) => {
    if (!reachable) skip();
    const now = new Date();
    await passwordRepository.trustDevice({
      userId: USER,
      tokenHash: 'live',
      expiresAt: new Date(now.getTime() + 60_000),
      userAgent: 'x',
      ip: null,
    });
    await passwordRepository.trustDevice({
      userId: USER,
      tokenHash: 'old',
      expiresAt: new Date(now.getTime() - 1000),
      userAgent: 'x',
      ip: null,
    });

    expect(await passwordRepository.findTrustedDevice('live', now)).toMatchObject({ userId: USER });
    expect(await passwordRepository.findTrustedDevice('old', now)).toBeNull();

    await passwordRepository.forgetDevices(USER);
    expect(await passwordRepository.findTrustedDevice('live', now)).toBeNull();
  });

  it('expires on its own — MongoDB holds a TTL index on expiresAt', async ({ skip }) => {
    if (!reachable) skip();
    const indexes = await TrustedDeviceModel.collection.indexes();
    expect(indexes.find((index) => index.name === 'expiry_ttl')?.expireAfterSeconds).toBe(0);
  });
});

describe('the session flags', () => {
  it('marks a session as password-verified by its token, and reads both facts in one go', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const sessions = mongoose.connection.db!.collection('session');
    const { insertedId } = await sessions.insertOne({
      token: 'tok-1',
      userId: new mongoose.Types.ObjectId(USER),
      activeRole: 'driver',
    });

    expect(await authRepository.findSessionState(insertedId.toHexString())).toEqual({
      activeRole: 'driver',
      passwordVerified: false,
    });
    expect(await authRepository.markSessionPasswordVerified('tok-1', new Date())).toBe(true);
    expect((await authRepository.findSessionState(insertedId.toHexString())).passwordVerified).toBe(
      true,
    );
  });

  it('ends every session of one person, and nobody else’s', async ({ skip }) => {
    if (!reachable) skip();
    const sessions = mongoose.connection.db!.collection('session');
    const other = new mongoose.Types.ObjectId();
    await sessions.insertMany([
      { token: 'a', userId: new mongoose.Types.ObjectId(USER) },
      { token: 'b', userId: new mongoose.Types.ObjectId(USER) },
      { token: 'c', userId: other },
    ]);

    expect(await authRepository.deleteSessionsForUser(USER)).toBe(2);
    expect(await sessions.countDocuments({ userId: other })).toBe(1);
  });
});
