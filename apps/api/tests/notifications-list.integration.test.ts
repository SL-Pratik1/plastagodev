import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NotificationModel } from '../src/domains/notifications/notification.model.js';
import { notificationRepository } from '../src/domains/notifications/notification.repository.js';
import { ListNotificationsQuerySchema } from '../src/domains/notifications/notification.schemas.js';

/**
 * The read/unread filters on a notification list, against a real Mongo.
 *
 * ── Why this is here ──────────────────────────────────────────────────────
 * The shell's bell asked for `read=unread` and the console centre's filter
 * sent `read=…`, but the API only knew `unreadOnly`, and the query schema
 * drops unknown keys without a word. So the bell listed the newest six read
 * or not — "Nothing new" sat above three old items — and "Unread only" in the
 * centre changed nothing. A faked repository accepts any filter, so only a
 * real query shows which rows come back.
 *
 * Its own database, dropped afterwards. Skips where there is no Mongo.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_notify_list_test';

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

const OWNER = new mongoose.Types.ObjectId();

beforeEach(async () => {
  if (!reachable) return;
  await NotificationModel.deleteMany({});
  await NotificationModel.collection.insertMany(
    [
      { title: 'Pickup coming up', body: 'Lot 31 Fairwater Drive, Harris Park', readAt: null },
      { title: 'Diversion certificate ready', body: 'Lot 12, North Parramatta', readAt: null },
      {
        title: 'Job completed',
        body: 'Collected and weighed.',
        jobNumber: 61313,
        readAt: new Date('2026-09-10T02:00:00Z'),
      },
    ].map((row, index) => ({
      jobNumber: null,
      ...row,
      userId: OWNER,
      category: 'queue',
      severity: 'info',
      href: '/portal/jobs',
      subjectKey: `test:${String(index)}`,
      at: new Date(Date.UTC(2026, 9, 28 - index)),
    })),
  );
});

/** Through the request schema, exactly as the router parses a query string. */
async function titles(query: Record<string, string>): Promise<string[]> {
  const parsed = ListNotificationsQuerySchema.parse({ page: '1', pageSize: '6', ...query });
  const { data } = await notificationRepository.list(OWNER.toHexString(), parsed);
  return data.map((item) => item.title);
}

describe('the bell lists only what is unread', () => {
  it('unreadOnly=true leaves out what has been read', async ({ skip }) => {
    if (!reachable) skip();

    expect(await titles({ unreadOnly: 'true' })).toEqual([
      'Pickup coming up',
      'Diversion certificate ready',
    ]);
  });
});

describe("the centre's Read filter", () => {
  it('read=unread lists only the unread', async ({ skip }) => {
    if (!reachable) skip();

    expect(await titles({ read: 'unread' })).toEqual([
      'Pickup coming up',
      'Diversion certificate ready',
    ]);
  });

  it('read=read lists only the read', async ({ skip }) => {
    if (!reachable) skip();

    expect(await titles({ read: 'read' })).toEqual(['Job completed']);
  });

  it('no filter lists everything', async ({ skip }) => {
    if (!reachable) skip();

    expect(await titles({})).toHaveLength(3);
  });

  it('refuses a value it does not know rather than ignoring it', () => {
    expect(ListNotificationsQuerySchema.safeParse({ read: 'all' }).success).toBe(false);
  });
});

describe("the centre's search box", () => {
  it('finds a word in the title, whatever its case', async ({ skip }) => {
    if (!reachable) skip();

    expect(await titles({ q: 'CERTIFICATE' })).toEqual(['Diversion certificate ready']);
  });

  it('finds part of a word', async ({ skip }) => {
    if (!reachable) skip();

    expect(await titles({ q: 'divers' })).toEqual(['Diversion certificate ready']);
  });

  it('finds a word that is only in the body', async ({ skip }) => {
    if (!reachable) skip();

    expect(await titles({ q: 'parramatta' })).toEqual(['Diversion certificate ready']);
  });

  it('finds a job by its number, with or without the #', async ({ skip }) => {
    if (!reachable) skip();

    expect(await titles({ q: '61313' })).toEqual(['Job completed']);
    expect(await titles({ q: '#61313' })).toEqual(['Job completed']);
  });

  it('combines with the Read filter', async ({ skip }) => {
    if (!reachable) skip();

    expect(await titles({ q: '61313', read: 'unread' })).toEqual([]);
    expect(await titles({ q: 'lot', read: 'unread' })).toEqual([
      'Pickup coming up',
      'Diversion certificate ready',
    ]);
  });

  it('searches for brackets and dots instead of obeying them', async ({ skip }) => {
    if (!reachable) skip();

    expect(await titles({ q: '(' })).toEqual([]);
    expect(await titles({ q: '.*' })).toEqual([]);
  });

  it('finds nothing for a word that is not there', async ({ skip }) => {
    if (!reachable) skip();

    expect(await titles({ q: 'invoice' })).toEqual([]);
  });

  it('refuses a search longer than the box allows', () => {
    expect(ListNotificationsQuerySchema.safeParse({ q: 'x'.repeat(121) }).success).toBe(false);
  });
});
