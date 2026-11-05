import type { Role } from '@plastago/shared';
import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { settleModelInit } from '../src/db/mongo.js';
import { SMS_TEMPLATES_COLLECTION } from '../src/domains/sms-templates/sms-template.model.js';
import { smsTemplateService } from '../src/domains/sms-templates/sms-template.service.js';
import { buildJobCancelledSms } from '../src/integrations/notice-messages.js';
import { setSmsTemplateOverrides } from '../src/integrations/sms-templates/overrides.js';

/**
 * SMS templates on a real database (Matt, 5 Nov): an edit is stored once per
 * text, loaded into the texts, and deleted on reset.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_sms_templates_test';
const ADMIN = {
  userId: '000000000000000000000001',
  name: 'Matt',
  roles: ['super-admin'] as Role[],
};
const job = { jobNumber: 9, siteName: '12 Smith St', when: 'Thu', accountName: 'Acme' };

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    await settleModelInit();
    reachable = true;
  } catch {
    reachable = false;
  }
});

afterEach(async () => {
  setSmsTemplateOverrides(new Map());
  if (reachable)
    await mongoose.connection.db!.collection(SMS_TEMPLATES_COLLECTION).deleteMany({});
});

afterAll(async () => {
  if (reachable) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

describe('an edited text on a real database', () => {
  it('is stored once however often it is saved, and reaches the text', async ({ skip }) => {
    if (!reachable) skip();

    await smsTemplateService.save('job-cancelled', { body: 'Off: {{siteName}}' }, ADMIN);
    await smsTemplateService.save('job-cancelled', { body: 'Cancelled: {{siteName}}' }, ADMIN);

    expect(
      await mongoose.connection.db!.collection(SMS_TEMPLATES_COLLECTION).countDocuments(),
    ).toBe(1);

    // As a fresh boot would: nothing in memory, then loaded from the database.
    setSmsTemplateOverrides(new Map());
    await smsTemplateService.loadOverrides();
    expect(buildJobCancelledSms('0412345678', job).body).toBe('Cancelled: 12 Smith St');
  });

  it('is deleted on reset, and the built-in wording returns', async ({ skip }) => {
    if (!reachable) skip();
    await smsTemplateService.save('job-cancelled', { body: 'Off: {{siteName}}' }, ADMIN);

    await smsTemplateService.reset('job-cancelled', ADMIN);

    expect(
      await mongoose.connection.db!.collection(SMS_TEMPLATES_COLLECTION).countDocuments(),
    ).toBe(0);
    expect(buildJobCancelledSms('0412345678', job).body).toMatch(/^PlastaGo: the pickup at/);
  });

  it('keeps one row per text even when two saves race', async ({ skip }) => {
    if (!reachable) skip();
    // The unique index is what holds this, so it must exist before the race.
    await mongoose.connection.db!.collection(SMS_TEMPLATES_COLLECTION).createIndex(
      { key: 1 },
      { unique: true, name: 'sms_template_key_unique' },
    );

    await Promise.allSettled([
      smsTemplateService.save('job-moved', { body: 'A {{siteName}}' }, ADMIN),
      smsTemplateService.save('job-moved', { body: 'B {{siteName}}' }, ADMIN),
    ]);

    expect(
      await mongoose.connection
        .db!.collection(SMS_TEMPLATES_COLLECTION)
        .countDocuments({ key: 'job-moved' }),
    ).toBe(1);
  });
});
