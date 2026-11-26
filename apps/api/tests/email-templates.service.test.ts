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
  sending: new Map<
    string,
    { key: string; keepCopy: boolean | null; enabled: boolean | null; updatedBy: string; updatedAt: Date }
  >(),
  sent: [] as Array<{ to: string; subject: string; html: string; keepCopy?: boolean }>,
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
    listSendSettings: () => Promise.resolve([...store.sending.values()]),
    saveSendSetting: (
      key: string,
      change: { keepCopy?: boolean; enabled?: boolean },
      by: { userId: string; name: string },
    ) => {
      const before = store.sending.get(key);
      store.sending.set(key, {
        key,
        keepCopy: before?.keepCopy ?? null,
        enabled: before?.enabled ?? null,
        ...change,
        updatedBy: by.name,
        updatedAt: new Date('2026-11-16T05:00:00Z'),
      });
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
const { setSendChoices } = await import('../src/integrations/email-templates/send-settings.js');
const { buildInvoiceEmail, buildJobCancelledEmail } =
  await import('../src/integrations/notice-messages.js');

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
  store.sending.clear();
  store.sent = [];
  store.mailFails = false;
});

afterEach(() => {
  setTemplateOverrides(new Map());
  setSendChoices(new Map());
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

    // 28: the monthly pickup report, and the contamination and extra-bags charge emails (16 Nov).
    expect(list).toHaveLength(28);
    expect(list.find((template) => template.key === 'monthly-pickup-report')).toMatchObject({
      group: 'customers',
      hasButton: true,
      hasSubject: true,
    });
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

describe('keeping a copy (Matt, 16 Nov)', () => {
  const invoiceNotice = {
    accountName: 'Acme',
    invoiceNumber: 'PGE-104312',
    totalIncGst: '$1,650.00',
    dueOn: null,
    paymentTermsDays: 30,
    poNumber: null,
    jobNumber: 9,
  };

  it('starts where it always was: the invoice and PO request kept, the rest not', async () => {
    const list = await emailTemplateService.list(ADMIN);
    const byKey = new Map(list.map((template) => [template.key, template]));

    expect(byKey.get('invoice')).toMatchObject({ keepCopy: true, keepCopyDefault: true });
    expect(byKey.get('po-request')).toMatchObject({ keepCopy: true, keepCopyLocked: false });
    expect(byKey.get('job-cancelled')).toMatchObject({ keepCopy: false, keepCopyLocked: false });
    expect(buildJobCancelledEmail('a@b.co', job).keepCopy).toBe(false);
    expect(buildInvoiceEmail('a@b.co', invoiceNotice).keepCopy).toBe(true);
  });

  it('is a Super Admin’s switch', async () => {
    await expect(
      emailTemplateService.setKeepCopy('job-cancelled', true, OPERATIONS),
    ).rejects.toMatchObject({ status: 403 });
    expect(store.sending.size).toBe(0);
  });

  it('reaches the next email at once, both ways', async () => {
    const on = await emailTemplateService.setKeepCopy('job-cancelled', true, ADMIN);
    expect(on).toMatchObject({ key: 'job-cancelled', keepCopy: true });
    expect(buildJobCancelledEmail('a@b.co', job).keepCopy).toBe(true);

    await emailTemplateService.setKeepCopy('invoice', false, ADMIN);
    expect(buildInvoiceEmail('a@b.co', invoiceNotice).keepCopy).toBe(false);
  });

  it('survives “Reset to default” on the wording', async () => {
    await emailTemplateService.save('job-cancelled', CANCELLED, ADMIN);
    await emailTemplateService.setKeepCopy('job-cancelled', true, ADMIN);

    const reset = await emailTemplateService.reset('job-cancelled', ADMIN);

    expect(reset).toMatchObject({ edited: false, keepCopy: true });
    expect(buildJobCancelledEmail('a@b.co', job).keepCopy).toBe(true);
  });

  it.each(['sign-in-code', 'password-link', 'staff-invite', 'footer'] as const)(
    'never keeps %s — it carries a one-time code or link, or is not an email',
    async (key) => {
      const listed = (await emailTemplateService.list(ADMIN)).find((t) => t.key === key);
      expect(listed).toMatchObject({ keepCopy: false, keepCopyLocked: true });
      await expect(emailTemplateService.setKeepCopy(key, true, ADMIN)).rejects.toMatchObject({
        status: 422,
      });
      expect(store.sending.size).toBe(0);
    },
  );

  it('never keeps a test, and the preview says nothing about copies', async () => {
    await emailTemplateService.setKeepCopy('job-cancelled', true, ADMIN);

    await emailTemplateService.sendTest('job-cancelled', CANCELLED, ADMIN);
    const preview = emailTemplateService.preview('job-cancelled', CANCELLED, ADMIN);

    expect(store.sent[0]?.keepCopy).toBe(false);
    expect(Object.keys(preview).sort()).toEqual(['html', 'subject', 'text']);
  });
});

describe('switching an email off (Matt, 16 Nov)', () => {
  it('starts on for every email', async () => {
    const list = await emailTemplateService.list(ADMIN);
    expect(list.every((template) => template.enabled)).toBe(true);
    expect(buildJobCancelledEmail('a@b.co', job).switchedOff).toBe(false);
  });

  it('is a Super Admin’s switch', async () => {
    await expect(
      emailTemplateService.setEnabled('job-cancelled', false, OPERATIONS),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('marks the next email switched off at once, and back on', async () => {
    const off = await emailTemplateService.setEnabled('job-cancelled', false, ADMIN);
    expect(off).toMatchObject({ enabled: false, enabledLocked: false });
    expect(buildJobCancelledEmail('a@b.co', job).switchedOff).toBe(true);

    await emailTemplateService.setEnabled('job-cancelled', true, ADMIN);
    expect(buildJobCancelledEmail('a@b.co', job).switchedOff).toBe(false);
  });

  it('keeps the two switches apart', async () => {
    await emailTemplateService.setKeepCopy('job-cancelled', true, ADMIN);
    await emailTemplateService.setEnabled('job-cancelled', false, ADMIN);

    const email = buildJobCancelledEmail('a@b.co', job);
    expect(email).toMatchObject({ keepCopy: true, switchedOff: true });
  });

  it.each(['sign-in-code', 'user-invite', 'staff-invite', 'password-link', 'password-changed', 'account-locked', 'use-password', 'footer'] as const)(
    'never switches off %s',
    async (key) => {
      const listed = (await emailTemplateService.list(ADMIN)).find((t) => t.key === key);
      expect(listed).toMatchObject({ enabled: true, enabledLocked: true });
      await expect(emailTemplateService.setEnabled(key, false, ADMIN)).rejects.toMatchObject({
        status: 422,
      });
      expect(store.sending.size).toBe(0);
    },
  );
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
