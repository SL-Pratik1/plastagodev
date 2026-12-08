import type { Role, WeightBilling } from '@plastago/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearOutbound,
  makeFakeNotificationRepository,
  providerFailure,
  recordingProviders,
  sentMessages,
} from './helpers/fake-outbound.js';
import { createFakeInvoiceRepository, type StoredInvoice } from './helpers/fake-invoices.js';
import { createFakeSettingsRepository } from './helpers/fake-settings.js';
import { BRAND, createFakeBrandRepository } from './helpers/fake-brands.js';

/**
 * Invoicing (M7).
 *
 * ── What is actually under test ───────────────────────────────────────────
 * The split, and the queue it feeds. Matt, 33:56:
 *
 *   *"the system we have doesn't really allow us to split onto two invoices"*
 *
 * Additional charges need their own PO, and that PO can take three months. So
 * these tests pin the thing that unblocks their cash: the base invoice goes out
 * immediately against the PO already on the job, and the extras wait separately
 * without holding it up.
 */

let invoices: ReturnType<typeof createFakeInvoiceRepository>;
let settings: ReturnType<typeof createFakeSettingsRepository>;
/** The letterhead each invoice is checked against — per brand since 2 Nov. */
let brands: ReturnType<typeof createFakeBrandRepository>;

const ACCOUNT = {
  id: 'acc0000000000000000000a1',
  name: 'Clarendon Homes',
  brandId: BRAND.plastago,
  poPolicy: 'required-before-invoice' as 'required-before-invoice' | 'not-required',
  paymentTermsDays: 7,
  status: 'active' as const,
  /*
   * M8.4 — two contacts, deliberately. The covering email has to reach the
   * accounts desk and not the site foreman: *"today there is exactly one email
   * — the site contact. The AP person who needs the invoice..."*
   */
  contacts: [
    {
      id: 'con000000000000000000s1',
      name: 'Dave Nguyen',
      role: 'site' as string,
      receivesInvoices: false,
      receivesPickupEmails: true,
      email: 'dave@clarendon.com.au' as string | null,
      mobile: '0466778899' as string | null,
      notifyBySms: true,
      notifyByEmail: true,
    },
    {
      id: 'con000000000000000000a1',
      name: 'Angela Fitzgerald',
      role: 'accounts' as string,
      receivesInvoices: true,
      receivesPickupEmails: false,
      email: 'accounts@clarendon.com.au' as string | null,
      mobile: null as string | null,
      notifyBySms: false,
      notifyByEmail: true,
    },
  ],
};

const JOB = {
  id: 'job0000000000000000000j1',
  jobNumber: 61_314,
  accountId: ACCOUNT.id,
  /** Whose letterhead the completion invoice is checked against (2 Nov). */
  brandId: ACCOUNT.brandId as string,
  status: 'completed' as string,
  poNumber: 'PO-88213' as string | null,
  /** What the job's rollup already records — null until it is first invoiced. */
  invoiceNumber: null as number | null,
  /** Priced per m² (23 Oct) — so it cannot be invoiced without its m². */
  areaPriced: true,
  expectedAreaM2: 120 as number | null,
  /** Priced per kg (16 Nov) — off unless a test turns it on. */
  weightPriced: false,
  expectedWeightKg: null as number | null,
  /** What a per-kg job bills and where from (27 Nov) — null unless a test sets it. */
  weightBilling: null as WeightBilling | null,
};

/** A per-kg job's billing, as the job read gives it (27 Nov). */
function perKg(overrides: Partial<WeightBilling> = {}): WeightBilling {
  return {
    kg: 200,
    source: 'expected',
    expectedKg: 200,
    estimated: false,
    bigDifference: false,
    waitingForWeighbridge: false,
    editable: true,
    ...overrides,
  };
}

/** Makes reading the job's charges fail — standing in for the database blinking mid-bill. */
let billingFails = false;

/** What `billableCharges` returns — approved and not-required only. */
let charges: Array<{
  id: string;
  code: string;
  description: string;
  quantity: number;
  unitRate: string;
  amount: string;
  source: 'office' | 'driver' | 'system';
  raisedBy: string | null;
  /** Added by hand on an invoice of this kind (16 Nov). */
  addedOnInvoiceKind?: 'base' | 'additional-charges' | null;
}> = [];

/** A charge as the job card's rule reads it (1 Dec): a driver's here is an approved one. */
function chargeForRule(charge: (typeof charges)[number]) {
  return {
    ...charge,
    approvalState: charge.source === 'driver' ? ('approved' as const) : ('not-required' as const),
    addedOnInvoiceKind: charge.addedOnInvoiceKind ?? null,
  };
}

/** An invoice as the job card's rule reads it — see `ChargeInvoice`. */
function chargeInvoiceOf(invoice: StoredInvoice) {
  return {
    invoiceId: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    brandId: invoice.brandId,
    status: invoice.status,
    sentAt: invoice.sentAt === null ? null : new Date(invoice.sentAt),
    inXero: invoice.xeroState !== 'not-synced',
    lineCount: invoice.lines.length,
    typedLineCount: invoice.lines.filter((line) => line.sourceChargeId === null).length,
  };
}

/** Lines written to the job's timeline (16 Nov). */
let jobEvents: Array<{ label: string; detail?: string | null }> = [];

let invoiceStatusWrites: Array<{ jobId: string; status: string; invoiceNumber?: number }> = [];

/** What the job has to show for itself — every required photo and the weights, by default. */
const ALL_REQUIRED_SLOTS = ['front-of-site', 'pile-before', 'pile-after', 'site-closed'];
let evidence = { uploadedSlots: [...ALL_REQUIRED_SLOTS], weightsRecorded: true };

/** Bells raised to the office, in order. */
const officeBells: Array<{
  title: string;
  body: string;
  href: string;
  subjectKey?: string;
  valueExGst?: string | null;
}> = [];
/** Bell subjects marked read for everybody once their work was done (27 Nov). */
const clearedBellPrefixes: string[] = [];

// GETTERS, not values: `vi.mock` factories hoist above every import.
vi.mock('../src/domains/invoices/invoice.repository.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/domains/invoices/invoice.repository.js')>();
  return {
    // The real list, so the service and this suite cannot disagree on "unsent".
    UNSENT_STATUSES: actual.UNSENT_STATUSES,
    get invoiceRepository() {
      return invoices.repository;
    },
  };
});

vi.mock('../src/domains/settings/settings.repository.js', () => ({
  get settingsRepository() {
    return settings.repository;
  },
}));

vi.mock('../src/domains/accounts/account.repository.js', () => ({
  accountRepository: {
    findById: () => Promise.resolve({ ...ACCOUNT }),
  },
}));

vi.mock('../src/domains/brands/brand.repository.js', () => ({
  get brandRepository() {
    return brands.repository;
  },
}));

vi.mock('../src/domains/jobs/job.repository.js', () => ({
  jobRepository: {
    findById: () => Promise.resolve({ ...JOB }),
    // Changing an unsent invoice (16 Nov) changes the job's own charges.
    repriceCharge: (
      id: string,
      figures: { quantity: number; unitRate: string; amount: string },
    ) => {
      const charge = charges.find((candidate) => candidate.id === id);
      if (!charge) return Promise.resolve(null);
      const before = {
        quantity: charge.quantity,
        unitRate: charge.unitRate,
        amount: charge.amount,
      };
      Object.assign(charge, figures);
      return Promise.resolve(before);
    },
    addOfficeCharge: (input: {
      code: string;
      description: string;
      quantity: number;
      unitRate: string;
      amount: string;
      raisedBy: string;
      addedOnInvoiceKind?: 'base' | 'additional-charges' | null;
    }) => {
      const id = `hand${String(charges.length + 1)}`;
      charges.push({
        id,
        code: input.code,
        description: input.description,
        quantity: input.quantity,
        unitRate: input.unitRate,
        amount: input.amount,
        source: 'office',
        raisedBy: input.raisedBy,
        addedOnInvoiceKind: input.addedOnInvoiceKind ?? null,
      });
      return Promise.resolve(id);
    },
    deleteAddedOnInvoice: (id: string) => {
      const charge = charges.find((candidate) => candidate.id === id);
      if (!charge?.addedOnInvoiceKind) return Promise.resolve(null);
      charges = charges.filter((candidate) => candidate.id !== id);
      return Promise.resolve({ code: charge.code, raisedBy: charge.raisedBy, note: null });
    },
    appendEvent: (event: { label: string; detail?: string | null }) => {
      jobEvents.push(event);
      return Promise.resolve();
    },
    /*
     * What the job card's charge rule reads (1 Dec) — the invoice page's bin is
     * that rule's answer. The rule itself is real; it reads the fakes above.
     */
    findSummary: () =>
      Promise.resolve({
        id: JOB.id,
        jobNumber: JOB.jobNumber,
        status: JOB.status,
        driverId: null,
        totalExGst: '351.75',
        accountId: JOB.accountId,
        accountName: ACCOUNT.name,
        siteName: 'Lot 214 Allambie Circuit',
        bookedByUserId: null,
      }),
    chargesOfJob: () => Promise.resolve(charges.map(chargeForRule)),
    findChargeOnJob: (_jobId: string, id: string) => {
      const charge = charges.find((candidate) => candidate.id === id);
      return Promise.resolve(charge ? chargeForRule(charge) : null);
    },
    invoicesForCharges: (ids: readonly string[]) =>
      Promise.resolve(
        new Map(
          invoices.all.flatMap((invoice) =>
            invoice.lines.flatMap((line) =>
              line.sourceChargeId && ids.includes(line.sourceChargeId)
                ? [[line.sourceChargeId, chargeInvoiceOf(invoice)] as const]
                : [],
            ),
          ),
        ),
      ),
    typedInvoicesForJob: (jobId: string) =>
      Promise.resolve(
        invoices.all
          .filter(
            (invoice) =>
              invoice.jobId === jobId && invoice.lines.some((line) => line.sourceChargeId === null),
          )
          .map(chargeInvoiceOf),
      ),
  },
  billableCharges: () =>
    billingFails
      ? Promise.reject(new Error('database blinked'))
      : Promise.resolve(charges.map((charge) => ({ addedOnInvoiceKind: null, ...charge }))),
  setInvoiceStatus: (jobId: string, status: string, invoiceNumber?: number) => {
    invoiceStatusWrites.push({ jobId, status, invoiceNumber });
    return Promise.resolve();
  },
  completionEvidence: () => Promise.resolve(evidence),
}));

/*
 * M7.7 — sending an invoice now emails the people who pay it. The send log is
 * faked like every other repository; the real one would buffer a write against
 * a MongoDB that is not there.
 */
vi.mock('../src/domains/notifications/notification.repository.js', () => ({
  notificationRepository: {
    ...makeFakeNotificationRepository(),
    // One member of the office, so a bell has somebody to reach.
    officeRecipients: () =>
      Promise.resolve([{ id: 'usr0000000000000000000f1', roles: ['office-staff'] }]),
    raise: (input: { title: string; body: string; href: string }) => {
      officeBells.push(input);
      return Promise.resolve();
    },
    markSubjectsRead: (prefix: string) => {
      clearedBellPrefixes.push(prefix);
      return Promise.resolve(1);
    },
    sendsForInvoice: () => Promise.resolve([]),
  },
}));

/**
 * I1 — Xero, faked like every other collaborator.
 *
 * ⚠️ Not optional, and not merely for speed. `config/env.ts` calls
 * `dotenv/config`, so a developer whose `.env` holds real Xero credentials
 * runs this suite with `XERO_PROVIDER=xero` — and the un-faked service would
 * reach for Mongo to read the connection and then for Xero itself. Sending a
 * test fixture's invoice into a real set of accounting books is a considerably
 * worse outcome than a slow test.
 *
 * The push's own behaviour is covered properly in `xero.service.test.ts`;
 * here it only has to exist and resolve.
 */
const xeroPushes: string[] = [];

/*
 * M7.6 — the renderer and the bucket.
 *
 * Faked together because the thing under test is not how a PDF is DRAWN — that
 * is `invoice-pdf.test.ts` — but what the service does with the key it gets
 * back: which invoices it renders, which it declines to re-render, and whether
 * a link comes out the other end.
 */
const renderedIds: string[] = [];
/** Ids the renderer should refuse, standing in for a brand with no template. */
const unrenderable = new Set<string>();

vi.mock('../src/domains/invoices/invoice-render.service.js', () => ({
  invoiceRenderService: {
    context: () => Promise.resolve({ brands: new Map() }),
    numberLabel: (invoice: { invoiceNumber: number }) =>
      Promise.resolve(`PGA-${String(invoice.invoiceNumber)}`),
    render: (invoice: { id: string }) => {
      if (unrenderable.has(invoice.id)) {
        return Promise.reject(new Error('No invoice template is configured'));
      }
      renderedIds.push(invoice.id);
      return Promise.resolve(`invoices/${invoice.id}/pdf`);
    },
    bytesForSending: () => Promise.resolve(null),
  },
}));

vi.mock('../src/integrations/storage.js', () => ({
  getStorage: () => ({
    presignDownload: (key: string) => Promise.resolve(`https://storage.test/${key}?signed`),
  }),
}));

vi.mock('../src/domains/xero/xero.service.js', () => ({
  xeroService: {
    pushInvoice: (id: string) => {
      xeroPushes.push(id);
      return Promise.resolve({ pushed: true, message: null });
    },
  },
}));

const { invoiceService } = await import('../src/domains/invoices/invoice.service.js');
const { setMessagingProvidersForTests } = await import('../src/integrations/messaging.js');

const OFFICE = {
  userId: 'usr0000000000000000000f1',
  name: 'Priya Raman',
  roles: ['office-staff'] as Role[],
  accountId: null,
};

const CUSTOMER = {
  userId: 'usr0000000000000000000c1',
  name: 'Angela Fitzgerald',
  roles: ['customer-administrator'] as Role[],
  accountId: ACCOUNT.id,
};

/** The job as sold — service fee plus area. `system` source. */
const BASE_CHARGES = [
  {
    id: 'chg1',
    code: 'service-fee',
    description: 'Service fee — Sydney',
    quantity: 1,
    unitRate: '220.00',
    amount: '220.00',
    source: 'system' as const,
    raisedBy: null,
  },
  {
    id: 'chg2',
    code: 'area-charge',
    description: 'Plasterboard recycling (per m²)',
    quantity: 823.41,
    unitRate: '0.16',
    amount: '131.75',
    source: 'system' as const,
    raisedBy: null,
  },
];

/** What the driver raised on site — needs its own PO. */
const DRIVER_CHARGE = {
  id: 'chg3',
  code: 'contamination',
  description: 'Contamination charge',
  quantity: 1,
  unitRate: '90.00',
  amount: '90.00',
  source: 'driver' as const,
  raisedBy: 'Troy Holm',
};

/**
 * Bags the order never authorised (M6.5, Matt 07:37).
 *
 * Raised with `source: 'driver'` for exactly the same reason a contamination
 * charge is: it needs a purchase order the builder has not issued yet.
 */
const EXTRA_BAGS_CHARGE = {
  id: 'chg4',
  code: 'extra-bags',
  description: '2 bags beyond the 2 on the purchase order',
  quantity: 2,
  unitRate: '30.00',
  amount: '60.00',
  source: 'driver' as const,
  raisedBy: 'System · counted by Troy Holm',
};

beforeEach(() => {
  invoices = createFakeInvoiceRepository();
  settings = createFakeSettingsRepository();
  brands = createFakeBrandRepository();
  charges = BASE_CHARGES.map((charge) => ({ ...charge }));
  jobEvents = [];
  invoiceStatusWrites = [];
  ACCOUNT.poPolicy = 'required-before-invoice';
  JOB.status = 'completed';
  JOB.poNumber = 'PO-88213';
  JOB.invoiceNumber = null;
  JOB.areaPriced = true;
  JOB.expectedAreaM2 = 120;
  JOB.weightPriced = false;
  JOB.expectedWeightKg = null;
  JOB.weightBilling = null;
  billingFails = false;
  evidence = { uploadedSlots: [...ALL_REQUIRED_SLOTS], weightsRecorded: true };
  officeBells.length = 0;
  clearedBellPrefixes.length = 0;
  clearOutbound();
  setMessagingProvidersForTests(recordingProviders());
});

/**
 * The covering email (M7.7 · M8.4).
 *
 * "Sent" used to mean a status column. These are about the invoice actually
 * arriving at the desk that pays it.
 */
describe('what the customer receives', () => {
  it('emails the accounts contact, not the site foreman', async () => {
    const draft = invoices.seed({ status: 'draft' });

    await invoiceService.send([draft.id], OFFICE);

    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]?.to).toBe('accounts@clarendon.com.au');
  });

  /** An AP system rejects an invoice with no PO on it (Matt, 9:56). */
  it('quotes the purchase order and the amount', async () => {
    const draft = invoices.seed({ status: 'draft' });

    await invoiceService.send([draft.id], OFFICE);

    expect(sentMessages[0]?.subject).toContain('Clarendon Homes');
    expect(sentMessages[0]?.body).toContain('including GST');
  });

  /*
   * ⚠️ The email said INV-104312 while the PDF it carried said PGA-104312 and
   * asked for that as the payment reference. One number, from one context.
   */
  it('calls the invoice by the number printed on its PDF', async () => {
    const draft = invoices.seed({ status: 'draft' });

    await invoiceService.send([draft.id], OFFICE);

    const number = `PGA-${String(draft.invoiceNumber)}`;
    expect(sentMessages[0]?.subject).toContain(`Invoice ${number}`);
    expect(sentMessages[0]?.body).toContain(`Invoice ${number}`);
    expect(sentMessages[0]?.subject).not.toContain('INV-');
  });

  /* It asks for a reply, so it must come from where replies are read. */
  it('goes from the accounts mailbox', async () => {
    const draft = invoices.seed({ status: 'draft' });

    await invoiceService.send([draft.id], OFFICE);

    expect(sentMessages[0]?.mailbox).toBe('accounts');
  });

  /*
   * ⚠️ Only the rows that actually moved. A grid selection routinely holds
   * invoices that were sent last week, and a second covering email for one of
   * them reads as a duplicate bill.
   */
  it('says nothing about an invoice that had already been sent', async () => {
    const already = invoices.seed({ status: 'sent' });
    const draft = invoices.seed({ status: 'draft' });

    await invoiceService.send([already.id, draft.id], OFFICE);

    expect(sentMessages).toHaveLength(1);
  });

  /** A dead mailbox must not roll back a batch of forty invoices. */
  it('still marks the invoice sent when the email fails', async () => {
    providerFailure.message = 'mailbox full';
    const draft = invoices.seed({ status: 'draft' });

    await expect(invoiceService.send([draft.id], OFFICE)).resolves.toBe(1);
    expect(invoices.all.find((row) => row.id === draft.id)?.status).toBe('sent');
  });
});

describe('the split (M7.2)', () => {
  /*
   * ⚠️ The test this whole domain exists for. The pickup's money must not wait
   * on a PO for a $90 contamination charge.
   */
  it('sends the job out now and makes the extras wait on their own PO', async () => {
    charges = [...BASE_CHARGES, DRIVER_CHARGE];

    const created = await invoiceService.generateForJob(JOB.id, OFFICE);

    expect(created).toHaveLength(2);

    const base = invoices.byKind('base');
    const extra = invoices.byKind('additional-charges');

    // The job as sold, against the PO the customer already gave us — ready to go.
    expect(base?.status).toBe('draft');
    expect(base?.poNumber).toBe('PO-88213');
    expect(base?.subtotalExGst).toBe('351.75');

    // The extras carry NO PO, even though the base has one. That is the split.
    expect(extra?.status).toBe('awaiting-po');
    expect(extra?.poNumber).toBeNull();
    expect(extra?.subtotalExGst).toBe('90.00');
  });

  /*
   * Matt, 09:55: *"the original invoice for the job… has to go out exactly
   * matching what the build has given us."*
   *
   * The base invoice is priced on the order's two bags and must stay at that
   * figure. The two extra bags the driver found are worth real money, and they
   * belong on the invoice that waits for a second PO — not folded into the
   * ordered line, where they would make the base invoice disagree with the
   * builder's order and be rejected weeks later (Matt, 09:56).
   */
  it('keeps extra bags off the invoice that has to match the order', async () => {
    charges = [...BASE_CHARGES, EXTRA_BAGS_CHARGE];

    const created = await invoiceService.generateForJob(JOB.id, OFFICE);

    expect(created).toHaveLength(2);

    const base = invoices.byKind('base');
    const extra = invoices.byKind('additional-charges');

    // Unchanged by the overage — still the job exactly as ordered.
    expect(base?.poNumber).toBe('PO-88213');
    expect(base?.subtotalExGst).toBe('351.75');
    // Invoice lines carry a description, not a code — so this asserts on the
    // wording the overage charge is raised with.
    expect(base?.lines).toHaveLength(2);
    expect(base?.lines.some((line) => /purchase order/i.test(line.description))).toBe(false);

    // The excess, on its own invoice, waiting on a purchase order.
    expect(extra?.status).toBe('awaiting-po');
    expect(extra?.poNumber).toBeNull();
    expect(extra?.subtotalExGst).toBe('60.00');
  });

  it('puts driver charges on the second invoice and nothing else', async () => {
    charges = [...BASE_CHARGES, DRIVER_CHARGE];
    await invoiceService.generateForJob(JOB.id, OFFICE);

    expect(invoices.byKind('base')?.lines).toHaveLength(2);
    expect(invoices.byKind('additional-charges')?.lines).toHaveLength(1);
    expect(invoices.byKind('additional-charges')?.lines[0]?.raisedBy).toBe('Troy Holm');
  });

  /*
   * The split exists to unblock cash. Where nothing is blocked it would only be
   * noise on a builder's desk.
   */
  it('puts everything on one invoice when the account needs no PO', async () => {
    ACCOUNT.poPolicy = 'not-required';
    charges = [...BASE_CHARGES, DRIVER_CHARGE];

    const created = await invoiceService.generateForJob(JOB.id, OFFICE);

    expect(created).toHaveLength(1);
    expect(invoices.byKind('base')?.lines).toHaveLength(3);
    expect(invoices.byKind('base')?.subtotalExGst).toBe('441.75');
    expect(invoices.byKind('base')?.status).toBe('draft');
  });

  it('raises only a base invoice when the driver reported nothing', async () => {
    const created = await invoiceService.generateForJob(JOB.id, OFFICE);

    expect(created).toHaveLength(1);
    expect(invoices.byKind('additional-charges')).toBeUndefined();
  });

  /*
   * A PO-required account whose job never carried a PO. The base invoice cannot
   * go out either — that is the queue doing its job (M7.3).
   */
  it('holds the base invoice too when the job has no PO at all', async () => {
    JOB.poNumber = null;

    await invoiceService.generateForJob(JOB.id, OFFICE);

    expect(invoices.byKind('base')?.status).toBe('awaiting-po');
  });
});

describe('the money adds up', () => {
  it('reproduces Matt’s Domain job to the cent', async () => {
    await invoiceService.generateForJob(JOB.id, OFFICE);

    // 823.41 m² × $0.16 = $131.75, plus the $220 Sydney service fee.
    const base = invoices.byKind('base');
    expect(base?.subtotalExGst).toBe('351.75');
    expect(base?.gst).toBe('35.18');
    expect(base?.totalIncGst).toBe('386.93');
  });

  it('rounds GST once on the total, not per line', async () => {
    charges = [
      { ...BASE_CHARGES[0]!, amount: '0.05' },
      { ...BASE_CHARGES[1]!, amount: '0.05' },
    ];

    await invoiceService.generateForJob(JOB.id, OFFICE);

    // Per-line rounding would give 0.01 + 0.01 = 0.02 against a 0.10 subtotal.
    expect(invoices.byKind('base')?.subtotalExGst).toBe('0.10');
    expect(invoices.byKind('base')?.gst).toBe('0.01');
  });

  it('sets a due date in calendar days, not business days', async () => {
    await invoiceService.generateForJob(JOB.id, OFFICE);

    const base = invoices.byKind('base');
    const issued = new Date(`${base?.issuedOn ?? ''}T00:00:00Z`);
    const due = new Date(`${base?.dueOn ?? ''}T00:00:00Z`);

    // An invoice due date is a banking term the customer agreed to — "7 days"
    // means seven days, unlike the job SLA which skips weekends.
    expect((due.getTime() - issued.getTime()) / 86_400_000).toBe(7);
  });
});

describe('not billing twice', () => {
  /*
   * ⚠️ A retried completion, or two office staff clicking at once. The database
   * has a unique index; this is the check that gives the second caller an
   * explanation rather than a duplicate-key error.
   */
  it('does not raise a second invoice for the same job and kind', async () => {
    await invoiceService.generateForJob(JOB.id, OFFICE);

    /*
     * An explanation, not an empty list. This used to resolve with `[]` and a
     * 201, which reads to the caller as "done" — so pressing it twice looked
     * like it worked twice while the second press silently did nothing.
     */
    await expect(invoiceService.generateForJob(JOB.id, OFFICE)).rejects.toMatchObject({
      status: 409,
    });

    expect(invoices.all).toHaveLength(1);
  });

  it('raises only the missing kind on a re-run', async () => {
    await invoiceService.generateForJob(JOB.id, OFFICE);

    // The driver's charge is approved after the base invoice went out.
    charges = [...BASE_CHARGES, DRIVER_CHARGE];
    const second = await invoiceService.generateForJob(JOB.id, OFFICE);

    expect(second).toHaveLength(1);
    expect(second[0]?.kind).toBe('additional-charges');
    expect(invoices.all).toHaveLength(2);
  });
});

/*
 * ⚠️ REGRESSION — a charge approved after the job's invoice was raised.
 *
 * Billing only ever created, and refused once the job had an invoice of each
 * kind. A $120 futile fee approved eleven minutes after its job was invoiced sat
 * on the job, on no invoice, with the Raise invoice button already gone.
 */
describe('a charge approved after the job was invoiced', () => {
  it('joins the invoice while it is still unsent', async () => {
    ACCOUNT.poPolicy = 'not-required';
    await invoiceService.generateForJob(JOB.id, OFFICE);

    charges = [...BASE_CHARGES, DRIVER_CHARGE];
    const second = await invoiceService.generateForJob(JOB.id, OFFICE);

    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ kind: 'base', change: 'updated' });
    expect(invoices.all).toHaveLength(1);
    expect(invoices.byKind('base')?.lines).toHaveLength(3);
    expect(invoices.byKind('base')?.subtotalExGst).toBe('441.75');
  });

  it('rides on a second invoice once the first has gone out', async () => {
    ACCOUNT.poPolicy = 'not-required';
    await invoiceService.generateForJob(JOB.id, OFFICE);
    const base = invoices.byKind('base');
    if (base) base.status = 'sent';

    charges = [...BASE_CHARGES, DRIVER_CHARGE];
    const second = await invoiceService.generateForJob(JOB.id, OFFICE);

    expect(second).toHaveLength(1);
    // No PO policy, so it is ready to send and carries the job's reference.
    expect(second[0]).toMatchObject({
      kind: 'additional-charges',
      change: 'created',
      status: 'draft',
      poNumber: 'PO-88213',
    });
    // The invoice the customer is holding is untouched.
    expect(invoices.byKind('base')?.lines).toHaveLength(2);
  });

  it('says so, rather than billing twice, when the extras invoice has already gone out', async () => {
    charges = [...BASE_CHARGES, DRIVER_CHARGE];
    await invoiceService.generateForJob(JOB.id, OFFICE);
    const extra = invoices.byKind('additional-charges');
    if (extra) extra.status = 'sent';

    charges = [...BASE_CHARGES, DRIVER_CHARGE, EXTRA_BAGS_CHARGE];

    await expect(invoiceService.generateForJob(JOB.id, OFFICE)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/already been sent/) as unknown,
    });
    expect(invoices.all).toHaveLength(2);
  });

  it('keeps the job on Awaiting PO while another of its invoices still waits', async () => {
    invoices.seed({ status: 'awaiting-po', jobId: JOB.id, kind: 'base' });
    const extra = invoices.seed({
      status: 'awaiting-po',
      jobId: JOB.id,
      kind: 'additional-charges',
    });

    await invoiceService.recordPo(extra.id, 'PO-99001', OFFICE);

    expect(invoiceStatusWrites.at(-1)).toMatchObject({ jobId: JOB.id, status: 'awaiting-po' });
  });
});

/*
 * ⚠️ REGRESSION — a futile job billed at full price.
 *
 * Its service fee, area and bags were written at booking for a pickup that
 * never happened, and they went on the invoice beside the fee: $930 for a truck
 * turned away at the gate, before the rebooked job billed the full price again.
 */
describe('a futile job bills the fee and nothing else', () => {
  const FUTILE_FEE = {
    ...DRIVER_CHARGE,
    id: 'chg9',
    code: 'futile-pickup',
    description: 'Futile pickup',
    unitRate: '120.00',
    amount: '120.00',
  };

  it('leaves the pickup it never made off the invoice', async () => {
    ACCOUNT.poPolicy = 'not-required';
    JOB.status = 'futile';
    charges = [...BASE_CHARGES, FUTILE_FEE];

    await invoiceService.generateForJob(JOB.id, OFFICE);

    const base = invoices.byKind('base');
    expect(base?.lines).toHaveLength(1);
    expect(base?.lines[0]?.description).toBe('Futile pickup');
    expect(base?.subtotalExGst).toBe('120.00');
  });

  it('corrects a full-price draft raised before the rule', async () => {
    ACCOUNT.poPolicy = 'not-required';
    JOB.status = 'futile';
    invoices.seed({
      status: 'draft',
      jobId: JOB.id,
      kind: 'base',
      subtotalExGst: '351.75',
      lines: BASE_CHARGES.map((charge) => ({
        description: charge.description,
        quantity: charge.quantity,
        unitRate: charge.unitRate,
        amount: charge.amount,
        raisedBy: null,
        sourceChargeId: charge.id,
      })),
    });
    charges = [...BASE_CHARGES, FUTILE_FEE];

    const raised = await invoiceService.generateForJob(JOB.id, OFFICE);

    expect(raised[0]).toMatchObject({ kind: 'base', change: 'updated' });
    expect(invoices.all).toHaveLength(1);
    expect(invoices.byKind('base')?.subtotalExGst).toBe('120.00');
  });

  it('puts a PO customer’s fee on its own invoice and drops a full-price draft', async () => {
    JOB.status = 'futile';
    invoices.seed({
      status: 'draft',
      jobId: JOB.id,
      kind: 'base',
      lines: BASE_CHARGES.map((charge) => ({
        description: charge.description,
        quantity: charge.quantity,
        unitRate: charge.unitRate,
        amount: charge.amount,
        raisedBy: null,
        sourceChargeId: charge.id,
      })),
    });
    charges = [...BASE_CHARGES, FUTILE_FEE];

    await invoiceService.generateForJob(JOB.id, OFFICE);

    expect(invoices.byKind('base')).toBeUndefined();
    expect(invoices.byKind('additional-charges')).toMatchObject({
      status: 'awaiting-po',
      subtotalExGst: '120.00',
    });
  });

  it('has nothing to bill once the fee is waived', async () => {
    JOB.status = 'futile';
    // The office rejected the fee, so it is not billable — and nothing else is.
    charges = [...BASE_CHARGES];

    await expect(invoiceService.generateForJob(JOB.id, OFFICE)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/futile fee/) as unknown,
    });
    expect(invoices.all).toHaveLength(0);
  });
});

/*
 * M2.7 → M7.3 — approving a charge bills it.
 *
 * The approvals screen promised an approved charge "moves to the Awaiting PO
 * queue", and nothing moved. These pin what an approval now does to the money.
 */
describe('billing on approval', () => {
  it('bills a finished job the moment its charge is approved', async () => {
    charges = [...BASE_CHARGES, DRIVER_CHARGE];

    const result = await invoiceService.billApprovedCharges([JOB.id]);

    expect(result.awaitingJobCompletion).toEqual([]);
    expect(result.notInvoiced).toEqual([]);
    expect(result.invoices).toEqual([
      expect.objectContaining({ kind: 'base', status: 'draft', change: 'created' }),
      expect.objectContaining({
        kind: 'additional-charges',
        status: 'awaiting-po',
        change: 'created',
        jobNumber: JOB.jobNumber,
      }),
    ]);
  });

  it('leaves a job still under way to be billed with the job', async () => {
    JOB.status = 'arrived';
    charges = [...BASE_CHARGES, DRIVER_CHARGE];

    const result = await invoiceService.billApprovedCharges([JOB.id]);

    expect(result.awaitingJobCompletion).toEqual([JOB.jobNumber]);
    expect(result.invoices).toEqual([]);
    expect(invoices.all).toHaveLength(0);
  });

  /*
   * The approval is already committed. A billing failure must come back as a
   * report — never as an error that makes the office think the decision failed.
   */
  it('reports a billing failure rather than throwing it', async () => {
    billingFails = true;

    const result = await invoiceService.billApprovedCharges([JOB.id]);

    expect(result.invoices).toEqual([]);
    expect(result.notInvoiced).toEqual([expect.objectContaining({ jobNumber: JOB.jobNumber })]);
  });
});

describe('what may be invoiced at all', () => {
  it('refuses a job that is still on a truck', async () => {
    JOB.status = 'in-transit';

    // The driver may yet report contamination; the charges are not final.
    await expect(invoiceService.generateForJob(JOB.id, OFFICE)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('invoices a futile job — that is the money loop', async () => {
    JOB.status = 'futile';
    charges = [{ ...DRIVER_CHARGE, code: 'futile-pickup', amount: '120.00' }];

    await expect(invoiceService.generateForJob(JOB.id, OFFICE)).resolves.toHaveLength(1);
  });

  it('refuses when every charge is still pending approval', async () => {
    charges = [];

    await expect(invoiceService.generateForJob(JOB.id, OFFICE)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('refuses a customer trying to raise their own invoice', async () => {
    await expect(invoiceService.generateForJob(JOB.id, CUSTOMER)).rejects.toMatchObject({
      status: 403,
    });
  });
});

describe('sending (M7.7)', () => {
  /*
   * ⚠️ The rule the queue exists for. A builder's AP system rejects an invoice
   * with no PO on it (Matt, 9:56), so sending one is worse than not sending.
   */
  it('refuses to send an invoice still waiting on a PO', async () => {
    const waiting = invoices.seed({ status: 'awaiting-po' });

    await expect(invoiceService.send([waiting.id], OFFICE)).rejects.toMatchObject({ status: 409 });
    expect(invoices.all[0]?.status).toBe('awaiting-po');
  });

  it('sends drafts and reports how many moved', async () => {
    const a = invoices.seed({ status: 'draft' });
    const b = invoices.seed({ status: 'draft' });
    const blocked = invoices.seed({ status: 'awaiting-po' });

    // Partial by design: a grid selection is expected to contain rows that
    // cannot move, and failing the batch would make the button useless.
    await expect(invoiceService.send([a.id, b.id, blocked.id], OFFICE)).resolves.toBe(2);
    expect(invoices.all.filter((invoice) => invoice.status === 'sent')).toHaveLength(2);
  });

  it('does not re-send an invoice that has already gone', async () => {
    const sent = invoices.seed({ status: 'sent' });

    await expect(invoiceService.send([sent.id], OFFICE)).rejects.toMatchObject({ status: 409 });
  });

  it('refuses a customer sending invoices', async () => {
    const draft = invoices.seed({ status: 'draft' });

    await expect(invoiceService.send([draft.id], CUSTOMER)).rejects.toMatchObject({ status: 403 });
  });
});

describe('the awaiting-PO queue (M7.3)', () => {
  it('releases an invoice when its PO is recorded', async () => {
    const waiting = invoices.seed({ status: 'awaiting-po', jobId: JOB.id });

    await invoiceService.recordPo(waiting.id, '  PO-99001  ', OFFICE);

    // Recording the PO IS the exit condition. Leaving it in the queue with a PO
    // printed beside it is how a queue stops being trusted.
    expect(invoices.all[0]?.status).toBe('draft');
    expect(invoices.all[0]?.poNumber).toBe('PO-99001');
  });

  it('moves the job’s rollup so the jobs grid agrees — released means waiting for approval', async () => {
    const waiting = invoices.seed({ status: 'awaiting-po', jobId: JOB.id });

    await invoiceService.recordPo(waiting.id, 'PO-99001', OFFICE);

    // Released is a draft: raised, sent to nobody (27 Nov). Not "Invoiced".
    expect(invoiceStatusWrites.at(-1)).toMatchObject({
      jobId: JOB.id,
      status: 'waiting-approval',
    });
  });

  it('does not un-send a sent invoice when a PO is recorded late', async () => {
    const sent = invoices.seed({ status: 'sent' });

    await invoiceService.recordPo(sent.id, 'PO-99002', OFFICE);

    expect(invoices.all[0]?.status).toBe('sent');
  });

  it('refuses an empty PO number', async () => {
    const waiting = invoices.seed({ status: 'awaiting-po' });

    await expect(invoiceService.recordPo(waiting.id, '   ', OFFICE)).rejects.toMatchObject({
      status: 422,
    });
  });

  /* Approving without a PO would defeat the account's whole policy. */
  it('refuses to approve an invoice that still has no PO', async () => {
    const waiting = invoices.seed({ status: 'awaiting-po', poNumber: null });

    await expect(invoiceService.approve([waiting.id], OFFICE)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('approves one whose PO arrived', async () => {
    const waiting = invoices.seed({ status: 'awaiting-po', poNumber: 'PO-99003' });

    await expect(invoiceService.approve([waiting.id], OFFICE)).resolves.toBe(1);
    expect(invoices.all[0]?.status).toBe('draft');
  });
});

describe('customers see their own and no more', () => {
  it('404s another account’s invoice', async () => {
    const other = invoices.seed({ status: 'sent', accountId: 'acc0000000000000000000zz' });

    // 404, not 403 — a 403 confirms it exists, and an invoice carries what
    // somebody pays.
    await expect(invoiceService.get(other.id, CUSTOMER)).rejects.toMatchObject({ status: 404 });
  });

  it('lets a customer read their own', async () => {
    const mine = invoices.seed({ status: 'sent', accountId: ACCOUNT.id });

    await expect(invoiceService.get(mine.id, CUSTOMER)).resolves.toMatchObject({ id: mine.id });
  });

  it('fails closed when a customer session carries no account', async () => {
    const mine = invoices.seed({ status: 'sent', accountId: ACCOUNT.id });

    await expect(
      invoiceService.get(mine.id, { ...CUSTOMER, accountId: null }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('will not render a PDF for someone else’s invoice', async () => {
    const other = invoices.seed({ status: 'sent', accountId: 'acc0000000000000000000zz' });

    await expect(invoiceService.requestPdf([other.id], CUSTOMER)).rejects.toMatchObject({
      status: 404,
    });
  });
});

/* ── M7.6 · getting the document into somebody's hands ───────────────────── */

describe('invoice PDFs (M7.6)', () => {
  beforeEach(() => {
    renderedIds.length = 0;
    unrenderable.clear();
  });

  /*
   * The whole point of the change: this used to render into storage and answer
   * with a count, so the document existed and nobody could open it.
   */
  it('answers with a link and a filename, not just a count', async () => {
    const invoice = invoices.seed({ status: 'sent' });

    const result = await invoiceService.requestPdf([invoice.id], OFFICE);

    expect(result.requested).toBe(1);
    expect(result.downloads).toEqual([
      {
        id: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        fileName: `Invoice PGA-${String(invoice.invoiceNumber)}.pdf`,
        url: `https://storage.test/invoices/${invoice.id}/pdf?signed`,
      },
    ]);
  });

  /*
   * ⚠️ The rule that protects a document somebody has already been sent.
   *
   * Re-rendering on download would reprint the invoice against today's
   * branding, template and rates — so a copy pulled a year later would not
   * match the one in the builder's filing system, and the difference would
   * surface in a payment dispute.
   */
  it('serves the stored PDF rather than drawing a new one', async () => {
    const invoice = invoices.seed({ status: 'sent', pdfKey: 'invoices/original/pdf' });

    const result = await invoiceService.requestPdf([invoice.id], OFFICE);

    expect(renderedIds).toEqual([]);
    expect(result.downloads[0]?.url).toBe('https://storage.test/invoices/original/pdf?signed');
  });

  /*
   * A brand with no template fails that invoice alone. Reporting the batch as
   * a success is how somebody walks away believing they have three invoices
   * and has two.
   */
  it('drops the one that cannot be rendered and returns the rest', async () => {
    const good = invoices.seed({ status: 'sent' });
    const broken = invoices.seed({ status: 'sent' });
    unrenderable.add(broken.id);

    const result = await invoiceService.requestPdf([good.id, broken.id], OFFICE);

    expect(result.requested).toBe(2);
    expect(result.downloads).toHaveLength(1);
    expect(result.downloads[0]?.id).toBe(good.id);
  });

  it('refuses an empty selection', async () => {
    await expect(invoiceService.requestPdf([], OFFICE)).rejects.toMatchObject({ status: 422 });
  });
});

describe('Xero (I1)', () => {
  beforeEach(() => {
    xeroPushes.length = 0;
  });

  /*
   * ⚠️ This used to assert that a retry set `xeroState` to `unknown`.
   *
   * That was correct while the retry only re-queued: the push was a job that
   * had not happened, and `unknown` said so. The retry now performs the push
   * and waits, so the invoice ends on a real outcome and `unknown` would be a
   * state nothing ever leaves.
   */
  it('actually pushes, and reports what Xero did', async () => {
    const failed = invoices.seed({ status: 'sent', xeroState: 'failed' });

    const result = await invoiceService.retryXero(failed.id, OFFICE);

    expect(xeroPushes).toEqual([failed.id]);
    expect(result).toEqual({ pushed: true, message: null });
  });

  it('refuses to push an invoice that has not been sent', async () => {
    const draft = invoices.seed({ status: 'draft' });

    await expect(invoiceService.retryXero(draft.id, OFFICE)).rejects.toMatchObject({ status: 409 });
    // And nothing reached Xero — a draft must never enter the ledger.
    expect(xeroPushes).toEqual([]);
  });

  it('pushes every invoice in a batch that was actually sent', async () => {
    const a = invoices.seed({ status: 'draft' });
    const b = invoices.seed({ status: 'draft' });

    await invoiceService.send([a.id, b.id], OFFICE);

    expect(xeroPushes).toEqual([a.id, b.id]);
  });
});

/*
 * Matt, 21 Oct: "the job invoice itself gets sent immediately. And we wait for
 * the POs and approve those once we receive those POs."
 */
/*
 * Matt, 6 Nov: the FREIGHT ITEM decides the brand. A PlastaGo customer's brick
 * pickup — a job frozen on BrickGo's brand — is a BrickGo invoice, with BrickGo's
 * prefix, letterhead and default terms.
 */
describe('the brand an invoice is issued under (6 Nov)', () => {
  it('is the JOB’s brand, not the customer’s', async () => {
    const original = JOB.brandId;
    JOB.brandId = BRAND.easylift;
    try {
      await invoiceService.invoiceCompletedJob(JOB.id);

      expect(invoices.all[0]?.brandId).toBe(BRAND.easylift);
      expect(ACCOUNT.brandId).not.toBe(BRAND.easylift);
    } finally {
      JOB.brandId = original;
    }
  });

  it('takes its default payment days from the job’s brand when the customer has none', async () => {
    const original = { brand: JOB.brandId, days: ACCOUNT.paymentTermsDays };
    JOB.brandId = BRAND.easylift;
    ACCOUNT.paymentTermsDays = 0;
    const easylift = brands.rows.get(BRAND.easylift);
    if (easylift) easylift.paymentTermsDays = 21;
    try {
      await invoiceService.invoiceCompletedJob(JOB.id);

      const raised = invoices.all[0];
      const days =
        raised?.issuedOn && raised.dueOn
          ? (Date.parse(raised.dueOn) - Date.parse(raised.issuedOn)) / 86_400_000
          : null;
      expect(days).toBe(21);
    } finally {
      JOB.brandId = original.brand;
      ACCOUNT.paymentTermsDays = original.days;
    }
  });
});

/*
 * Matt, 27 Nov — a per-kg job is billed on its real weight. Under "Send
 * automatically" a hand load waits for its truck's weighbridge figure, and a kg
 * far from the expected waits for the office; everything else still goes.
 */
describe('a per-kg job under Send automatically (27 Nov)', () => {
  beforeEach(async () => {
    await settings.repository.saveInvoiceSending({
      mode: 'automatic',
      userId: 'usr0000000000000000000a0',
      name: 'Matt Ryan',
    });
    JOB.areaPriced = false;
    JOB.weightPriced = true;
    JOB.expectedWeightKg = 200;
  });

  it('raises a hand load’s invoice but waits for the weighbridge before sending it', async () => {
    JOB.weightBilling = perKg({ waitingForWeighbridge: true });

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all).toHaveLength(1);
    expect(invoices.all[0]?.status).toBe('draft');
    expect(result.sent).toEqual([]);
    expect(result.waiting).toEqual([invoices.all[0]?.invoiceNumber]);
    expect(sentMessages).toHaveLength(0);
    expect(officeBells[0]).toMatchObject({
      title: `Job #${String(JOB.jobNumber)} — invoice waiting for the weighbridge`,
      body: "It is charged per kg and was hand loaded, so it is billed on its expected 200 kg for now. It goes on its own once the truck's weighbridge figure is in — or check it and press Approve & send.",
    });
  });

  it('holds a kg far from the expected for the office to check', async () => {
    JOB.weightBilling = perKg({ kg: 2050, source: 'crane-scale', bigDifference: true });

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all[0]?.status).toBe('draft');
    expect(result.sent).toEqual([]);
    expect(officeBells[0]).toMatchObject({
      title: `Job #${String(JOB.jobNumber)} — check the kg before it is sent`,
      body: 'It is billed on 2050 kg (Crane scale), far from the expected 200 kg, so it was not sent. Check it, use Set kg if it is wrong, then press Approve & send.',
    });
  });

  it('sends a bagged job on its crane-scale kg straight away', async () => {
    JOB.weightBilling = perKg({ kg: 205, source: 'crane-scale' });

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all[0]?.status).toBe('sent');
    expect(result.sent).toEqual([invoices.all[0]?.invoiceNumber]);
  });

  it('sends the waiting invoice once the weighbridge figure is in', async () => {
    JOB.weightBilling = perKg({ waitingForWeighbridge: true });
    await invoiceService.invoiceCompletedJob(JOB.id);

    JOB.weightBilling = perKg({ kg: 230, source: 'weighbridge' });
    const result = await invoiceService.sendWeighedInvoice(JOB.id);

    expect(invoices.all[0]?.status).toBe('sent');
    expect(result.sent).toEqual([invoices.all[0]?.invoiceNumber]);
    expect(sentMessages.map((message) => message.to)).toEqual(['accounts@clarendon.com.au']);
  });

  it('does not send it when the weighbridge figure is far from the expected', async () => {
    JOB.weightBilling = perKg({ waitingForWeighbridge: true });
    await invoiceService.invoiceCompletedJob(JOB.id);

    JOB.weightBilling = perKg({ kg: 260, source: 'weighbridge-split', estimated: true, bigDifference: true });
    const result = await invoiceService.sendWeighedInvoice(JOB.id);

    expect(invoices.all[0]?.status).toBe('draft');
    expect(result.sent).toEqual([]);
  });

  it('sends nothing on a weighbridge figure under Hold for approval', async () => {
    JOB.weightBilling = perKg({ waitingForWeighbridge: true });
    await invoiceService.invoiceCompletedJob(JOB.id);
    await settings.repository.saveInvoiceSending({
      mode: 'hold',
      userId: 'usr0000000000000000000a0',
      name: 'Matt Ryan',
    });

    JOB.weightBilling = perKg({ kg: 230, source: 'weighbridge' });
    await invoiceService.sendWeighedInvoice(JOB.id);

    expect(invoices.all[0]?.status).toBe('draft');
    expect(sentMessages).toHaveLength(0);
  });

  it('still holds a job with no kg at all, for Set kg', async () => {
    JOB.weightBilling = perKg({ kg: null, expectedKg: null });

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all).toHaveLength(0);
    expect(result.held).toEqual(['its kg']);
  });
});

describe('invoicing on completion — Send automatically (21 Oct)', () => {
  // The 21 Oct behaviour, now behind the Super Admin's switch (27 Nov).
  beforeEach(async () => {
    await settings.repository.saveInvoiceSending({
      mode: 'automatic',
      userId: 'usr0000000000000000000a0',
      name: 'Matt Ryan',
    });
  });

  it('creates and sends the invoice when the driver completes the job', async () => {
    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all).toHaveLength(1);
    expect(invoices.all[0]).toMatchObject({ kind: 'base', status: 'sent' });
    expect(result.sent).toEqual([invoices.all[0]?.invoiceNumber]);
    expect(sentMessages.map((message) => message.to)).toEqual(['accounts@clarendon.com.au']);
    expect(officeBells).toHaveLength(0);
  });

  it('leaves it awaiting a PO when the customer needs one and the job has none', async () => {
    JOB.poNumber = null;

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all[0]?.status).toBe('awaiting-po');
    expect(result.sent).toEqual([]);
    expect(sentMessages).toHaveLength(0);
  });

  it('holds back a job missing a required photo, and tells the office what is missing', async () => {
    evidence = {
      uploadedSlots: ['front-of-site', 'pile-after', 'site-closed'],
      weightsRecorded: true,
    };

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all).toHaveLength(0);
    expect(result.held).toEqual(['the pile before photo']);
    expect(officeBells[0]).toMatchObject({
      title: `Job #${String(JOB.jobNumber)} was not invoiced automatically`,
      href: `/admin/jobs/${JOB.id}`,
    });
    expect(officeBells[0]?.body).toContain('the pile before photo');
  });

  /*
   * 7 Dec — "site closed photo or cars still on-site photo, not both". A driver
   * who could not close the site takes Cars on site INSTEAD, and the job is
   * billed like any other: the hold reads the same rule as the Complete button.
   */
  it('invoices a job with Cars on site taken instead of Site closed', async () => {
    evidence = {
      uploadedSlots: ['front-of-site', 'pile-before', 'pile-after', 'cars-on-site'],
      weightsRecorded: true,
    };

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(result.held).toEqual([]);
    expect(invoices.all).toHaveLength(1);
    expect(invoices.all[0]).toMatchObject({ kind: 'base', status: 'sent' });
    expect(officeBells).toHaveLength(0);
  });

  it('invoices a job with both Site closed and Cars on site — taking both is never held', async () => {
    evidence = {
      uploadedSlots: [...ALL_REQUIRED_SLOTS, 'cars-on-site'],
      weightsRecorded: true,
    };

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(result.held).toEqual([]);
    expect(invoices.all).toHaveLength(1);
  });

  it('holds back a job with neither Site closed nor Cars on site, naming them as ONE photo', async () => {
    evidence = {
      uploadedSlots: ['front-of-site', 'pile-before', 'pile-after'],
      weightsRecorded: true,
    };

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all).toHaveLength(0);
    expect(result.held).toEqual(['the site closed or cars on site photo']);
    expect(officeBells[0]?.body).toBe(
      'It was completed without the site closed or cars on site photo. Check the job and use Raise invoice.',
    );
  });

  it('holds back a job with nothing recorded as collected', async () => {
    evidence = { uploadedSlots: [...ALL_REQUIRED_SLOTS], weightsRecorded: false };

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all).toHaveLength(0);
    expect(result.held).toEqual(['what was collected']);
  });

  it('tells the office when nobody received the email, and keeps it sent', async () => {
    providerFailure.message = 'mailbox unavailable';

    await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all[0]?.status).toBe('sent');
    expect(officeBells[0]?.title).toBe(
      'Invoice PGA-' + String(invoices.all[0]?.invoiceNumber) + ' was not emailed',
    );
    expect(officeBells[0]?.body).toContain('mailbox unavailable');
    expect(officeBells[0]?.href).toBe(`/admin/invoices/${String(invoices.all[0]?.id)}`);
  });

  it('never throws, and tells the office, when billing fails', async () => {
    billingFails = true;

    await expect(invoiceService.invoiceCompletedJob(JOB.id)).resolves.toMatchObject({ sent: [] });
    expect(officeBells[0]?.title).toBe(
      `Job #${String(JOB.jobNumber)} could not be invoiced automatically`,
    );
  });

  it('does nothing for a job that was not completed', async () => {
    JOB.status = 'futile';

    await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all).toHaveLength(0);
    expect(officeBells).toHaveLength(0);
  });

  it('does not bill or email twice when the completion is replayed', async () => {
    await invoiceService.invoiceCompletedJob(JOB.id);
    await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all).toHaveLength(1);
    expect(sentMessages).toHaveLength(1);
  });
});

describe('resending an invoice (21 Oct)', () => {
  it('emails a sent invoice again, to every address', async () => {
    const sent = invoices.seed({ status: 'sent' });

    const result = await invoiceService.resend(sent.id, OFFICE);

    expect(result.sentTo).toHaveLength(1);
    expect(result.failed).toEqual([]);
    expect(sentMessages.map((message) => message.to)).toEqual(['accounts@clarendon.com.au']);
  });

  it('says which address failed', async () => {
    const sent = invoices.seed({ status: 'sent' });
    providerFailure.message = 'mailbox unavailable';

    const result = await invoiceService.resend(sent.id, OFFICE);

    expect(result.sentTo).toEqual([]);
    expect(result.failed[0]?.reason).toBe('mailbox unavailable');
  });

  it('refuses an invoice that has not been sent yet', async () => {
    const draft = invoices.seed({ status: 'draft' });
    const waiting = invoices.seed({ status: 'awaiting-po' });

    await expect(invoiceService.resend(draft.id, OFFICE)).rejects.toMatchObject({ status: 409 });
    await expect(invoiceService.resend(waiting.id, OFFICE)).rejects.toMatchObject({ status: 409 });
    expect(sentMessages).toHaveLength(0);
  });

  it('refuses a customer', async () => {
    const sent = invoices.seed({ status: 'sent' });

    await expect(invoiceService.resend(sent.id, CUSTOMER)).rejects.toMatchObject({ status: 403 });
  });

  it('emails once on a double click — the second press inside a minute is refused', async () => {
    const sent = invoices.seed({ status: 'sent' });

    await invoiceService.resend(sent.id, OFFICE);
    await expect(invoiceService.resend(sent.id, OFFICE)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('a moment ago'),
    });
    expect(sentMessages).toHaveLength(1);
  });

  it('says so when the customer has nobody to send it to', async () => {
    const sent = invoices.seed({ status: 'sent' });
    const contacts = ACCOUNT.contacts;
    ACCOUNT.contacts = [];

    try {
      await expect(invoiceService.resend(sent.id, OFFICE)).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining('has nobody ticked for invoices'),
      });
    } finally {
      ACCOUNT.contacts = contacts;
    }
  });

  /*
   * Matt, 7 Dec: invoices to accounts contacts, and the wrong place stops him
   * using the system. It used to fall back to any contact with an email — the
   * site foreman here — when nobody was the accounts contact.
   */
  it('never sends it to a contact not ticked for invoices', async () => {
    const sent = invoices.seed({ status: 'sent' });
    const contacts = ACCOUNT.contacts;
    ACCOUNT.contacts = contacts.filter((contact) => !contact.receivesInvoices);

    try {
      await expect(invoiceService.resend(sent.id, OFFICE)).rejects.toMatchObject({ status: 409 });
      expect(sentMessages).toHaveLength(0);
    } finally {
      ACCOUNT.contacts = contacts;
    }
  });

  it('sends it to every contact ticked for invoices (8 Dec)', async () => {
    const sent = invoices.seed({ status: 'sent' });
    const contacts = ACCOUNT.contacts;
    ACCOUNT.contacts = [
      ...contacts,
      {
        id: 'con000000000000000000a2',
        name: 'Second Payables',
        role: 'site',
        receivesInvoices: true,
        receivesPickupEmails: false,
        email: 'payables@clarendon.com.au',
        mobile: null,
        notifyBySms: false,
        notifyByEmail: true,
      },
    ];

    try {
      const result = await invoiceService.resend(sent.id, OFFICE);
      expect(result.sentTo).toHaveLength(2);
      expect(sentMessages.map((message) => message.to).sort()).toEqual([
        'accounts@clarendon.com.au',
        'payables@clarendon.com.au',
      ]);
    } finally {
      ACCOUNT.contacts = contacts;
    }
  });
});

describe('the business details a tax invoice must show (29 Oct)', () => {
  it('will not send while the ABN is missing, and says where to add it', async () => {
    const draft = invoices.seed({ status: 'draft' });
    // The INVOICE's brand is what is checked — per brand since 2 Nov.
    brands.rows.get(BRAND.plastago)!.abn = '';

    await expect(invoiceService.send([draft.id], OFFICE)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('Settings → Brands'),
    });
    expect(invoices.all.find((invoice) => invoice.id === draft.id)?.status).toBe('draft');
    expect(sentMessages).toHaveLength(0);
  });

  it('dates an undated invoice as it goes out', async () => {
    const draft = invoices.seed({ status: 'draft', issuedOn: null, dueOn: null });

    await invoiceService.send([draft.id], OFFICE);

    const sent = invoices.all.find((invoice) => invoice.id === draft.id);
    expect(sent?.issuedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(sent?.dueOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

/**
 * A purchase order with no m², on a customer charged per m² (23 Oct). The job
 * used to be invoiced without its m² charge at all — under-billed, silently.
 */
describe('a job with no m², priced per m² (23 Oct)', () => {
  it('holds the automatic invoice and tells the office to set the m²', async () => {
    JOB.expectedAreaM2 = null;

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all).toHaveLength(0);
    expect(result.held).toEqual(['its m²']);
    expect(officeBells[0]?.body).toBe(
      'It has no m², and this customer is charged per m². Set the m² on the job and it is invoiced straight away.',
    );
  });

  /* Matt, 16 Nov — charged per kg: held for the kg as a per-m² job is for its m². */
  it('holds a job charged per kg until its kg is set, and says so', async () => {
    JOB.areaPriced = false;
    JOB.weightPriced = true;
    JOB.expectedWeightKg = null;

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all).toHaveLength(0);
    expect(result.held).toEqual(['its kg']);
    expect(officeBells[0]?.body).toBe(
      'It has no kg, and it is charged per kg. Set the kg on the job and it is invoiced straight away.',
    );
    await expect(invoiceService.generateForJob(JOB.id, OFFICE)).rejects.toMatchObject({
      status: 409,
      message: `Job #${String(JOB.jobNumber)} has no kg, and it is charged per kg. Set the kg on the job first.`,
    });

    JOB.expectedWeightKg = 1840;
    const raised = await invoiceService.generateForJob(JOB.id, OFFICE);
    expect(raised.length).toBeGreaterThan(0);
  });

  it('refuses Raise invoice until the m² is set', async () => {
    JOB.expectedAreaM2 = null;

    await expect(invoiceService.generateForJob(JOB.id, OFFICE)).rejects.toMatchObject({
      status: 409,
      message: `Job #${String(JOB.jobNumber)} has no m², and this customer is charged per m². Set the m² on the job first.`,
    });
    expect(invoices.all).toHaveLength(0);
  });

  it('still invoices a fixed-price job with no m² — the m² does not price it', async () => {
    JOB.expectedAreaM2 = null;
    JOB.areaPriced = false;

    await expect(invoiceService.generateForJob(JOB.id, OFFICE)).resolves.toHaveLength(1);
  });

  it('still bills a futile job its fee — it was never going to bill the m²', async () => {
    JOB.expectedAreaM2 = null;
    JOB.status = 'futile';
    charges = [{ ...DRIVER_CHARGE, code: 'futile-pickup', amount: '120.00' }];

    await expect(invoiceService.generateForJob(JOB.id, OFFICE)).resolves.toHaveLength(1);
  });
});

/*
 * Matt, 16 Nov: "I need to be able to manually edit invoice pricing or add
 * charges to an invoice." Only before it is sent — then it is with the
 * customer and in Xero — and always with a reason.
 */
describe('changing an unsent invoice (Matt, 16 Nov)', () => {
  async function draft() {
    ACCOUNT.poPolicy = 'not-required';
    const [raised] = await invoiceService.generateForJob(JOB.id, OFFICE);
    if (!raised) throw new Error('no invoice raised');
    return raised.id;
  }

  it('re-prices a line at the job’s charge, and the invoice follows', async () => {
    const id = await draft();

    const changed = await invoiceService.changeLine(
      id,
      '0',
      { quantity: 1, unitRate: '200.00', reason: 'Agreed discount on the phone' },
      OFFICE,
    );

    expect(changed.lines[0]).toMatchObject({ unitRate: '200.00', amount: '200.00' });
    expect(changed).toMatchObject({ subtotalExGst: '331.75', gst: '33.18', totalIncGst: '364.93' });
    // The job says the same, so a later rebuild cannot undo it.
    expect(charges.find((charge) => charge.id === 'chg1')).toMatchObject({ amount: '200.00' });
    expect(changed.changes[0]).toMatchObject({
      action: 'line-changed',
      before: { amount: '220.00' },
      after: { amount: '200.00' },
      reason: 'Agreed discount on the phone',
      by: 'Priya Raman',
    });
    expect(jobEvents[0]?.detail).toContain('Why: Agreed discount on the phone');
  });

  it('keeps the change when more charges are billed later', async () => {
    const id = await draft();
    await invoiceService.changeLine(
      id,
      '0',
      { quantity: 1, unitRate: '200.00', reason: 'Agreed discount' },
      OFFICE,
    );

    charges.push({ ...EXTRA_BAGS_CHARGE, source: 'office', id: 'chgLate' });
    await invoiceService.generateForJob(JOB.id, OFFICE).catch(() => undefined);

    const after = await invoiceService.get(id, OFFICE);
    expect(after.lines.find((line) => line.description.startsWith('Service fee'))?.amount).toBe(
      '200.00',
    );
  });

  it('adds a charge from the price list at the customer’s price, onto this invoice and the job', async () => {
    const id = await draft();

    const changed = await invoiceService.addCharge(
      id,
      { code: 'recycling-bags', quantity: 2, unitRate: null, reason: 'Two more bags on site' },
      OFFICE,
    );

    expect(changed.lines.at(-1)).toMatchObject({
      description: 'Recycling bags',
      quantity: 2,
      unitRate: '30.00',
      amount: '60.00',
    });
    expect(changed.subtotalExGst).toBe('411.75');
    expect(charges.at(-1)).toMatchObject({ source: 'office', addedOnInvoiceKind: 'base' });
  });

  it('takes a typed price over the list price', async () => {
    const id = await draft();
    const changed = await invoiceService.addCharge(
      id,
      { code: 'recycling-bags', quantity: 1, unitRate: '25.00', reason: 'Matched last month' },
      OFFICE,
    );
    expect(changed.lines.at(-1)).toMatchObject({ unitRate: '25.00', amount: '25.00' });
  });

  it('refuses a charge that needs approval, or one the driver reports', async () => {
    const id = await draft();
    for (const code of ['extra-bags', 'contamination', 'no-such-charge']) {
      await expect(
        invoiceService.addCharge(
          id,
          { code, quantity: 1, unitRate: null, reason: 'Testing' },
          OFFICE,
        ),
      ).rejects.toMatchObject({ status: 422 });
    }
  });

  it('adds one of the office’s own charge types, by the name it has today (27 Nov)', async () => {
    await settings.repository.createAdditionalService(
      {
        code: 'custom-skip-hire',
        label: 'Skip hire',
        kind: 'fixed',
        value: '45.00',
        requiresApproval: false,
      },
      { driverRaisable: false, systemGenerated: false },
    );
    const id = await draft();

    const changed = await invoiceService.addCharge(
      id,
      { code: 'custom-skip-hire', quantity: 2, unitRate: null, reason: 'Skip on site' },
      OFFICE,
    );

    expect(changed.lines.at(-1)).toMatchObject({
      description: 'Skip hire',
      quantity: 2,
      unitRate: '45.00',
      amount: '90.00',
    });
    expect(charges.at(-1)).toMatchObject({ code: 'custom-skip-hire', description: 'Skip hire' });
  });

  it('refuses a charge type that is switched off, and says where to switch it on', async () => {
    await settings.repository.setAdditionalServiceActive('fuel-levy-percent', false);
    const id = await draft();

    await expect(
      invoiceService.addCharge(
        id,
        { code: 'fuel-levy-percent', quantity: 1, unitRate: null, reason: 'Levy' },
        OFFICE,
      ),
    ).rejects.toMatchObject({
      status: 409,
      message:
        'Fuel levy (10%) is switched off, so it can\'t be added. Switch it on in Settings → Pricing → Additional charges.',
    });
  });

  it('takes a hand-added charge off again — but never a rate-card line', async () => {
    const id = await draft();
    const added = await invoiceService.addCharge(
      id,
      { code: 'recycling-bags', quantity: 1, unitRate: null, reason: 'Added in error test' },
      OFFICE,
    );
    const addedLine = String(added.lines.length - 1);
    // The bin is the job card's rule (Matthew, 1 Dec): the service fee and the m² change with the job.
    expect(added.lines.map((line) => line.removable)).toEqual([false, false, true]);

    await expect(
      invoiceService.removeLine(id, '0', { reason: 'Trying the service fee' }, OFFICE),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('Comes with the job’s rate card') as unknown,
    });

    const after = await invoiceService.removeLine(
      id,
      addedLine,
      { reason: 'Added by mistake' },
      OFFICE,
    );
    expect(after.lines).toHaveLength(2);
    expect(after.subtotalExGst).toBe('351.75');
    expect(charges.some((charge) => charge.addedOnInvoiceKind)).toBe(false);
    expect(after.changes[0]).toMatchObject({ action: 'line-removed', reason: 'Added by mistake' });
  });

  it('refuses every change once the invoice is sent', async () => {
    const id = await draft();
    await invoiceService.send([id], OFFICE);

    await expect(
      invoiceService.changeLine(
        id,
        '0',
        { quantity: 1, unitRate: '1.00', reason: 'Too late' },
        OFFICE,
      ),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      invoiceService.addCharge(
        id,
        { code: 'recycling-bags', quantity: 1, unitRate: null, reason: 'Too late' },
        OFFICE,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(charges.find((charge) => charge.id === 'chg1')?.amount).toBe('220.00');
  });

  it('refuses a change that changes nothing, and is for the office only', async () => {
    const id = await draft();
    await expect(
      invoiceService.changeLine(
        id,
        '0',
        { quantity: 1, unitRate: '220.00', reason: 'No change' },
        OFFICE,
      ),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      invoiceService.changeLine(
        id,
        '0',
        { quantity: 1, unitRate: '1.00', reason: 'Customer' },
        CUSTOMER,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('keeps a hand-added charge on a futile job’s invoice, beside the fee', async () => {
    JOB.status = 'futile';
    charges = [
      {
        ...DRIVER_CHARGE,
        id: 'fee',
        code: 'futile-pickup',
        amount: '120.00',
        unitRate: '120.00',
        source: 'driver',
      },
    ];
    ACCOUNT.poPolicy = 'not-required';
    const [raised] = await invoiceService.generateForJob(JOB.id, OFFICE);
    if (!raised) throw new Error('no invoice raised');

    const changed = await invoiceService.addCharge(
      raised.id,
      { code: 'recycling-bags', quantity: 1, unitRate: null, reason: 'Bags left on site' },
      OFFICE,
    );
    expect(changed.lines.map((line) => line.amount)).toEqual(['120.00', '30.00']);
  });

  it('never rebuilds an invoice with typed-in lines — it would drop them', async () => {
    const id = await draft();
    const stored = invoices.all.find((row) => row.id === id);
    const typed = stored?.lines[1];
    if (!typed) throw new Error('expected a second line');
    typed.sourceChargeId = null;

    await expect(
      invoiceService.addCharge(
        id,
        { code: 'recycling-bags', quantity: 1, unitRate: null, reason: 'Extra bag' },
        OFFICE,
      ),
    ).rejects.toThrow(/typed in/);
    await expect(
      invoiceService.changeLine(
        id,
        '0',
        { quantity: 1, unitRate: '200.00', reason: 'Discount' },
        OFFICE,
      ),
    ).rejects.toThrow(/typed in/);
    // The typed-in line's own price can still change, on the invoice alone.
    const changed = await invoiceService.changeLine(
      id,
      '1',
      { quantity: typed.quantity, unitRate: '1.0000', reason: 'Agreed rate' },
      OFFICE,
    );
    expect(changed.lines).toHaveLength(2);
    expect(charges).toHaveLength(2);
  });

  it('shows a customer no changes and nothing to change', async () => {
    const id = await draft();
    await invoiceService.changeLine(
      id,
      '0',
      { quantity: 1, unitRate: '200.00', reason: 'Discount' },
      OFFICE,
    );
    const seen = await invoiceService.get(id, CUSTOMER);
    expect(seen).toMatchObject({ editable: false, changes: [] });
  });
});

/*
 * 27 Nov — Matthew: "approve every invoice for now would be the go." The
 * invoice is raised on completion and WAITS — not emailed, not in Xero —
 * until the office presses Approve & send. Automatic sending stays behind the
 * Super Admin's switch, off by default.
 */
describe('holding invoices for approval (27 Nov)', () => {
  const ALLOCATOR = { ...OFFICE, roles: ['allocator'] as Role[] };

  async function chooseAutomatic(): Promise<void> {
    await settings.repository.saveInvoiceSending({
      mode: 'automatic',
      userId: 'usr0000000000000000000a0',
      name: 'Matt Ryan',
    });
  }

  /** The base invoice, already with the customer — so a later charge needs its own invoice. */
  function seedSentBase() {
    return invoices.seed({
      status: 'sent',
      kind: 'base',
      jobId: JOB.id,
      jobNumber: JOB.jobNumber,
      lines: BASE_CHARGES.map((charge) => ({
        description: charge.description,
        quantity: charge.quantity,
        unitRate: charge.unitRate,
        amount: charge.amount,
        raisedBy: null,
        sourceChargeId: charge.id,
      })),
    });
  }

  beforeEach(() => {
    xeroPushes.length = 0;
  });

  it('holds by default: raised, but not emailed and not sent to Xero', async () => {
    await expect(settings.repository.invoiceSendingMode()).resolves.toBe('hold');

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    const raised = invoices.all[0];
    expect(invoices.all).toHaveLength(1);
    expect(raised).toMatchObject({ kind: 'base', status: 'draft' });
    expect(result).toMatchObject({ sent: [], waiting: [raised?.invoiceNumber], held: [] });
    expect(result.invoiced).toEqual([raised?.invoiceNumber]);
    expect(sentMessages).toHaveLength(0);
    expect(xeroPushes).toEqual([]);
  });

  it('rings one bell for the job, naming the invoice and what to do', async () => {
    await invoiceService.invoiceCompletedJob(JOB.id);

    const raised = invoices.all[0];
    expect(officeBells).toHaveLength(1);
    expect(officeBells[0]).toMatchObject({
      title: `Job #${String(JOB.jobNumber)} — invoice waiting for approval`,
      href: `/admin/invoices/${String(raised?.id)}`,
      subjectKey: `invoice-approval:${JOB.id}:${String(raised?.id)}`,
      valueExGst: raised?.subtotalExGst,
    });
    expect(officeBells[0]?.body).toContain(`PGA-${String(raised?.invoiceNumber)}`);
    expect(officeBells[0]?.body).toContain('has not been emailed or sent to Xero');
    expect(officeBells[0]?.body).toContain('Approve & send');
  });

  it('rings ONE bell for a job whose completion raises two invoices', async () => {
    ACCOUNT.poPolicy = 'not-required';
    charges = [
      ...BASE_CHARGES,
      { ...DRIVER_CHARGE, source: 'office' as const, addedOnInvoiceKind: 'additional-charges' },
    ];

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all.map((invoice) => invoice.status)).toEqual(['draft', 'draft']);
    expect(result.waiting).toHaveLength(2);
    expect(officeBells).toHaveLength(1);
    expect(officeBells[0]?.title).toBe(
      `Job #${String(JOB.jobNumber)} — 2 invoices waiting for approval`,
    );
    expect(officeBells[0]?.href).toBe('/admin/invoices?view=approval');
    expect(sentMessages).toHaveLength(0);
  });

  it('raises neither a second invoice nor a second bell when the completion is replayed', async () => {
    await invoiceService.invoiceCompletedJob(JOB.id);
    await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all).toHaveLength(1);
    expect(officeBells).toHaveLength(1);
    expect(sentMessages).toHaveLength(0);
  });

  it('after a change, Approve & send emails it, sends it to Xero and clears the bell', async () => {
    ACCOUNT.poPolicy = 'not-required';
    await invoiceService.invoiceCompletedJob(JOB.id);
    const id = invoices.all[0]?.id ?? '';

    const changed = await invoiceService.changeLine(
      id,
      '0',
      { quantity: 1, unitRate: '200.00', reason: 'Agreed on the phone' },
      OFFICE,
    );
    expect(changed).toMatchObject({ status: 'draft', subtotalExGst: '331.75' });

    await expect(invoiceService.send([id], OFFICE)).resolves.toBe(1);

    expect(invoices.all[0]).toMatchObject({ status: 'sent', subtotalExGst: '331.75' });
    expect(sentMessages.map((message) => message.to)).toEqual(['accounts@clarendon.com.au']);
    expect(xeroPushes).toEqual([id]);
    expect(clearedBellPrefixes).toEqual([`invoice-approval:${JOB.id}:`]);
  });

  it('keeps the bell while another invoice of the job is still waiting', async () => {
    ACCOUNT.poPolicy = 'not-required';
    charges = [
      ...BASE_CHARGES,
      { ...DRIVER_CHARGE, source: 'office' as const, addedOnInvoiceKind: 'additional-charges' },
    ];
    await invoiceService.invoiceCompletedJob(JOB.id);
    const [base, extras] = invoices.all;

    await invoiceService.send([base?.id ?? ''], OFFICE);
    expect(clearedBellPrefixes).toEqual([]);

    await invoiceService.send([extras?.id ?? ''], OFFICE);
    expect(clearedBellPrefixes).toEqual([`invoice-approval:${JOB.id}:`]);
  });

  it('sends a batch of waiting invoices and skips one still waiting on a PO', async () => {
    const a = invoices.seed({ status: 'draft' });
    const b = invoices.seed({ status: 'draft' });
    const waitingOnPo = invoices.seed({ status: 'awaiting-po' });

    await expect(invoiceService.send([a.id, b.id, waitingOnPo.id], OFFICE)).resolves.toBe(2);

    expect(invoices.all.map((invoice) => invoice.status)).toEqual(['sent', 'sent', 'awaiting-po']);
    expect(sentMessages).toHaveLength(2);
  });

  it('leaves a PO customer’s invoice waiting on the PO, with no approval bell', async () => {
    JOB.poNumber = null;

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all[0]?.status).toBe('awaiting-po');
    expect(result).toMatchObject({ waiting: [], sent: [] });
    expect(officeBells).toHaveLength(0);
    expect(sentMessages).toHaveLength(0);
  });

  it('still holds back a job missing a photo — nothing is raised', async () => {
    evidence = {
      uploadedSlots: ['front-of-site', 'pile-after', 'site-closed'],
      weightsRecorded: true,
    };

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all).toHaveLength(0);
    expect(result.held).toEqual(['the pile before photo']);
    expect(officeBells[0]?.title).toBe(
      `Job #${String(JOB.jobNumber)} was not invoiced automatically`,
    );
  });

  it('holds a job with no m², and once the m² is set its invoice waits for approval', async () => {
    JOB.expectedAreaM2 = null;
    const held = await invoiceService.invoiceCompletedJob(JOB.id);
    expect(held.held).toEqual(['its m²']);
    expect(invoices.all).toHaveLength(0);

    JOB.expectedAreaM2 = 120;
    const raised = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(raised).toMatchObject({
      held: [],
      sent: [],
      waiting: [invoices.all[0]?.invoiceNumber],
    });
    expect(invoices.all[0]?.status).toBe('draft');
    expect(sentMessages).toHaveLength(0);
  });

  it('holds a job charged per kg with no kg, exactly as before', async () => {
    JOB.areaPriced = false;
    JOB.weightPriced = true;
    JOB.expectedWeightKg = null;

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(result.held).toEqual(['its kg']);
    expect(invoices.all).toHaveLength(0);
  });

  it('raises it with no ABN, says so on the bell, and Approve & send refuses until it is added', async () => {
    const plastago = brands.rows.get(BRAND.plastago);
    if (plastago) plastago.abn = '';

    await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all[0]?.status).toBe('draft');
    expect(officeBells).toHaveLength(1);
    expect(officeBells[0]?.body).toContain('Settings → Brands');
    await expect(invoiceService.send([invoices.all[0]?.id ?? ''], OFFICE)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('ABN') as unknown,
    });
    expect(sentMessages).toHaveLength(0);
  });

  it('holds an additional-charges invoice raised on approval, with a bell', async () => {
    ACCOUNT.poPolicy = 'not-required';
    seedSentBase();
    charges = [...BASE_CHARGES, DRIVER_CHARGE];

    const result = await invoiceService.billApprovedCharges([JOB.id]);

    const extras = invoices.byKind('additional-charges');
    expect(result.invoices).toEqual([
      expect.objectContaining({ kind: 'additional-charges', status: 'draft', change: 'created' }),
    ]);
    expect(extras?.lines.map((line) => line.sourceChargeId)).toEqual(['chg3']);
    expect(officeBells).toHaveLength(1);
    expect(officeBells[0]).toMatchObject({
      title: `Job #${String(JOB.jobNumber)} — invoice waiting for approval`,
      href: `/admin/invoices/${String(extras?.id)}`,
    });
    expect(sentMessages).toHaveLength(0);
    expect(xeroPushes).toEqual([]);
  });

  it('leaves an additional-charges invoice raised on approval waiting under Send automatically too, as before', async () => {
    await chooseAutomatic();
    ACCOUNT.poPolicy = 'not-required';
    seedSentBase();
    charges = [...BASE_CHARGES, DRIVER_CHARGE];

    await invoiceService.billApprovedCharges([JOB.id]);

    expect(invoices.byKind('additional-charges')?.status).toBe('draft');
    expect(officeBells).toHaveLength(0);
    expect(sentMessages).toHaveLength(0);
  });

  it('does not ring for an approval whose extras wait on their own PO', async () => {
    seedSentBase();
    charges = [...BASE_CHARGES, DRIVER_CHARGE];

    await invoiceService.billApprovedCharges([JOB.id]);

    expect(invoices.byKind('additional-charges')?.status).toBe('awaiting-po');
    expect(officeBells).toHaveLength(0);
  });

  it('sends nothing already waiting when the switch moves to Send automatically', async () => {
    await invoiceService.invoiceCompletedJob(JOB.id);
    await chooseAutomatic();

    // A replayed completion under the new setting.
    await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all).toHaveLength(1);
    expect(invoices.all[0]?.status).toBe('draft');
    expect(sentMessages).toHaveLength(0);
  });

  it('sends on completion again once Send automatically is chosen', async () => {
    await chooseAutomatic();

    const result = await invoiceService.invoiceCompletedJob(JOB.id);

    expect(invoices.all[0]?.status).toBe('sent');
    expect(result).toMatchObject({ waiting: [], sent: [invoices.all[0]?.invoiceNumber] });
    expect(officeBells).toHaveLength(0);
  });

  it('counts what waits for approval and what waits on a PO', async () => {
    invoices.seed({ status: 'draft' });
    invoices.seed({ status: 'draft' });
    invoices.seed({ status: 'awaiting-po' });
    invoices.seed({ status: 'sent' });

    await expect(invoiceService.counts(OFFICE)).resolves.toEqual({
      waitingForApproval: 2,
      awaitingPo: 1,
    });
  });

  it('lets only the office send or count — not the allocator, not a customer', async () => {
    const draft = invoices.seed({ status: 'draft' });

    await expect(invoiceService.send([draft.id], ALLOCATOR)).rejects.toMatchObject({ status: 403 });
    await expect(invoiceService.send([draft.id], CUSTOMER)).rejects.toMatchObject({ status: 403 });
    await expect(invoiceService.counts(ALLOCATOR)).rejects.toMatchObject({ status: 403 });
    await expect(invoiceService.counts(CUSTOMER)).rejects.toMatchObject({ status: 403 });
    expect(invoices.all[0]?.status).toBe('draft');
  });

  it('still refuses Resend on an invoice waiting for approval, and points at Approve & send', async () => {
    const draft = invoices.seed({ status: 'draft' });

    await expect(invoiceService.resend(draft.id, OFFICE)).rejects.toMatchObject({
      status: 409,
      message: 'That invoice has not been sent yet — use Approve & send',
    });
  });
});

/*
 * The jobs grid's invoice badge (30 Nov). It said "Invoiced" while the only
 * invoice was still waiting for the office — the customer had nothing.
 */
describe('the job’s invoice badge — Waiting for approval (30 Nov)', () => {
  it('reads Waiting for approval while the base is sent but the extras invoice is not', async () => {
    invoices.seed({ status: 'sent', jobId: JOB.id, kind: 'base' });
    const extras = invoices.seed({
      status: 'awaiting-po',
      jobId: JOB.id,
      kind: 'additional-charges',
    });

    await invoiceService.recordPo(extras.id, 'PO-99002', OFFICE);

    expect(invoiceStatusWrites.at(-1)).toMatchObject({
      jobId: JOB.id,
      status: 'waiting-approval',
    });
  });

  it('keeps Awaiting PO ahead of Waiting for approval — the PO is the first thing missing', async () => {
    const base = invoices.seed({ status: 'awaiting-po', jobId: JOB.id, kind: 'base' });
    invoices.seed({ status: 'awaiting-po', jobId: JOB.id, kind: 'additional-charges' });

    await invoiceService.recordPo(base.id, 'PO-99003', OFFICE);

    expect(invoiceStatusWrites.at(-1)).toMatchObject({ jobId: JOB.id, status: 'awaiting-po' });
  });

  it('moves to Waiting for approval when Release (PO received) is pressed on the list', async () => {
    const held = invoices.seed({
      status: 'awaiting-po',
      jobId: JOB.id,
      kind: 'base',
      poNumber: 'PO-99004',
    });

    await invoiceService.approve([held.id], OFFICE);

    expect(invoiceStatusWrites.at(-1)).toMatchObject({
      jobId: JOB.id,
      status: 'waiting-approval',
    });
  });

  it('reads Invoiced once the waiting invoice is approved and sent', async () => {
    const draft = invoices.seed({ status: 'draft', jobId: JOB.id, kind: 'base' });

    await invoiceService.send([draft.id], OFFICE);

    expect(invoiceStatusWrites.at(-1)).toMatchObject({ jobId: JOB.id, status: 'invoiced' });
  });
});
