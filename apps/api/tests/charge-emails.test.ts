import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutboundEmail } from '../src/integrations/messaging.js';

/**
 * The contamination and extra-bags emails (Matt, 16 Nov: "Need more email
 * templates (eg Contamination Charge Email, Additional Bag email)" and "I need
 * an option to resend … additional charge job notifications").
 *
 * ── What these protect ───────────────────────────────────────────────────
 *  • They go when the office APPROVES the charge — only those two kinds, only
 *    approved — once per charge, and a resend forces a fresh one.
 *  • What they say: the amount, the contaminant, the bag count and price, and
 *    a button to the job's photos.
 *  • Who: the job's contact; where that is only a mobile, the customer's
 *    contacts with an email, accounts first — this one is an email.
 */

interface SendRequest {
  event: string;
  subjectKey: string;
  recipient: { email: string | null; mobile: string | null };
  email: (to: string) => OutboundEmail;
  force?: boolean;
}

let sent: SendRequest[] = [];
let contacts: Array<{
  id: string;
  role: string;
  receivesInvoices: boolean;
  receivesPickupEmails: boolean;
  email: string | null;
  mobile: string | null;
  notifyByEmail?: boolean;
}> = [];
let job: Record<string, unknown> | null = null;

vi.mock('../src/domains/notifications/outbound.service.js', () => ({
  outboundService: {
    send: (request: SendRequest) => {
      sent.push(request);
      return Promise.resolve({
        outcome: 'sent',
        channel: 'email',
        toMasked: 'r***@clarendon.com.au',
        detail: null,
      });
    },
  },
}));

vi.mock('../src/domains/notifications/notification.service.js', () => ({
  notificationService: { notifyJobAudience: () => Promise.resolve([]) },
}));

vi.mock('../src/domains/accounts/account.repository.js', () => ({
  accountRepository: { findById: () => Promise.resolve({ id: 'acc1', contacts }) },
}));

vi.mock('../src/domains/jobs/job.repository.js', () => ({
  jobRepository: { findById: () => Promise.resolve(job) },
}));

vi.mock('../src/domains/photo-links/photo-link.service.js', () => ({
  photoLinkService: {
    urlForJob: (jobId: string) => Promise.resolve(`https://erp.example.test/photos/tok-${jobId}`),
  },
}));

/** The charge types' names in Settings (27 Nov: the office renames them). */
let typeNames: Record<string, string> = {};

vi.mock('../src/domains/settings/settings.repository.js', () => ({
  settingsRepository: {
    findAdditionalService: (code: string) =>
      Promise.resolve(typeNames[code] ? { code, label: typeNames[code] } : null),
  },
}));

const { jobNotices } = await import('../src/domains/notifications/job-notices.service.js');

function charge(over: Record<string, unknown>) {
  return {
    id: 'chg-contam',
    code: 'contamination',
    description: 'Contamination',
    quantity: 1,
    unitRate: '90.00',
    amount: '90.00',
    approvalState: 'approved',
    note: 'Timber offcuts through the pile',
    ...over,
  };
}

beforeEach(() => {
  sent = [];
  typeNames = { contamination: 'Contamination charge' };
  contacts = [
    // Nobody ticked "Pickup emails" here, so each charge is one email to the
    // job's site contact; the copies are tested under "who it goes to".
    {
      id: 'c-site',
      role: 'site',
      receivesInvoices: false,
      receivesPickupEmails: false,
      email: 'site@clarendon.com.au',
      mobile: null,
    },
    {
      id: 'c-acc',
      role: 'accounts',
      receivesInvoices: true,
      receivesPickupEmails: false,
      email: 'accounts@clarendon.com.au',
      mobile: null,
    },
  ];
  job = {
    id: 'job1',
    jobNumber: 61309,
    siteName: 'Lot 214, 46 Allambie Circuit',
    accountId: 'acc1',
    accountName: 'Clarendon Homes',
    targetDate: '2026-11-24',
    siteContactEmail: 'boss@thissite.com.au',
    siteContactMobile: null,
    charges: [
      charge({}),
      charge({
        id: 'chg-bags',
        code: 'extra-bags',
        quantity: 3,
        unitRate: '30.00',
        amount: '90.00',
        note: 'Order allows 2',
      }),
      charge({ id: 'chg-pending', approvalState: 'pending' }),
      charge({ id: 'chg-fuel', code: 'fuel-levy' }),
    ],
  };
});

describe('when the office approves', () => {
  it('emails a contamination charge: the amount, what was found, and the photos', async () => {
    await jobNotices.chargesApproved(['job1'], ['chg-contam']);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      event: 'contamination-charge',
      subjectKey: 'charge-email:chg-contam',
      recipient: { email: 'boss@thissite.com.au', mobile: null },
      force: false,
    });
    const email = sent[0]?.email('boss@thissite.com.au');
    expect(email?.subject).toBe('Contamination charge — job #61309 — Lot 214, 46 Allambie Circuit');
    expect(email?.text).toContain('$90.00');
    expect(email?.text).toContain('Timber offcuts through the pile');
    expect(email?.text).toContain('https://erp.example.test/photos/tok-job1');
  });

  it('names the charge by its type’s name in Settings — a rename reaches the subject (27 Nov)', async () => {
    typeNames = { contamination: 'Contamination fee' };

    await jobNotices.chargesApproved(['job1'], ['chg-contam']);

    const email = sent[0]?.email('boss@thissite.com.au');
    expect(email?.subject).toBe('Contamination fee — job #61309 — Lot 214, 46 Allambie Circuit');
  });

  /*
   * Found in QA (30 Nov): the subject took the charge's own line, and a
   * migrated or seeded line reads "Contamination — mixed construction waste
   * including timber offcuts…" — the whole of it became the subject.
   */
  it('never puts the charge’s long line in the subject', async () => {
    (job!.charges as Array<Record<string, unknown>>)[0] = charge({
      description:
        'Contamination — mixed construction waste including timber offcuts, plastic sheeting and metal strapping',
    });

    await jobNotices.chargesApproved(['job1'], ['chg-contam']);

    const email = sent[0]?.email('boss@thissite.com.au');
    expect(email?.subject).toBe('Contamination charge — job #61309 — Lot 214, 46 Allambie Circuit');
  });

  it('falls back to the built-in name when the type is not on the list', async () => {
    typeNames = {};

    await jobNotices.chargesApproved(['job1'], ['chg-contam']);

    expect(sent[0]?.email('x@y.z').subject).toMatch(/^Contamination charge — job #61309/);
  });

  it('emails an extra-bags charge: how many, at what, and the total', async () => {
    await jobNotices.chargesApproved(['job1'], ['chg-bags']);

    const email = sent[0]?.email('boss@thissite.com.au');
    expect(email?.subject).toBe('Additional bags — job #61309 — Lot 214, 46 Allambie Circuit');
    expect(email?.text).toContain('3 bags');
    expect(email?.text).toContain('$30.00 each');
    expect(email?.text).toContain('$90.00');
  });

  it('sends nothing for a charge not yet approved, or one with no email of its own', async () => {
    await jobNotices.chargesApproved(['job1'], ['chg-pending', 'chg-fuel']);

    expect(sent).toHaveLength(0);
  });

  it('only sends the charges that were decided, not every approved charge on the job', async () => {
    await jobNotices.chargesApproved(['job1'], ['chg-bags']);

    expect(sent.map((request) => request.subjectKey)).toEqual(['charge-email:chg-bags']);
  });
});

describe('who it goes to (Matt, 7 Dec: pickup emails to site contacts)', () => {
  it('copies every contact ticked "Pickup emails", and never one ticked only for invoices', async () => {
    contacts = contacts.map((contact) =>
      contact.id === 'c-site' ? { ...contact, receivesPickupEmails: true } : contact,
    );

    await jobNotices.chargesApproved(['job1'], ['chg-contam']);

    expect(sent.map((request) => [request.subjectKey, request.recipient.email])).toEqual([
      ['charge-email:chg-contam', 'boss@thissite.com.au'],
      ['charge-email:chg-contam:copy:c-site', 'site@clarendon.com.au'],
    ]);
  });

  it('no longer falls back to the accounts contact when the job’s contact has only a mobile', async () => {
    job = { ...job, siteContactEmail: null, siteContactMobile: '0430942011' };

    await jobNotices.chargesApproved(['job1'], ['chg-contam']);

    // Tried on the site's mobile (logged "no SMS form"), and nobody else.
    expect(sent).toHaveLength(1);
    expect(sent[0]?.recipient).toMatchObject({ email: null, mobile: '0430942011' });
  });
});

describe('"Resend email"', () => {
  it('sends it again, forced past the once-only key', async () => {
    const result = await jobNotices.resendChargeEmail('job1', 'chg-contam');

    expect(result).toMatchObject({ outcome: 'sent', toMasked: 'r***@clarendon.com.au' });
    expect(sent[0]).toMatchObject({ subjectKey: 'charge-email:chg-contam', force: true });
  });

  it('has nothing to send for a charge without an email of its own', async () => {
    expect(await jobNotices.resendChargeEmail('job1', 'chg-fuel')).toBeNull();
    expect(await jobNotices.resendChargeEmail('job1', 'chg-pending')).toBeNull();
    expect(sent).toHaveLength(0);
  });
});
