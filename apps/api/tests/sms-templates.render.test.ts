import type { SmsTemplateKey } from '@plastago/shared';
import { SMS_TEMPLATE_KEYS } from '@plastago/shared';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * SMS templates (Matt, 5 Nov) — the engine: what a template sends, what an
 * edit is held to, and that the built-in wording is unchanged.
 */

const messages = await import('../src/integrations/notice-messages.js');
const { buildOtpSms } = await import('../src/integrations/otp-messages.js');
const { setSmsTemplateOverrides } = await import('../src/integrations/sms-templates/overrides.js');
const { smsLength, smsSafe, unsendableCharacters } =
  await import('../src/integrations/sms-templates/gsm.js');
const { defaultSmsTextOf, editedSms, renderSms, smsTemplateIssues } =
  await import('../src/integrations/sms-templates/render.js');

const TO = '0412345678';
const job = {
  jobNumber: 61_309,
  siteName: 'Lot 214, 46 Allambie Circuit',
  when: 'Thu 27 Nov',
  readyFrom: 'Thu 20 Nov',
  accountName: 'Clarendon Homes',
};
const completed = { ...job, areaM2: 120, weightKg: 1840, bagCount: 0, photoCount: 6 };

function edit(key: SmsTemplateKey, body: string): void {
  setSmsTemplateOverrides(new Map([[key, body]]));
}

afterEach(() => {
  setSmsTemplateOverrides(new Map());
});

/**
 * ⚠️ The defaults shown in Settings must BE the texts the builders send. Saving
 * the default unchanged must send what was sent before — only with curly
 * quotes, dashes and ² made plain, which the built-in path skips for some.
 *
 * A short site, so every built-in text is its first, longest wording; the long
 * case — where the built-in shortens and an edit does not — is below.
 */
describe('every default is the built-in text, word for word', () => {
  const job = { jobNumber: 61_309, siteName: '12 Smith St', when: 'Thu 27 Nov', readyFrom: 'Thu 20 Nov', accountName: 'Clarendon Homes' };
  const driverJob = { jobNumber: 61_309, siteName: '12 Smith St', runDay: 'Fri 21 Nov' };
  const completed = { ...job, areaM2: 120, weightKg: 1840, bagCount: 0, photoCount: 6 };

  const cases: Array<[SmsTemplateKey, string, () => string]> = [
    ['job-booked', 'booked', () => messages.buildJobBookedSms(TO, job).body],
    [
      'job-booked',
      'booked, one date',
      () => messages.buildJobBookedSms(TO, { ...job, readyFrom: undefined }).body,
    ],
    ['job-en-route', 'en route', () => messages.buildJobEnRouteSms(TO, job).body],
    ['job-completed', 'completed', () => messages.buildJobCompletedSms(TO, completed).body],
    [
      'job-completed',
      'completed, nothing measured',
      () => messages.buildJobCompletedSms(TO, { ...completed, areaM2: null }).body,
    ],
    [
      'pickup-reminder',
      'reminder',
      () => messages.buildReadinessSms(TO, { ...job, jobId: '6ab4ef7856946b205c661029' }).body,
    ],
    [
      'job-futile',
      'futile',
      () =>
        messages.buildJobFutileSms(TO, { ...job, jobId: 'x', reason: 'Site not ready' }).body,
    ],
    ['job-cancelled', 'cancelled', () => messages.buildJobCancelledSms(TO, job).body],
    ['job-moved', 'moved', () => messages.buildJobMovedSms(TO, job).body],
    [
      'driver-job-cancelled',
      'driver cancelled',
      () => messages.buildDriverJobCancelledSms(TO, driverJob).body,
    ],
    [
      'driver-job-moved',
      'driver moved, new date',
      () =>
        messages.buildDriverJobMovedSms(TO, { ...driverJob, newReadyFrom: 'Tue 25 Nov' }).body,
    ],
    [
      'driver-job-moved',
      'driver moved, no date',
      () => messages.buildDriverJobMovedSms(TO, driverJob).body,
    ],
    [
      'user-invite',
      'invite',
      () =>
        messages.buildInviteSms(TO, {
          name: 'Dave',
          invitedBy: 'Renee Alvarez',
          role: 'driver',
          identifier: TO,
        }).body,
    ],
    ['sign-in-code', 'sign-in code', () => buildOtpSms(TO, '482913').body],
  ];

  it('covers every text', () => {
    expect(new Set(cases.map(([key]) => key))).toEqual(new Set(SMS_TEMPLATE_KEYS));
  });

  it.each(cases)('%s (%s)', (key, _name, build) => {
    const builtIn = build();
    edit(key, defaultSmsTextOf(key));
    expect(build()).toBe(smsSafe(builtIn));
  });
});

describe('a long site name', () => {
  const long = { ...job, siteName: 'Lot 1234 Hawkesbury Ridge Estate Stage 3, Box Hill North' };

  it('shortens the built-in text to one SMS, but an edit is sent as written', () => {
    const builtIn = messages.buildJobBookedSms(TO, long).body;
    expect(messages.fitsOneSms(builtIn)).toBe(true);
    expect(builtIn).not.toContain('Please keep the pile clear');

    edit('job-booked', defaultSmsTextOf('job-booked'));
    const asWritten = messages.buildJobBookedSms(TO, long).body;
    expect(asWritten).toContain('Please keep the pile clear and the gate open.');
    expect(smsLength(asWritten).segments).toBe(2);
  });
});

describe('an edited text', () => {
  it('is what the builder sends', () => {
    edit('job-cancelled', 'Hi! {{siteName}} is off (job {{jobNumber}}). {{brandName}}');
    expect(messages.buildJobCancelledSms(TO, job).body).toBe(
      'Hi! Lot 214, 46 Allambie Circuit is off (job 61309). PlastaGo',
    );
  });

  it('leaves out a line whose detail is empty, and joins the rest with a space', () => {
    edit('job-completed', 'Done at {{siteName}}.\n{{areaM2}} m² taken.\nThanks!');
    expect(messages.buildJobCompletedSms(TO, { ...completed, areaM2: null }).body).toBe(
      'Done at Lot 214, 46 Allambie Circuit. Thanks!',
    );
    expect(messages.buildJobCompletedSms(TO, completed).body).toBe(
      'Done at Lot 214, 46 Allambie Circuit. 120 m2 taken. Thanks!',
    );
  });

  it('turns a blank line into a real line break', () => {
    edit('job-cancelled', 'Cancelled: {{siteName}}\n\nCall 1300 395 438');
    expect(messages.buildJobCancelledSms(TO, job).body).toBe(
      'Cancelled: Lot 214, 46 Allambie Circuit\nCall 1300 395 438',
    );
  });

  it('makes curly quotes and dashes plain — in the wording and in the details', () => {
    edit('job-cancelled', 'We’re sorry — {{siteName}} is “off”');
    const body = messages.buildJobCancelledSms(TO, { ...job, siteName: 'O’Brien’s Lot – Stage 2' })
      .body;
    expect(body).toBe('We\'re sorry - O\'Brien\'s Lot - Stage 2 is "off"');
    expect(smsLength(body)).toEqual({ characters: body.length, segments: 1 });
  });

  it('cannot be made to carry a tag through a customer’s typing', () => {
    edit('job-cancelled', '{{siteName}} is off');
    expect(messages.buildJobCancelledSms(TO, { ...job, siteName: '{{brandName}} St' }).body).toBe(
      '{{brandName}} St is off',
    );
  });

  it('falls back to the built-in wording if every line was left out this time', () => {
    edit('job-completed', '{{areaM2}} m² collected.');
    expect(editedSms('job-completed', { areaM2: null })).toBeNull();
    expect(messages.buildJobCompletedSms(TO, { ...completed, areaM2: null }).body).toBe(
      'PlastaGo: pickup at Lot 214, 46 Allambie Circuit is complete. Photos and details are in your portal.',
    );
  });

  it('reaches the sign-in code', () => {
    edit('sign-in-code', 'Your code: {{code}}');
    expect(buildOtpSms(TO, '135790').body).toBe('Your code: 135790');
  });

  it('is not used when there is none', () => {
    expect(editedSms('job-booked', {})).toBeNull();
  });
});

describe('what an edit is held to', () => {
  it('accepts every default', () => {
    for (const key of SMS_TEMPLATE_KEYS) {
      expect(smsTemplateIssues(key, defaultSmsTextOf(key))).toEqual([]);
    }
  });

  it('refuses a tag the text does not have, naming the ones it does', () => {
    const [issue] = smsTemplateIssues('job-cancelled', 'Off: {{site}}');
    expect(issue?.message).toMatch(/\{\{site\}\} is not a tag this text has/);
    expect(issue?.message).toContain('{{siteName}}');
  });

  it.each([
    ['sign-in-code', 'Your code is ready', '{{code}}'],
    ['pickup-reminder', 'Is the site ready?', '{{link}}'],
    ['user-invite', 'You have access now', '{{signInLink}}'],
  ] as const)('keeps %s’s %s', (key, body, tag) => {
    expect(smsTemplateIssues(key, body)).toEqual([
      { path: 'body', message: `Keep ${tag} in the text — without it, it cannot do its job` },
    ]);
  });

  it('refuses a link in the sign-in code, in any form', () => {
    for (const body of [
      'Code {{code}} — https://evil.example',
      'Code {{code}} at www.plastago.com.au',
      'Code {{code}}, see plastago.com.au',
    ]) {
      expect(smsTemplateIssues('sign-in-code', body).map((issue) => issue.message)).toEqual([
        expect.stringMatching(/Leave web links out/),
      ]);
    }
    expect(smsTemplateIssues('sign-in-code', 'Code {{code}}. Expires in {{minutes}} min.')).toEqual(
      [],
    );
  });

  it('refuses what a text cannot carry at all, saying which', () => {
    expect(smsTemplateIssues('job-cancelled', 'Off 🚚 at {{siteName}} ✓')).toEqual([
      {
        path: 'body',
        message: '“🚚” “✓” cannot go in a text message — use plain letters and punctuation',
      },
    ]);
  });

  it('refuses a text longer than three SMS with sample details', () => {
    const [issue] = smsTemplateIssues('job-cancelled', `{{siteName}} ${'x'.repeat(470)}`);
    expect(issue?.message).toMatch(/is 4 SMS — keep it to 3 or fewer/);
  });
});

describe('counting SMS', () => {
  it('splits plain text at 160, then every 153', () => {
    expect(smsLength('a'.repeat(160))).toEqual({ characters: 160, segments: 1 });
    expect(smsLength('a'.repeat(161))).toEqual({ characters: 161, segments: 2 });
    expect(smsLength('a'.repeat(306))).toEqual({ characters: 306, segments: 2 });
    expect(smsLength('a'.repeat(307))).toEqual({ characters: 307, segments: 3 });
  });

  it('counts the extended characters twice', () => {
    expect(smsLength('€'.repeat(80))).toEqual({ characters: 160, segments: 1 });
    expect(smsLength(`${'a'.repeat(159)}[`)).toEqual({ characters: 161, segments: 2 });
  });

  it('counts a text with one character outside GSM-7 as UCS-2', () => {
    expect(smsLength(`${'a'.repeat(70)}`)).toEqual({ characters: 70, segments: 1 });
    expect(smsLength(`${'a'.repeat(69)}—`)).toEqual({ characters: 70, segments: 1 });
    expect(smsLength(`${'a'.repeat(70)}—`)).toEqual({ characters: 71, segments: 2 });
  });

  it('lists each unsendable character once', () => {
    expect(unsendableCharacters('a 😀 b 😀 ’ — ²')).toEqual(['😀']);
  });

  it('renders the defaults as one SMS with sample-length details', () => {
    expect(
      smsLength(renderSms('job-booked', { ...job, collectionWindow: 'Collection Thu 27 Nov' }))
        .segments,
    ).toBe(1);
  });
});
