import type { Role } from '@plastago/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Email templates (Matt, 2 Nov) — who may change them, what an edit is held
 * to, and that a save reaches the emails at once.
 */

const store = vi.hoisted(() => ({
  rows: new Map<
    string,
    {
      key: string;
      subject: string;
      body: string;
      buttonLabel: string | null;
      updatedBy: string;
      updatedAt: Date;
    }
  >(),
  sent: [] as Array<{ to: string; subject: string; html: string }>,
  mailFails: false,
}));

vi.mock('../src/domains/email-templates/email-template.repository.js', () => ({
  emailTemplateRepository: {
    list: () => Promise.resolve([...store.rows.values()]),
    save: (
      key: string,
      input: { subject: string; body: string; buttonLabel: string | null },
      by: string,
    ) => {
      store.rows.set(key, {
        key,
        ...input,
        updatedBy: by,
        updatedAt: new Date('2026-11-03T05:00:00Z'),
      });
      return Promise.resolve();
    },
    remove: (key: string) => {
      store.rows.delete(key);
      return Promise.resolve();
    },
  },
}));

vi.mock('../src/integrations/messaging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/integrations/messaging.js')>();
  return {
    ...actual,
    getMailer: () => ({
      name: 'test',
      send: (email: { to: string; subject: string; html: string }) => {
        if (store.mailFails) return Promise.reject(new Error('Graph down'));
        store.sent.push(email);
        return Promise.resolve();
      },
    }),
  };
});

vi.mock('../src/domains/auth/auth.repository.js', () => ({
  authRepository: {
    findUserById: (id: string) =>
      Promise.resolve(id === 'admin1' ? { id, email: 'matt@plastago.com.au', name: 'Matt' } : null),
  },
}));

const { emailTemplateService } =
  await import('../src/domains/email-templates/email-template.service.js');
const { setTemplateOverrides } = await import('../src/integrations/email-templates/overrides.js');
const { buildJobCancelledEmail } = await import('../src/integrations/notice-messages.js');

const ADMIN = { userId: 'admin1', name: 'Matt', roles: ['super-admin'] as Role[] };
const OPERATIONS = { userId: 'ops1', name: 'Renee', roles: ['operations'] as Role[] };

const CANCELLED = {
  subject: 'Cancelled — {{siteName}}',
  body: 'Sorry, **{{siteName}}** is off.',
  buttonLabel: null,
};
const job = { jobNumber: 9, siteName: '12 Smith St', when: 'Thu', accountName: 'Acme' };

beforeEach(() => {
  store.rows.clear();
  store.sent = [];
  store.mailFails = false;
});

afterEach(() => {
  setTemplateOverrides(new Map());
});

describe('who may do what', () => {
  it('keeps every action to a Super Admin', async () => {
    await expect(emailTemplateService.list(OPERATIONS)).rejects.toMatchObject({ status: 403 });
    await expect(
      emailTemplateService.save('job-cancelled', CANCELLED, OPERATIONS),
    ).rejects.toMatchObject({ status: 403 });
    expect(() => emailTemplateService.preview('job-cancelled', CANCELLED, OPERATIONS)).toThrow();
  });
});

describe('the list', () => {
  it('has every email, with its default and its tags', async () => {
    const list = await emailTemplateService.list(ADMIN);

    expect(list).toHaveLength(25);
    const invoice = list.find((template) => template.key === 'invoice');
    expect(invoice).toMatchObject({
      edited: false,
      hasButton: true,
      hasSubject: true,
      group: 'customers',
    });
    expect(invoice?.current).toEqual(invoice?.defaults);
    expect(invoice?.tags.find((tag) => tag.name === 'purchaseOrder')).toMatchObject({
      optional: true,
    });
    expect(list.find((template) => template.key === 'footer')).toMatchObject({ hasSubject: false });
  });
});

describe('saving an edit', () => {
  it('stores it, names who saved it, and the emails use it straight away', async () => {
    const saved = await emailTemplateService.save('job-cancelled', CANCELLED, ADMIN);

    expect(saved).toMatchObject({ edited: true, updatedBy: 'Matt', current: CANCELLED });
    const email = buildJobCancelledEmail('a@b.com', job);
    expect(email.subject).toBe('Cancelled — 12 Smith St');
    expect(email.html).toContain('Sorry, <strong>12 Smith St</strong> is off.');
  });

  it('refuses an edit that breaks the email, saying where', async () => {
    await expect(
      emailTemplateService.save(
        'sign-in-code',
        { subject: 'Your code', body: 'Hello', buttonLabel: null },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 422, issues: [{ path: 'body' }] });
    expect(store.rows.size).toBe(0);
  });

  it('goes back to the built-in wording on reset', async () => {
    await emailTemplateService.save('job-cancelled', CANCELLED, ADMIN);
    const reset = await emailTemplateService.reset('job-cancelled', ADMIN);

    expect(reset.edited).toBe(false);
    expect(buildJobCancelledEmail('a@b.com', job).subject).toBe('Pickup cancelled — 12 Smith St');
  });
});

describe('preview and test', () => {
  it('previews an unsaved edit with sample details, and saves nothing', () => {
    const preview = emailTemplateService.preview('job-cancelled', CANCELLED, ADMIN);

    expect(preview.subject).toBe('Cancelled — Lot 214, 46 Allambie Circuit');
    expect(preview.html).toContain('<strong>Lot 214, 46 Allambie Circuit</strong>');
    expect(store.rows.size).toBe(0);
  });

  it('sends a marked test to the Super Admin’s own address', async () => {
    const result = await emailTemplateService.sendTest('job-cancelled', CANCELLED, ADMIN);

    expect(result).toEqual({ sentTo: 'matt@plastago.com.au' });
    expect(store.sent).toEqual([
      expect.objectContaining({
        to: 'matt@plastago.com.au',
        subject: '[Test] Cancelled — Lot 214, 46 Allambie Circuit',
      }),
    ]);
  });

  it('says so when the test cannot be sent', async () => {
    store.mailFails = true;
    await expect(
      emailTemplateService.sendTest('job-cancelled', CANCELLED, ADMIN),
    ).rejects.toMatchObject({
      status: 503,
    });
  });
});
