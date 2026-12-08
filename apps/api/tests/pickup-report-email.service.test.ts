import type { Account, PickupVolumeFilters, PickupVolumeReport } from '@plastago/shared';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutboundEmail } from '../src/integrations/messaging.js';

/**
 * The monthly pickup report, emailed (Matt, 16 Nov: "Need a way to setup
 * monthly pickup volumes reports to be automatically emailed to customers on
 * the 1st of the month for the previous month").
 *
 * ── What these protect ───────────────────────────────────────────────────
 *  • It is LAST month's report, for that customer, narrowed to the items the
 *    office chose — and the attachment is the real spreadsheet.
 *  • Who it goes to: the typed addresses, else the Accounts contact (25 Nov).
 *  • On with nobody to send to is allowed — the card warns; the month skips.
 *  • A customer is sent a month once; a failed send is tried again next day.
 *  • Nothing goes for an empty month, a switched-off email, or an inactive
 *    customer — and the office is told why on the customer page.
 */

/* ── Fakes ─────────────────────────────────────────────────────────────────── */

interface FakeSend {
  id: string;
  accountId: string;
  month: string;
  trigger: 'schedule' | 'office';
  status: string;
  recipients: string[];
  pickups: number;
  note: string | null;
  by: string | null;
}

const settings = new Map<
  string,
  { enabled: boolean; emails: string[]; freightItemIds: string[] }
>();
const sends: FakeSend[] = [];
const accounts = new Map<string, Account>();
const mailed: OutboundEmail[] = [];
const failingAddresses = new Set<string>();
const reportRequests: PickupVolumeFilters[] = [];
/** Whose kg each report was asked to show (7 Dec) — see `WeightShown`. */
const weightsShown: Array<string | undefined> = [];
let pickupsInMonth = 3;

vi.mock('../src/domains/reports/pickup-report-email.repository.js', () => ({
  pickupReportRepository: {
    findSetting: (accountId: string) => {
      const found = settings.get(accountId);
      return Promise.resolve(found ? { accountId, ...found } : null);
    },
    saveSetting: (
      accountId: string,
      input: { enabled: boolean; emails: string[]; freightItemIds: string[] },
    ) => {
      settings.set(accountId, {
        ...input,
        emails: [...input.emails],
        freightItemIds: [...input.freightItemIds],
      });
      return Promise.resolve();
    },
    enabledSettings: () =>
      Promise.resolve(
        [...settings.entries()]
          .filter(([, setting]) => setting.enabled)
          .map(([accountId, setting]) => ({ accountId, ...setting })),
      ),
    recentSends: (accountId: string) =>
      Promise.resolve(
        sends
          .filter((send) => send.accountId === accountId)
          .reverse()
          .map((send) => ({ ...send, at: '2026-12-01T00:00:00.000Z' })),
      ),
    // The unique index on (account, month) for the automatic send, and its retry.
    claimScheduled: (accountId: string, month: string) => {
      const existing = sends.find(
        (send) =>
          send.accountId === accountId && send.month === month && send.trigger === 'schedule',
      );
      if (existing) {
        if (existing.status !== 'failed') return Promise.resolve(null);
        existing.status = 'sending';
        return Promise.resolve(existing.id);
      }
      const id = String(sends.length + 1);
      sends.push({
        id,
        accountId,
        month,
        trigger: 'schedule',
        status: 'sending',
        recipients: [],
        pickups: 0,
        note: null,
        by: null,
      });
      return Promise.resolve(id);
    },
    startOfficeSend: (accountId: string, month: string, by: { name: string }) => {
      const id = String(sends.length + 1);
      sends.push({
        id,
        accountId,
        month,
        trigger: 'office',
        status: 'sending',
        recipients: [],
        pickups: 0,
        note: null,
        by: by.name,
      });
      return Promise.resolve(id);
    },
    finishSend: (
      id: string,
      outcome: { status: string; recipients: string[]; pickups: number; note: string | null },
    ) => {
      const send = sends.find((candidate) => candidate.id === id);
      if (send) Object.assign(send, outcome);
      return Promise.resolve();
    },
  },
}));

vi.mock('../src/domains/accounts/account.repository.js', () => ({
  accountRepository: {
    findById: (id: string) => Promise.resolve(accounts.get(id) ?? null),
  },
}));

vi.mock('../src/domains/freight-items/freight-item.repository.js', () => ({
  freightItemRepository: {
    list: () =>
      Promise.resolve([
        { id: 'a00000000000000000000001', name: 'Plasterboard recycling' },
        { id: 'a00000000000000000000002', name: 'Recycling bags' },
      ]),
  },
}));

vi.mock('../src/domains/brands/brand.repository.js', () => ({
  brandRepository: { findLetterhead: () => Promise.resolve(null) },
}));

vi.mock('../src/domains/reports/report.service.js', () => ({
  buildPickupVolumeReport: (
    filters: PickupVolumeFilters,
    shown?: string,
  ): Promise<PickupVolumeReport> => {
    reportRequests.push(filters);
    weightsShown.push(shown);
    const rows = Array.from({ length: pickupsInMonth }, (_, index) => ({
      jobId: `b0000000000000000000000${String(index + 1)}`,
      jobNumber: 61300 + index,
      customer: 'Clarendon Homes',
      zone: 'Sydney',
      pickedUpOn: `${filters.from.slice(0, 8)}0${String(index + 2)}`,
      jobRef: `PO-${String(index + 1)}`,
      address: `${String(index + 1)} Allambie Circuit`,
      suburb: 'Box Hill',
      areaM2: 120.5,
      weightKg: 1000 + index,
    }));
    return Promise.resolve({
      filters,
      rows,
      truncated: false,
      byDay: rows.map((row) => ({ date: row.pickedUpOn, jobs: 1, weightKg: row.weightKg })),
      byZone:
        rows.length > 0
          ? [{ zoneId: 'z1', label: 'Sydney', jobs: rows.length, weightKg: 3003 }]
          : [],
      totalJobs: rows.length,
      totalAreaM2: rows.length * 120.5,
      totalWeightKg: rows.length > 0 ? 3003 : null,
    });
  },
}));

vi.mock('../src/integrations/messaging.js', () => ({
  getMailer: () => ({
    send: (email: OutboundEmail) => {
      if (failingAddresses.has(email.to)) return Promise.reject(new Error('mail server down'));
      mailed.push(email);
      return Promise.resolve();
    },
  }),
}));

const { pickupReportEmailService, previousMonth, monthRange } =
  await import('../src/domains/reports/pickup-report-email.service.js');
const { setSendChoices } = await import('../src/integrations/email-templates/send-settings.js');

/* ── Fixtures ──────────────────────────────────────────────────────────────── */

const CLARENDON = 'c00000000000000000000001';
const DOMAINE = 'c00000000000000000000002';

function account(id: string, name: string, overrides: Partial<Account> = {}): Account {
  return {
    id,
    name,
    status: 'active',
    brandId: 'd00000000000000000000001',
    contacts: [
      {
        id: 'e1',
        name: 'Site Sam',
        role: 'site',
        receivesInvoices: false,
        receivesPickupEmails: true,
        email: 'site@clarendon.com.au',
        mobile: null,
        notifyBySms: false,
        notifyByEmail: true,
      },
      {
        id: 'e2',
        name: 'Green Gina',
        role: 'sustainability',
        receivesInvoices: false,
        receivesPickupEmails: false,
        email: 'esg@clarendon.com.au',
        mobile: null,
        notifyBySms: false,
        notifyByEmail: false,
      },
      {
        id: 'e3',
        name: 'Accounts Ann',
        role: 'accounts',
        receivesInvoices: true,
        receivesPickupEmails: false,
        email: 'AP@Clarendon.com.au',
        mobile: null,
        notifyBySms: false,
        notifyByEmail: true,
      },
    ],
    ...overrides,
  } as unknown as Account;
}

const OFFICE = {
  userId: 'f00000000000000000000001',
  name: 'Priya Raman',
  roles: ['office-staff' as const],
  accountId: null,
};
const CUSTOMER = {
  userId: 'f00000000000000000000002',
  name: 'Danielle',
  roles: ['customer-administrator' as const],
  accountId: CLARENDON,
};

beforeEach(() => {
  settings.clear();
  sends.length = 0;
  accounts.clear();
  mailed.length = 0;
  failingAddresses.clear();
  reportRequests.length = 0;
  weightsShown.length = 0;
  pickupsInMonth = 3;
  setSendChoices(new Map());
  accounts.set(CLARENDON, account(CLARENDON, 'Clarendon Homes'));
  accounts.set(DOMAINE, account(DOMAINE, 'Domaine Homes', { contacts: [] }));
});

afterEach(() => {
  vi.useRealTimers();
});

/* ── The month ─────────────────────────────────────────────────────────────── */

describe('which month', () => {
  it('is the month before, across a new year', () => {
    expect(previousMonth('2026-12-01')).toBe('2026-11');
    expect(previousMonth('2027-01-01')).toBe('2026-12');
  });

  it('runs from the 1st to the last day, leap years included', () => {
    expect(monthRange('2026-10')).toEqual({ from: '2026-10-01', to: '2026-10-31' });
    expect(monthRange('2028-02')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
  });
});

/* ── The automatic send ────────────────────────────────────────────────────── */

describe('on the 1st', () => {
  it('emails last month’s report for that customer, one email per address, with the spreadsheet', async () => {
    settings.set(CLARENDON, {
      enabled: true,
      emails: ['reports@clarendon.com.au', 'pm@clarendon.com.au'],
      freightItemIds: ['a00000000000000000000002'],
    });

    const outcome = await pickupReportEmailService.runMonthly('2026-11-01');

    expect(outcome).toEqual({ month: '2026-10', sent: 1, skipped: 0, failed: 0 });
    expect(reportRequests[0]).toMatchObject({
      from: '2026-10-01',
      to: '2026-10-31',
      accountIds: [CLARENDON],
      freightItemIds: ['a00000000000000000000002'],
    });
    expect(mailed.map((email) => email.to)).toEqual([
      'reports@clarendon.com.au',
      'pm@clarendon.com.au',
    ]);
    const email = mailed[0];
    expect(email?.subject).toBe('Monthly pickup report — October 2026 — Clarendon Homes');
    expect(email?.text).toContain('3 pickups');
    expect(email?.text).toContain('3,003 kg');
    expect(email?.text).toContain('Freight items: Recycling bags');
    expect(email?.attachments?.[0]?.filename).toBe('Pickup volumes 2026-10-01 to 2026-10-31.xlsx');
    expect(sends[0]).toMatchObject({
      status: 'sent',
      pickups: 3,
      recipients: ['reports@clarendon.com.au', 'pm@clarendon.com.au'],
    });
  });

  it('attaches the real sheet: the pickups, the totals, and the daily and zone figures as tables', async () => {
    settings.set(CLARENDON, {
      enabled: true,
      emails: ['reports@clarendon.com.au'],
      freightItemIds: [],
    });
    await pickupReportEmailService.runMonthly('2026-11-01');

    const content = mailed[0]?.attachments?.[0]?.content;
    if (!content) throw new Error('no attachment');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(content as unknown as ArrayBuffer);
    const sheet = workbook.getWorksheet('Pickup volumes');
    const text = (sheet?.getSheetValues() ?? [])
      .flat()
      .filter((value) => typeof value === 'string' || typeof value === 'number')
      .map(String);

    expect(text).toContain('Monthly Pickup Volumes');
    expect(text).toContain('Customers: Clarendon Homes');
    expect(text).toContain('Daily Pickup Volume (kgs)');
    expect(text).toContain('Pickup Volume (kgs) by Zone');
    expect(text).toContain('Site Data');
    expect(text).toContain('1 Allambie Circuit');
    expect(text).toContain('Total — 3 pickups');
  });

  /*
   * 7 Dec — every bagged job is weighed now, so the report must ask for only
   * the kg this customer is shown: every job's on m² and kg, else per-kg
   * jobs' alone. The repository applies it to the rows and every total.
   */
  it('asks for only the kg the customer is shown', async () => {
    accounts.set(CLARENDON, account(CLARENDON, 'Clarendon Homes', { captureMode: 'area-only' }));
    accounts.set(DOMAINE, account(DOMAINE, 'Domaine Homes', { captureMode: 'area-and-weight' }));
    settings.set(CLARENDON, { enabled: true, emails: ['a@clarendon.com.au'], freightItemIds: [] });
    settings.set(DOMAINE, { enabled: true, emails: ['b@domaine.com.au'], freightItemIds: [] });

    await pickupReportEmailService.runMonthly('2026-11-01');

    const byAccount = new Map(
      reportRequests.map((filters, index) => [filters.accountIds[0], weightsShown[index]]),
    );
    expect(byAccount.get(CLARENDON)).toBe('per-kg');
    expect(byAccount.get(DOMAINE)).toBe('every');
  });

  it('goes to the Accounts contact when no address is typed — not the site or sustainability one', async () => {
    settings.set(CLARENDON, { enabled: true, emails: [], freightItemIds: [] });

    await pickupReportEmailService.runMonthly('2026-11-01');

    expect(mailed.map((email) => email.to)).toEqual(['ap@clarendon.com.au']);
  });

  it('sends a customer each month once, however often it runs', async () => {
    settings.set(CLARENDON, {
      enabled: true,
      emails: ['reports@clarendon.com.au'],
      freightItemIds: [],
    });

    await pickupReportEmailService.runMonthly('2026-11-01');
    await pickupReportEmailService.runMonthly('2026-11-02');
    await pickupReportEmailService.runMonthly('2026-11-03');

    expect(mailed).toHaveLength(1);
  });

  it('tries a failed send again the next day', async () => {
    settings.set(CLARENDON, {
      enabled: true,
      emails: ['reports@clarendon.com.au'],
      freightItemIds: [],
    });
    failingAddresses.add('reports@clarendon.com.au');

    const first = await pickupReportEmailService.runMonthly('2026-11-01');
    expect(first.failed).toBe(1);
    expect(sends[0]?.status).toBe('failed');

    failingAddresses.clear();
    const second = await pickupReportEmailService.runMonthly('2026-11-02');
    expect(second.sent).toBe(1);
    expect(mailed).toHaveLength(1);
  });

  it('counts it sent when some addresses were reached, and names the one that was not', async () => {
    settings.set(CLARENDON, {
      enabled: true,
      emails: ['a@clarendon.com.au', 'b@clarendon.com.au'],
      freightItemIds: [],
    });
    failingAddresses.add('b@clarendon.com.au');

    await pickupReportEmailService.runMonthly('2026-11-01');

    expect(sends[0]).toMatchObject({
      status: 'sent',
      recipients: ['a@clarendon.com.au'],
      note: 'Could not reach b@clarendon.com.au',
    });
  });

  it('sends nothing for a month with no pickups', async () => {
    settings.set(CLARENDON, {
      enabled: true,
      emails: ['reports@clarendon.com.au'],
      freightItemIds: [],
    });
    pickupsInMonth = 0;

    const outcome = await pickupReportEmailService.runMonthly('2026-11-01');

    expect(mailed).toHaveLength(0);
    expect(outcome.skipped).toBe(1);
    expect(sends[0]?.note).toBe('No pickups in October 2026 — nothing to send');
  });

  it('sends nothing while the email is switched off in Settings', async () => {
    settings.set(CLARENDON, {
      enabled: true,
      emails: ['reports@clarendon.com.au'],
      freightItemIds: [],
    });
    setSendChoices(new Map([['monthly-pickup-report', { keepCopy: null, enabled: false }]]));

    await pickupReportEmailService.runMonthly('2026-11-01');

    expect(mailed).toHaveLength(0);
    expect(sends[0]?.status).toBe('switched-off');
  });

  it('skips a customer that is turned off, inactive, or has nobody to send to', async () => {
    settings.set(CLARENDON, {
      enabled: false,
      emails: ['reports@clarendon.com.au'],
      freightItemIds: [],
    });
    settings.set(DOMAINE, { enabled: true, emails: [], freightItemIds: [] });
    const inactive = 'c00000000000000000000003';
    accounts.set(inactive, account(inactive, 'Gone Homes', { status: 'inactive' }));
    settings.set(inactive, { enabled: true, emails: ['x@gone.com.au'], freightItemIds: [] });

    const outcome = await pickupReportEmailService.runMonthly('2026-11-01');

    expect(mailed).toHaveLength(0);
    expect(outcome).toMatchObject({ sent: 0, skipped: 2 });
    expect(sends.find((send) => send.accountId === DOMAINE)?.note).toMatch(/Nobody to send it to/);
    expect(sends.find((send) => send.accountId === inactive)?.note).toBe(
      'The customer is not active',
    );
  });
});

/* ── The customer page ─────────────────────────────────────────────────────── */

describe('setting it up', () => {
  it('saves the addresses lower-cased and once each, and shows who it goes to', async () => {
    const saved = await pickupReportEmailService.save(
      CLARENDON,
      {
        enabled: true,
        emails: ['Reports@Clarendon.com.au', 'reports@clarendon.com.au'],
        freightItemIds: [],
      },
      OFFICE,
    );

    expect(saved).toMatchObject({
      enabled: true,
      emails: ['reports@clarendon.com.au'],
      recipients: ['reports@clarendon.com.au'],
      contactEmails: ['ap@clarendon.com.au'],
      switchedOff: false,
    });
  });

  it('with nothing typed, shows the Accounts contact as who it goes to', async () => {
    const saved = await pickupReportEmailService.save(
      CLARENDON,
      { enabled: true, emails: [], freightItemIds: [] },
      OFFICE,
    );

    expect(saved).toMatchObject({
      enabled: true,
      emails: [],
      contactEmails: ['ap@clarendon.com.au'],
      recipients: ['ap@clarendon.com.au'],
    });
  });

  it('may be on with nobody to send to — the card warns, nothing is refused', async () => {
    await expect(
      pickupReportEmailService.save(
        DOMAINE,
        { enabled: true, emails: [], freightItemIds: [] },
        OFFICE,
      ),
    ).resolves.toMatchObject({ enabled: true, contactEmails: [], recipients: [] });
  });

  it('refuses a freight item that does not exist', async () => {
    await expect(
      pickupReportEmailService.save(
        CLARENDON,
        { enabled: false, emails: [], freightItemIds: ['a00000000000000000000009'] },
        OFFICE,
      ),
    ).rejects.toThrow(/no longer exists/);
  });

  it('is for the office only', async () => {
    await expect(pickupReportEmailService.get(CLARENDON, CUSTOMER)).rejects.toThrow(/office/);
    await expect(
      pickupReportEmailService.save(
        CLARENDON,
        { enabled: true, emails: ['a@b.com'], freightItemIds: [] },
        CUSTOMER,
      ),
    ).rejects.toThrow(/office/);
    await expect(pickupReportEmailService.sendNow(CLARENDON, CUSTOMER)).rejects.toThrow(/office/);
  });
});

describe('"Send now"', () => {
  it('sends last month’s report even while the monthly send is off, and records who pressed it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-20T01:00:00.000Z'));
    settings.set(CLARENDON, {
      enabled: false,
      emails: ['reports@clarendon.com.au'],
      freightItemIds: [],
    });

    const result = await pickupReportEmailService.sendNow(CLARENDON, OFFICE);

    expect(result).toMatchObject({
      month: '2026-10',
      trigger: 'office',
      status: 'sent',
      by: 'Priya Raman',
    });
    expect(mailed).toHaveLength(1);
    // And it does not use up the automatic send for that month.
    settings.set(CLARENDON, {
      enabled: true,
      emails: ['reports@clarendon.com.au'],
      freightItemIds: [],
    });
    await pickupReportEmailService.runMonthly('2026-11-21');
    expect(mailed).toHaveLength(2);
  });

  it('refuses while the email is switched off in Settings, and with nobody to send to', async () => {
    setSendChoices(new Map([['monthly-pickup-report', { keepCopy: null, enabled: false }]]));
    await expect(pickupReportEmailService.sendNow(CLARENDON, OFFICE)).rejects.toThrow(
      /switched off/,
    );
    setSendChoices(new Map());
    await expect(pickupReportEmailService.sendNow(DOMAINE, OFFICE)).rejects.toThrow(
      /nobody to send it to/,
    );
    expect(mailed).toHaveLength(0);
  });
});
