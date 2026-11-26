import type { Role } from '@plastago/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * SMS templates (Matt, 5 Nov) — who may change them, what an edit is held to,
 * and that a save reaches the texts at once.
 */

const store = vi.hoisted(() => ({
  rows: new Map<string, { key: string; body: string; updatedBy: string; updatedAt: Date }>(),
  off: new Set<string>(),
  sent: [] as Array<{ to: string; body: string }>,
  smsFails: false,
  mobile: '0412345678' as string | null,
}));

vi.mock('../src/domains/sms-templates/sms-template.repository.js', () => ({
  smsTemplateRepository: {
    list: () => Promise.resolve([...store.rows.values()]),
    save: (key: string, body: string, by: string) => {
      store.rows.set(key, { key, body, updatedBy: by, updatedAt: new Date('2026-11-05T05:00:00Z') });
      return Promise.resolve();
    },
    remove: (key: string) => {
      store.rows.delete(key);
      return Promise.resolve();
    },
    listSwitchedOff: () => Promise.resolve([...store.off]),
    saveEnabled: (key: string, enabled: boolean) => {
      if (enabled) store.off.delete(key);
      else store.off.add(key);
      return Promise.resolve();
    },
  },
}));

vi.mock('../src/integrations/messaging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/integrations/messaging.js')>();
  return {
    ...actual,
    getSmsSender: () => ({
      name: 'test',
      send: (sms: { to: string; body: string }) => {
        if (store.smsFails) return Promise.reject(new Error('ClickSend down'));
        store.sent.push(sms);
        return Promise.resolve();
      },
    }),
  };
});

vi.mock('../src/domains/auth/auth.repository.js', () => ({
  authRepository: {
    findUserById: (id: string) =>
      Promise.resolve(id === 'admin1' ? { id, mobile: store.mobile, name: 'Matt' } : null),
  },
}));

const { smsTemplateService } = await import('../src/domains/sms-templates/sms-template.service.js');
const { setSmsTemplateOverrides } = await import('../src/integrations/sms-templates/overrides.js');
const { setSmsSwitchedOff } = await import('../src/integrations/sms-templates/send-settings.js');
const { buildJobCancelledSms } = await import('../src/integrations/notice-messages.js');

const ADMIN = { userId: 'admin1', name: 'Matt', roles: ['super-admin'] as Role[] };
const OPERATIONS = { userId: 'ops1', name: 'Renee', roles: ['operations'] as Role[] };

const CANCELLED = { body: 'Sorry, {{siteName}} is off.' };
const job = { jobNumber: 9, siteName: '12 Smith St', when: 'Thu', accountName: 'Acme' };

beforeEach(() => {
  store.rows.clear();
  store.off.clear();
  store.sent = [];
  store.smsFails = false;
  store.mobile = '0412345678';
});

afterEach(() => {
  setSmsTemplateOverrides(new Map());
  setSmsSwitchedOff(new Set());
});

describe('who may do what', () => {
  it('keeps every action to a Super Admin', async () => {
    await expect(smsTemplateService.list(OPERATIONS)).rejects.toMatchObject({ status: 403 });
    await expect(
      smsTemplateService.save('job-cancelled', CANCELLED, OPERATIONS),
    ).rejects.toMatchObject({ status: 403 });
    await expect(smsTemplateService.reset('job-cancelled', OPERATIONS)).rejects.toMatchObject({
      status: 403,
    });
    expect(() => smsTemplateService.preview('job-cancelled', CANCELLED, OPERATIONS)).toThrow();
    await expect(
      smsTemplateService.sendTest('job-cancelled', CANCELLED, OPERATIONS),
    ).rejects.toMatchObject({ status: 403 });
    expect(store.rows.size).toBe(0);
    expect(store.sent).toEqual([]);
  });
});

describe('the list', () => {
  it('has every text, with its default, its tags and full sample links', async () => {
    const list = await smsTemplateService.list(ADMIN);

    expect(list).toHaveLength(11);
    const reminder = list.find((template) => template.key === 'pickup-reminder');
    expect(reminder).toMatchObject({
      edited: false,
      group: 'customers',
      required: ['link'],
      autoShortens: true,
    });
    expect(reminder?.current).toBe(reminder?.defaults);
    expect(reminder?.tags.find((tag) => tag.name === 'link')?.sample).toMatch(
      /^https?:\/\/.+\/portal\/jobs\//,
    );
    expect(list.find((template) => template.key === 'sign-in-code')).toMatchObject({
      group: 'security',
      required: ['code'],
      autoShortens: false,
    });
  });
});

describe('saving an edit', () => {
  it('stores it, names who saved it, and the texts use it straight away', async () => {
    const saved = await smsTemplateService.save('job-cancelled', CANCELLED, ADMIN);

    expect(saved).toMatchObject({ edited: true, updatedBy: 'Matt', current: CANCELLED.body });
    expect(buildJobCancelledSms('0412345678', job).body).toBe('Sorry, 12 Smith St is off.');
  });

  it('refuses an edit that breaks the text, saying where — and stores nothing', async () => {
    await expect(
      smsTemplateService.save('sign-in-code', { body: 'Hello there' }, ADMIN),
    ).rejects.toMatchObject({
      status: 422,
      issues: [{ path: 'body', message: expect.stringContaining('{{code}}') }],
    });
    expect(store.rows.size).toBe(0);
  });

  it('goes back to the built-in wording on reset', async () => {
    await smsTemplateService.save('job-cancelled', CANCELLED, ADMIN);
    const reset = await smsTemplateService.reset('job-cancelled', ADMIN);

    expect(reset).toMatchObject({ edited: false, updatedBy: null, updatedAt: null });
    expect(buildJobCancelledSms('0412345678', job).body).toBe(
      'PlastaGo: the pickup at 12 Smith St (job #9) has been cancelled. If this is wrong, call 1300 395 438.',
    );
  });
});

describe('switching a text off (Matt, 16 Nov)', () => {
  it('starts on, and the built text says so', async () => {
    const list = await smsTemplateService.list(ADMIN);
    expect(list.every((template) => template.enabled)).toBe(true);
    expect(buildJobCancelledSms('0412345678', job).switchedOff).toBe(false);
  });

  it('marks the next text switched off at once — edited or built-in wording', async () => {
    const off = await smsTemplateService.setEnabled('job-cancelled', false, ADMIN);
    expect(off).toMatchObject({ enabled: false, enabledLocked: false });
    expect(buildJobCancelledSms('0412345678', job).switchedOff).toBe(true);

    await smsTemplateService.save('job-cancelled', { body: 'Sorry, {{siteName}} is off.' }, ADMIN);
    expect(buildJobCancelledSms('0412345678', job)).toMatchObject({
      body: 'Sorry, 12 Smith St is off.',
      switchedOff: true,
    });

    await smsTemplateService.setEnabled('job-cancelled', true, ADMIN);
    expect(buildJobCancelledSms('0412345678', job).switchedOff).toBe(false);
  });

  it('is a Super Admin’s switch', async () => {
    await expect(
      smsTemplateService.setEnabled('job-cancelled', false, OPERATIONS),
    ).rejects.toMatchObject({ status: 403 });
  });

  it.each(['sign-in-code', 'user-invite'] as const)('never switches off %s', async (key) => {
    const listed = (await smsTemplateService.list(ADMIN)).find((t) => t.key === key);
    expect(listed).toMatchObject({ enabled: true, enabledLocked: true });
    await expect(smsTemplateService.setEnabled(key, false, ADMIN)).rejects.toMatchObject({
      status: 422,
    });
    expect(store.off.size).toBe(0);
  });
});

describe('preview and test', () => {
  it('previews an unsaved edit with sample details and its SMS count, and saves nothing', () => {
    const preview = smsTemplateService.preview('job-cancelled', CANCELLED, ADMIN);

    expect(preview).toEqual({
      body: 'Sorry, Lot 214, 46 Allambie Circuit is off.',
      characters: 43,
      segments: 1,
    });
    expect(store.rows.size).toBe(0);
  });

  it('sends a marked test to the Super Admin’s own mobile', async () => {
    const result = await smsTemplateService.sendTest('job-cancelled', CANCELLED, ADMIN);

    expect(result).toEqual({ sentTo: '0412345678' });
    expect(store.sent).toEqual([
      { to: '0412345678', body: 'TEST: Sorry, Lot 214, 46 Allambie Circuit is off.' },
    ]);
  });

  it('says so when the Super Admin has no mobile', async () => {
    store.mobile = null;
    await expect(
      smsTemplateService.sendTest('job-cancelled', CANCELLED, ADMIN),
    ).rejects.toMatchObject({ status: 422 });
    expect(store.sent).toEqual([]);
  });

  it('says so when the test cannot be sent', async () => {
    store.smsFails = true;
    await expect(
      smsTemplateService.sendTest('job-cancelled', CANCELLED, ADMIN),
    ).rejects.toMatchObject({ status: 503 });
  });

  it('will not send a test of an edit that could not be saved', async () => {
    await expect(
      smsTemplateService.sendTest('job-cancelled', { body: 'Off {{nope}}' }, ADMIN),
    ).rejects.toMatchObject({ status: 422 });
    expect(store.sent).toEqual([]);
  });
});
