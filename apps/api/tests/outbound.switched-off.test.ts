import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A switched-off email or text (Matt, 16 Nov: "turn notifications on and off
 * using a toggle switch") is not sent — and the send log says why, so "why did
 * the customer not hear?" has an answer. Nothing is claimed as sent.
 */

const calls = vi.hoisted(() => ({
  recorded: [] as Array<{ outcome: string; detail: string | null; channel: string }>,
  claimed: 0,
  emails: 0,
  texts: 0,
}));

vi.mock('../src/domains/notifications/notification.repository.js', () => ({
  notificationRepository: {
    recordSend: (input: { outcome: string; detail: string | null; channel: string }) => {
      calls.recorded.push(input);
      return Promise.resolve(true);
    },
    claimSend: () => {
      calls.claimed += 1;
      return Promise.resolve(true);
    },
    markSendOutcome: () => Promise.resolve(),
  },
}));

vi.mock('../src/integrations/messaging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/integrations/messaging.js')>();
  return {
    ...actual,
    getMailer: () => ({
      name: 'test',
      send: () => {
        calls.emails += 1;
        return Promise.resolve();
      },
    }),
    getSmsSender: () => ({
      name: 'test',
      send: () => {
        calls.texts += 1;
        return Promise.resolve();
      },
    }),
  };
});

const { outboundService } = await import('../src/domains/notifications/outbound.service.js');

const email = (switchedOff: boolean) => (to: string) => ({
  to,
  subject: 'Pickup cancelled',
  text: 'Sorry',
  html: '<p>Sorry</p>',
  switchedOff,
});

beforeEach(() => {
  calls.recorded = [];
  calls.claimed = 0;
  calls.emails = 0;
  calls.texts = 0;
});

describe('a switched-off message', () => {
  it('sends no email, claims nothing, and logs it as switched off', async () => {
    const result = await outboundService.send({
      event: 'job-cancelled',
      subjectKey: 'job-cancelled:1',
      recipient: { email: 'site@example.com', mobile: '0412345678' },
      email: email(true),
      sms: (to) => ({ to, body: 'Sorry', switchedOff: false }),
    });

    expect(result).toMatchObject({
      outcome: 'skipped',
      channel: 'email',
      detail: 'Switched off in Settings → Email templates',
    });
    expect(calls.emails).toBe(0);
    // Not replaced by a text: each switch is its own channel's.
    expect(calls.texts).toBe(0);
    expect(calls.claimed).toBe(0);
    expect(calls.recorded).toEqual([
      expect.objectContaining({ outcome: 'skipped', channel: 'email' }),
    ]);
  });

  it('sends no text when the text is switched off', async () => {
    const result = await outboundService.send({
      event: 'job-cancelled',
      subjectKey: 'job-cancelled:2',
      recipient: { email: null, mobile: '0412345678' },
      email: email(false),
      sms: (to) => ({ to, body: 'Sorry', switchedOff: true }),
    });

    expect(result).toMatchObject({
      outcome: 'skipped',
      channel: 'sms',
      detail: 'Switched off in Settings → SMS templates',
    });
    expect(calls.texts).toBe(0);
  });

  it('still sends one that is switched on', async () => {
    const result = await outboundService.send({
      event: 'job-cancelled',
      subjectKey: 'job-cancelled:3',
      recipient: { email: 'site@example.com', mobile: null },
      email: email(false),
    });

    expect(result.outcome).toBe('sent');
    expect(calls.emails).toBe(1);
  });
});
