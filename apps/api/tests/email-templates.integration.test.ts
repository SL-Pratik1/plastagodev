import type { Role } from '@plastago/shared';
import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { settleModelInit } from '../src/db/mongo.js';
import { EMAIL_TEMPLATES_COLLECTION } from '../src/domains/email-templates/email-template.model.js';
import { emailTemplateService } from '../src/domains/email-templates/email-template.service.js';
import { setTemplateOverrides } from '../src/integrations/email-templates/overrides.js';
import { buildPasswordChangedEmail } from '../src/integrations/password-messages.js';

/**
 * Email templates on a real database (Matt, 2 Nov): an edit is stored once
 * per email, loaded into the emails, and deleted on reset.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_email_templates_test';
const ADMIN = {
  userId: '000000000000000000000001',
  name: 'Matt',
  roles: ['super-admin'] as Role[],
};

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
  setTemplateOverrides(new Map());
  if (reachable)
    await mongoose.connection.db!.collection(EMAIL_TEMPLATES_COLLECTION).deleteMany({});
});

afterAll(async () => {
  if (reachable) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

describe('an edited email on a real database', () => {
  it('is stored once however often it is saved, and reaches the email', async ({ skip }) => {
    if (!reachable) skip();
    const edit = {
      subject: 'Password changed — {{brandName}}',
      body: 'Hi {{name}}, your password just changed.',
      buttonLabel: null,
    };

    await emailTemplateService.save('password-changed', edit, ADMIN);
    await emailTemplateService.save(
      'password-changed',
      { ...edit, body: 'Hi {{name}}, it changed.' },
      ADMIN,
    );

    expect(
      await mongoose.connection.db!.collection(EMAIL_TEMPLATES_COLLECTION).countDocuments(),
    ).toBe(1);

    // As a fresh boot would: nothing in memory, then loaded from the database.
    setTemplateOverrides(new Map());
    await emailTemplateService.loadOverrides();
    const email = buildPasswordChangedEmail('a@b.com', { name: 'Renee' });
    expect(email.subject).toBe('Password changed — PlastaGo');
    expect(email.text).toContain('Hi Renee, it changed.');
  });

  it('is deleted on reset, and the built-in wording returns', async ({ skip }) => {
    if (!reachable) skip();
    await emailTemplateService.save(
      'password-changed',
      { subject: 'Changed', body: 'Changed, {{name}}.', buttonLabel: null },
      ADMIN,
    );

    await emailTemplateService.reset('password-changed', ADMIN);

    expect(
      await mongoose.connection.db!.collection(EMAIL_TEMPLATES_COLLECTION).countDocuments(),
    ).toBe(0);
    expect(buildPasswordChangedEmail('a@b.com', { name: 'Renee' }).subject).toBe(
      'Your PlastaGo password was changed',
    );
  });
});
