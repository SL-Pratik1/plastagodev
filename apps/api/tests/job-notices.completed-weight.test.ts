import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutboundEmail } from '../src/integrations/messaging.js';

/**
 * 7 Dec — the "pickup complete" email names the kg only for a customer who is
 * shown weights.
 *
 * Matt: *"Bag weights should be recorded on all jobs for our own data. If the
 * customer does not need the data, then they won't receive it."* Every bagged
 * job is weighed now, so an m²-only customer's completed job carries a crane
 * weight it never used to — and the email must not start quoting it. A job
 * charged per kg always shows its kg: that is what the invoice bills.
 */

interface SendRequest {
  event: string;
  email: (to: string) => OutboundEmail;
}

let sent: SendRequest[] = [];
let captureMode: 'area-only' | 'area-and-weight' | null = 'area-only';
let weightPriced = false;

vi.mock('../src/domains/notifications/outbound.service.js', () => ({
  outboundService: {
    send: (request: SendRequest) => {
      sent.push(request);
      return Promise.resolve({ outcome: 'sent', channel: 'email', toMasked: null, detail: null });
    },
  },
}));

vi.mock('../src/domains/notifications/notification.service.js', () => ({
  notificationService: { notifyJobAudience: () => Promise.resolve([]) },
}));

vi.mock('../src/domains/accounts/account.repository.js', () => ({
  accountRepository: {
    findById: () =>
      Promise.resolve(
        captureMode === null
          ? null
          : {
              id: 'acc1',
              captureMode,
              contacts: [
                {
                  role: 'site',
                  receivesInvoices: false,
                  receivesPickupEmails: true,
                  email: 'site@allcastle.com.au',
                  mobile: null,
                },
              ],
            },
      ),
  },
}));

vi.mock('../src/domains/jobs/job.repository.js', () => ({
  jobRepository: {
    findById: () =>
      Promise.resolve({
        id: 'job1',
        jobNumber: 61489,
        siteName: 'Lot 9 Example Rise',
        accountId: 'acc1',
        accountName: 'Allcastle Homes',
        bookedByUserId: null,
        targetDate: '2026-12-08',
        readyDate: '2026-12-03',
        siteContactEmail: null,
        siteContactMobile: null,
        expectedAreaM2: 120,
        // Weighed on the crane scale, as every bagged job is since 7 Dec.
        recoveredWeightKg: 1840,
        weightPriced,
        bagCount: 3,
        collectedBagCount: 3,
        photos: [],
      }),
  },
}));

const { jobNotices } = await import('../src/domains/notifications/job-notices.service.js');

async function completionEmail(): Promise<OutboundEmail> {
  await jobNotices.completed('job1');
  const request = sent.find((candidate) => candidate.event === 'job-completed');
  if (!request) throw new Error('no completion email was sent');
  return request.email('site@allcastle.com.au');
}

beforeEach(() => {
  sent = [];
  captureMode = 'area-only';
  weightPriced = false;
});

describe('the pickup-complete email and the kg (7 Dec)', () => {
  it('leaves the weight out for a customer shown square metres only', async () => {
    const email = await completionEmail();

    expect(email.text).toContain('120 m²');
    expect(email.text).not.toMatch(/tonnes|kg/);
  });

  it('names the weight for a customer shown m² and kg', async () => {
    captureMode = 'area-and-weight';

    expect((await completionEmail()).text).toContain('1.8 tonnes');
  });

  it('names the weight on a job charged per kg, whatever the account shows', async () => {
    weightPriced = true;

    expect((await completionEmail()).text).toContain('1.8 tonnes');
  });

  it('leaves it out when the account cannot be read — fail closed', async () => {
    captureMode = null;

    expect((await completionEmail()).text).not.toContain('tonnes');
  });
});
