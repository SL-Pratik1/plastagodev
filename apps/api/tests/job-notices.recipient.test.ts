import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Who a customer notice actually reaches.
 *
 * ⚠️ `recipientFor` used to return the job's own site contact and nothing else,
 * so a job booked without one sent NOTHING — recorded as
 * `skipped: no email or mobile on file`, in a log nobody reads. It was not an
 * edge case: no booking form could set a site contact, so in practice every
 * pickup booked through the product told the customer nothing while the account
 * sat there with contacts on file.
 */

interface SendRequest {
  event: string;
  subjectKey: string;
  sms?: unknown;
  recipient: {
    email: string | null;
    mobile: string | null;
    notifyByEmail?: boolean;
    notifyBySms?: boolean;
  };
}

let sent: SendRequest[] = [];
let contacts: Array<{
  id?: string;
  role: string;
  receivesInvoices: boolean;
  receivesPickupEmails: boolean;
  email: string | null;
  mobile: string | null;
  notifyByEmail?: boolean;
  notifyBySms?: boolean;
}> = [];

vi.mock('../src/domains/notifications/outbound.service.js', () => ({
  outboundService: {
    send: (request: SendRequest) => {
      sent.push(request);
      return Promise.resolve({ outcome: 'sent', channel: 'email', toMasked: null, detail: null });
    },
  },
}));

/** Who each portal notice was raised for. Asserted in the last describe. */
let audiences: Array<{
  accountId: string;
  bookedByUserId: string | null;
  title: string;
  body?: string;
}> = [];

vi.mock('../src/domains/notifications/notification.service.js', () => ({
  notificationService: {
    notifyJobAudience: (input: { accountId: string; bookedByUserId: string | null; title: string }) => {
      audiences.push(input);
      return Promise.resolve([]);
    },
  },
}));

/** Set to make the account read fail, as a database hiccup would. */
let accountReadFails = false;

vi.mock('../src/domains/accounts/account.repository.js', () => ({
  accountRepository: {
    findById: () =>
      accountReadFails
        ? Promise.reject(new Error('database unavailable'))
        : Promise.resolve({ id: 'acc1', contacts }),
  },
}));

vi.mock('../src/domains/jobs/job.repository.js', () => ({
  jobRepository: { findById: () => Promise.resolve(null) },
}));

const { jobNotices } = await import('../src/domains/notifications/job-notices.service.js');

const job = (over: Partial<Record<string, unknown>> = {}) => ({
  id: 'job1',
  jobNumber: 61489,
  siteName: 'Lot 9 Example Rise',
  accountId: 'acc1',
  accountName: 'Allcastle Homes',
  targetDate: '2026-09-24',
  siteContactEmail: null,
  siteContactMobile: null,
  ...over,
}) as Parameters<typeof jobNotices.booked>[0];

beforeEach(() => {
  sent = [];
  audiences = [];
  accountReadFails = false;
  contacts = [
    { id: 'c-acc', role: 'accounts', receivesInvoices: true, receivesPickupEmails: false, email: 'accounts@allcastle.com.au', mobile: null },
    { id: 'c-site', role: 'site', receivesInvoices: false, receivesPickupEmails: true, email: 'site@allcastle.com.au', mobile: '0430942011' },
  ];
});

describe('who a pickup notice reaches', () => {
  it("uses the job's own site contact when it has one", async () => {
    await jobNotices.booked(job({ siteContactEmail: 'boss@thissite.com.au' }));

    expect(sent[0]?.recipient).toEqual({ email: 'boss@thissite.com.au', mobile: null });
  });

  /* The whole point of the fix: no site contact must not mean nobody. */
  it("falls back to the account's SITE contact when the job has none", async () => {
    await jobNotices.booked(job());

    expect(sent[0]?.recipient).toEqual({
      email: 'site@allcastle.com.au',
      mobile: '0430942011',
    });
  });

  /* Operational news goes to whoever is on site, not to whoever pays. */
  it('prefers the site contact over the accounts contact', async () => {
    await jobNotices.booked(job());

    expect(sent[0]?.recipient.email).not.toBe('accounts@allcastle.com.au');
  });

  /*
   * Matt, 7 Dec: the wrong place stops him using the system. This used to fall
   * back to ANY contact, so the accounts person got the pickup emails.
   */
  it('never falls back to a contact ticked only for invoices', async () => {
    contacts = [{ role: 'accounts', receivesInvoices: true, receivesPickupEmails: false, email: 'accounts@allcastle.com.au', mobile: null }];

    await jobNotices.booked(job());

    expect(sent).toHaveLength(1);
    expect(sent[0]?.recipient).toEqual({ email: null, mobile: null });
  });

  /* Nothing reachable is still a real answer — it must not throw. */
  it('sends to nobody, quietly, when the account has no contacts at all', async () => {
    contacts = [];

    await expect(jobNotices.booked(job())).resolves.toBeUndefined();
    expect(sent[0]?.recipient).toEqual({ email: null, mobile: null });
  });
});

/*
 * M8.4 — the switches on the portal's Account page.
 *
 * ⚠️ They were dropped on the way to the send, so a customer who switched
 * email off kept receiving every pickup email while the page promised
 * "notifications will follow these settings".
 */
describe("a contact's notification switches", () => {
  it('carries them with the fallback contact, so "off" is honoured', async () => {
    contacts = [
      {
        role: 'site',
        receivesInvoices: false,
        receivesPickupEmails: true,
        email: 'accounts@allcastle.com.au',
        mobile: null,
        notifyByEmail: false,
        notifyBySms: false,
      },
    ];

    await jobNotices.booked(job());

    // Returned WITH the switch, so the send log says "turned off".
    expect(sent[0]?.recipient).toMatchObject({
      email: 'accounts@allcastle.com.au',
      notifyByEmail: false,
    });
  });

  it('passes over a contact who switched everything off for one who did not', async () => {
    contacts = [
      { id: 'c-quiet', role: 'site', receivesInvoices: false, receivesPickupEmails: true, email: 'quiet@allcastle.com.au', mobile: null, notifyByEmail: false, notifyBySms: false },
      { id: 'c-pm', role: 'site', receivesInvoices: false, receivesPickupEmails: true, email: 'pm@allcastle.com.au', mobile: null, notifyByEmail: true, notifyBySms: false },
    ];

    await jobNotices.booked(job());

    expect(sent[0]?.recipient.email).toBe('pm@allcastle.com.au');
    // And the one who switched email off gets no copy either.
    expect(sent).toHaveLength(1);
  });

  it("applies a contact's email switch when the job names the same address", async () => {
    contacts = [
      { role: 'accounts', receivesInvoices: true, receivesPickupEmails: false, email: 'Boss@ThisSite.com.au', mobile: null, notifyByEmail: false, notifyBySms: false },
    ];

    await jobNotices.booked(job({ siteContactEmail: 'boss@thissite.com.au' }));

    expect(sent[0]?.recipient.notifyByEmail).toBe(false);
  });

  /*
   * ⚠️ Per address. Every accounts contact is created with SMS off and no
   * mobile; that must not silence a site mobile typed onto the job.
   */
  it('does not let an SMS switch silence a mobile the contact never gave', async () => {
    contacts = [
      { role: 'accounts', receivesInvoices: true, receivesPickupEmails: false, email: 'accounts@allcastle.com.au', mobile: null, notifyByEmail: true, notifyBySms: false },
    ];

    await jobNotices.booked(
      job({ siteContactEmail: 'accounts@allcastle.com.au', siteContactMobile: '0430942011' }),
    );

    expect(sent[0]?.recipient.notifyBySms).toBeUndefined();
  });

  /* The switches are a refinement; losing them must not lose the notice. */
  it('still tells the site when the contact switches cannot be read', async () => {
    accountReadFails = true;

    await jobNotices.booked(job({ siteContactMobile: '0430942011' }));

    expect(sent[0]?.recipient).toEqual({ email: null, mobile: '0430942011' });
  });

  it('matches a mobile however it was typed', async () => {
    contacts = [
      { role: 'site', receivesInvoices: false, receivesPickupEmails: true, email: null, mobile: '0430942011', notifyByEmail: false, notifyBySms: false },
    ];

    await jobNotices.booked(job({ siteContactMobile: '+61 430 942 011' }));

    expect(sent[0]?.recipient.notifyBySms).toBe(false);
  });
});

/*
 * Who sees the notice in the PORTAL — separate from who is emailed.
 *
 * ⚠️ These went to every portal user on the account, so every site supervisor
 * was told about every pickup — including ones the portal will not open for
 * them. They now go to the pickup's audience: its administrators and the
 * supervisor who booked it.
 */
describe('copies to contacts ticked "Pickup emails" (Matt, 7 Dec)', () => {
  it('sends the site contact its email, then an email copy to each ticked contact', async () => {
    await jobNotices.booked(job({ siteContactEmail: 'boss@thissite.com.au' }));

    expect(sent.map((request) => [request.subjectKey, request.recipient.email])).toEqual([
      ['job-booked:job1', 'boss@thissite.com.au'],
      ['job-booked:job1:copy:c-site', 'site@allcastle.com.au'],
    ]);
    // A copy is an email only — never a second text to someone's phone.
    expect(sent[1]?.recipient.mobile).toBeNull();
    expect(sent[1]?.sms).toBeUndefined();
  });

  it('sends nobody two copies: the site contact on the job is not copied again', async () => {
    await jobNotices.booked(job({ siteContactEmail: 'SITE@allcastle.com.au' }));

    expect(sent).toHaveLength(1);
  });

  it('copies every pickup email, not just the booking', async () => {
    await jobNotices.booked(job({ siteContactEmail: 'boss@thissite.com.au' }));
    const keys = sent.map((request) => request.subjectKey);

    expect(keys).toContain('job-booked:job1:copy:c-site');
    expect(keys).not.toContain('job-booked:job1:copy:c-acc');
  });

  it('does not copy "Ready for tomorrow?" — that question is for the site', async () => {
    await jobNotices.readinessReminder({
      ...job({ siteContactEmail: 'boss@thissite.com.au' }),
      runDate: '2026-09-24',
    });

    expect(sent.map((request) => request.recipient.email)).toEqual(['boss@thissite.com.au']);
  });

  it('with no site contact on the job, the first ticked contact takes its place and the rest are copied', async () => {
    contacts = [
      ...contacts,
      { id: 'c-pm', role: 'site', receivesInvoices: false, receivesPickupEmails: true, email: 'pm@allcastle.com.au', mobile: null },
    ];

    await jobNotices.booked(job());

    expect(sent.map((request) => [request.subjectKey, request.recipient.email])).toEqual([
      ['job-booked:job1', 'site@allcastle.com.au'],
      ['job-booked:job1:copy:c-pm', 'pm@allcastle.com.au'],
    ]);
  });
});

describe('who sees a pickup notice in the portal', () => {
  it('names the supervisor who booked it on "Pickup booked"', async () => {
    await jobNotices.booked(job({ bookedByUserId: 'usr0000000000000000000s1' }));

    expect(audiences).toEqual([
      expect.objectContaining({
        accountId: 'acc1',
        bookedByUserId: 'usr0000000000000000000s1',
        title: 'Pickup booked — Lot 9 Example Rise',
      }),
    ]);
  });

  it('names nobody but the administrators on a job the office booked', async () => {
    await jobNotices.booked(job({ bookedByUserId: null }));

    expect(audiences[0]?.bookedByUserId).toBeNull();
  });

  /*
   * ⚠️ The bell said "booked for" the collect-BY date alone, so a pickup asked
   * for on Tuesday the 6th read "booked for Tue, 13 Oct" — while the SMS and
   * email beside it gave both dates.
   */
  it('gives both dates on "Pickup booked" when the pickup has a window', async () => {
    await jobNotices.booked(job({ readyDate: '2026-10-06', targetDate: '2026-10-13' }));

    expect(audiences[0]?.body).toBe('Job #61489: ready from Tue, 6 Oct, collected by Tue, 13 Oct.');
  });

  it('gives the one date when the pickup is ready on its collect-by day', async () => {
    await jobNotices.booked(job({ readyDate: '2026-10-13', targetDate: '2026-10-13' }));

    expect(audiences[0]?.body).toBe('Job #61489 is booked for Tue, 13 Oct.');
  });

  it('does the same for "Ready for tomorrow?"', async () => {
    await jobNotices.readinessReminder({
      ...job({ bookedByUserId: 'usr0000000000000000000s1' }),
      // The run's day — what a reminder is about since it follows the truck.
      runDate: '2026-09-25',
    });

    expect(audiences).toEqual([
      expect.objectContaining({
        bookedByUserId: 'usr0000000000000000000s1',
        title: 'Ready for tomorrow? Lot 9 Example Rise',
      }),
    ]);
  });
});
