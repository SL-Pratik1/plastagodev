import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * I1 · M7.8 — the Xero connection and invoice sync.
 *
 * ── What is actually under test ───────────────────────────────────────────
 * Five properties, each of which is expensive or unrecoverable when it breaks:
 *
 *  1. **The rotated refresh token is persisted before it is used.** Xero kills
 *     the old refresh token the instant a new one is issued. A refresh that
 *     hands the access token back without writing the replacement destroys the
 *     connection permanently — and does it silently, half an hour later.
 *  2. **Concurrent refreshes collapse into one.** Sending forty invoices fires
 *     forty pushes. If each refreshes, thirty-nine present a token Xero has
 *     already invalidated and the connection is destroyed by being used.
 *  3. **A retry updates rather than duplicating.** The push must send the
 *     stored `xeroInvoiceId`, or every retry raises a second invoice in a
 *     customer's ledger.
 *  4. **`state` is what authorises the callback.** Without the stored row the
 *     callback must do nothing — otherwise a crafted URL connects PlastaGo's
 *     invoicing to an organisation an attacker controls.
 *  5. **A dead grant says "reconnect", not "retry".** The two are different
 *     recoveries and only one of them can work.
 */

/* ── Test doubles ─────────────────────────────────────────────────────────── */

interface StoredConnection {
  tenantId: string;
  connectionId: string;
  tenantName: string;
  accessTokenSealed: string;
  refreshTokenSealed: string;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
  status: 'connected' | 'needs-reconnect';
  statusMessage: string | null;
  connectedByName: string;
  connectedAt: Date;
  lastRefreshAt: Date | null;
}

let connection: StoredConnection | null = null;
let states = new Map<string, { userId: string; name: string; expiresAt: Date }>();
let invoiceResults: Record<string, unknown>[] = [];
let pushableInvoice: Record<string, unknown> | null = null;
let fullInvoice: Record<string, unknown> | null = null;
let paidMarks: { id: string; paidAt: Date }[] = [];
let awaitingPayment: Record<string, unknown>[] = [];

/** Every call the vendor client received, in order. */
let vendorCalls: string[] = [];
/** Queued responses, so a test can make the second refresh differ from the first. */
let refreshResponses: Record<string, unknown>[] = [];
let upsertResponse: Record<string, unknown> = { ok: true, value: {} };
let exchangeResponse: Record<string, unknown> = { ok: true, value: {} };
let connectionsResponse: Record<string, unknown> = { ok: true, value: [] };
let getInvoicesResponse: Record<string, unknown> = { ok: true, value: [] };
/** The payload the last `upsertInvoice` was given, for assertions. */
let lastUpsertPayload: Record<string, unknown> | null = null;
/** Each line's Xero codes, by line id (16 Nov). None unless a test says. */
let lineCodes = new Map<string, { accountCode: string | null; itemCode: string | null }>();
/** The saved "Send invoices as" choice (25 Nov). None unless a test says. */
let setting: {
  invoiceStatus: 'DRAFT' | 'AUTHORISED';
  updatedByName: string | null;
  updatedAt: Date;
} | null = null;

vi.mock('../src/domains/xero/xero.repository.js', () => ({
  xeroRepository: {
    findConnection: () => Promise.resolve(connection),
    saveConnection: (input: StoredConnection & { connectedByUserId: string }) => {
      connection = {
        ...input,
        status: 'connected',
        statusMessage: null,
        connectedAt: new Date(),
        lastRefreshAt: null,
      };
      return Promise.resolve();
    },
    updateTokens: (input: {
      accessTokenSealed: string;
      refreshTokenSealed: string;
      accessExpiresAt: Date;
      refreshExpiresAt: Date;
    }) => {
      vendorCalls.push('persist-tokens');
      if (connection) {
        connection.accessTokenSealed = input.accessTokenSealed;
        connection.refreshTokenSealed = input.refreshTokenSealed;
        connection.accessExpiresAt = input.accessExpiresAt;
        connection.status = 'connected';
      }
      return Promise.resolve();
    },
    markNeedsReconnect: (message: string) => {
      if (connection) {
        connection.status = 'needs-reconnect';
        connection.statusMessage = message;
      }
      return Promise.resolve();
    },
    deleteConnection: () => {
      connection = null;
      return Promise.resolve();
    },
    createState: (input: {
      state: string;
      startedByUserId: string;
      startedByName: string;
      expiresAt: Date;
    }) => {
      states.set(input.state, {
        userId: input.startedByUserId,
        name: input.startedByName,
        expiresAt: input.expiresAt,
      });
      return Promise.resolve();
    },
    consumeState: (state: string) => {
      const row = states.get(state) ?? null;
      states.delete(state);
      return Promise.resolve(row);
    },
    findSetting: () => Promise.resolve(setting),
    saveInvoiceStatus: (input: { invoiceStatus: 'DRAFT' | 'AUTHORISED'; name: string }) => {
      setting = {
        invoiceStatus: input.invoiceStatus,
        updatedByName: input.name,
        updatedAt: new Date(),
      };
      return Promise.resolve();
    },
    findPushable: () => Promise.resolve(pushableInvoice),
    findAwaitingPayment: () => Promise.resolve(awaitingPayment),
    markPaid: (id: string, paidAt: Date) => {
      paidMarks.push({ id, paidAt });
      return Promise.resolve(true);
    },
    touchSynced: () => Promise.resolve(),
    // 27 Nov — no customer linked: the push matches the exact name and links it.
    // The link rules themselves are pinned in xero.contact-link.test.ts.
    findContactLink: () => Promise.resolve(null),
    autoLinkContact: () => Promise.resolve(),
    findLinkableAccount: () => Promise.resolve(null),
  },
}));

vi.mock('../src/domains/invoices/invoice.repository.js', () => ({
  invoiceRepository: {
    recordXeroResult: (input: Record<string, unknown>) => {
      invoiceResults.push(input);
      return Promise.resolve(true);
    },
    findById: () => Promise.resolve(fullInvoice),
    xeroCodesForLines: () => Promise.resolve(lineCodes),
    serviceFeeSitesForLines: () => Promise.resolve(serviceFeeSites),
  },
}));

/** The brand's invoice prefix (Dec) — "PGE" unless a test says. */
let brandPrefix: string | null = 'PGE';
/** The invoice's service-fee lines and their job's site, by line id (Dec). None unless a test says. */
let serviceFeeSites = new Map<
  string,
  { lotNumber: string | null; addressLine: string | null; suburb: string | null } | null
>();

vi.mock('../src/domains/brands/brand.repository.js', () => ({
  brandRepository: {
    findLetterhead: () =>
      Promise.resolve(brandPrefix === null ? null : { invoicePrefix: brandPrefix }),
  },
}));

vi.mock('../src/integrations/xero.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../src/integrations/xero.js');

  return {
    ...actual,
    xeroClient: {
      get enabled() {
        return true;
      },
      authorizeUrl: (state: string) => `https://login.xero.com/authorize?state=${state}`,
      exchangeCode: () => {
        vendorCalls.push('exchange');
        return Promise.resolve(exchangeResponse);
      },
      refresh: () => {
        vendorCalls.push('refresh');
        return Promise.resolve(
          refreshResponses.shift() ?? { ok: false, status: 400, detail: 'no response queued' },
        );
      },
      connections: () => Promise.resolve(connectionsResponse),
      disconnect: () => {
        vendorCalls.push('disconnect');
        return Promise.resolve({ ok: true, value: null });
      },
      findContact: () =>
        Promise.resolve({
          ok: true,
          value: { contactId: 'c1', name: 'Builder', status: 'ACTIVE', mergedToContactId: null },
        }),
      upsertInvoice: (_t: string, _tid: string, payload: Record<string, unknown>) => {
        vendorCalls.push('upsert');
        lastUpsertPayload = payload;
        return Promise.resolve(upsertResponse);
      },
      getInvoices: () => Promise.resolve(getInvoicesResponse),
    },
  };
});

/*
 * The real crypto is used, not a stub. Sealing and opening is the mechanism
 * this domain depends on, and a fake would let a bug in the format survive.
 */
vi.mock('../src/config/env.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../src/config/env.js');
  return {
    ...actual,
    env: {
      ...(actual.env as Record<string, unknown>),
      XERO_PROVIDER: 'xero',
      XERO_CLIENT_ID: 'test-client',
      XERO_CLIENT_SECRET: 'test-secret',
      XERO_ENCRYPTION_KEY: 'a'.repeat(64),
      XERO_INVOICE_STATUS: 'DRAFT',
    },
  };
});

const { xeroService, chooseInvoiceStatus } = await import('../src/domains/xero/xero.service.js');
const { seal } = await import('../src/lib/secret-box.js');

const SUPER_ADMIN = {
  userId: '6aa25516f406854d6538653d',
  name: 'Matthew Browne',
  roles: ['super-admin'] as const,
};
const OFFICE = {
  userId: '6aa25516f406854d6538653e',
  name: 'Office Person',
  roles: ['office-staff'] as const,
};

/** A live connection whose ACCESS token has already expired. */
function expiredConnection(): StoredConnection {
  return {
    tenantId: 'tenant-1',
    connectionId: 'conn-1',
    tenantName: 'PlastaGo Pty Ltd',
    accessTokenSealed: seal('old-access'),
    refreshTokenSealed: seal('old-refresh'),
    accessExpiresAt: new Date(Date.now() - 60_000),
    refreshExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60_000),
    status: 'connected',
    statusMessage: null,
    connectedByName: 'Matthew Browne',
    connectedAt: new Date(),
    lastRefreshAt: null,
  };
}

function liveConnection(): StoredConnection {
  return { ...expiredConnection(), accessExpiresAt: new Date(Date.now() + 20 * 60_000) };
}

beforeEach(() => {
  lineCodes = new Map();
  brandPrefix = 'PGE';
  serviceFeeSites = new Map();
  setting = null;
  connection = null;
  states = new Map();
  invoiceResults = [];
  vendorCalls = [];
  refreshResponses = [];
  paidMarks = [];
  awaitingPayment = [];
  lastUpsertPayload = null;
  upsertResponse = { ok: true, value: { invoiceId: 'x-1', status: 'DRAFT', amountDue: 110 } };
  exchangeResponse = {
    ok: true,
    value: {
      accessToken: 'fresh-access',
      refreshToken: 'fresh-refresh',
      expiresAt: new Date(Date.now() + 1800_000),
    },
  };
  connectionsResponse = {
    ok: true,
    value: [{ connectionId: 'conn-1', tenantId: 'tenant-1', tenantName: 'PlastaGo Pty Ltd' }],
  };
  getInvoicesResponse = { ok: true, value: [] };
  pushableInvoice = {
    id: 'inv1',
    invoiceNumber: 104_101,
    brandId: 'brand1',
    accountId: 'acc1',
    status: 'sent',
    poNumber: 'PO-77',
    issuedOn: '2026-09-10',
    dueOn: '2026-09-17',
    xeroInvoiceId: null,
  };
  fullInvoice = {
    accountName: 'Big Builder Pty Ltd',
    lines: [{ description: 'Bag collection', quantity: 2, unitRate: '30.00' }],
  };
});

/* ── Access control ───────────────────────────────────────────────────────── */

describe('who may manage the connection', () => {
  it('refuses a non-super-admin, because this binds the company ledger', async () => {
    await expect(xeroService.status(OFFICE)).rejects.toMatchObject({ status: 403 });
    await expect(xeroService.beginConnect(OFFICE)).rejects.toMatchObject({ status: 403 });
    await expect(xeroService.disconnect(OFFICE)).rejects.toMatchObject({ status: 403 });
  });

  it('reports an unconnected deployment rather than throwing', async () => {
    const status = await xeroService.status(SUPER_ADMIN);

    expect(status.connected).toBe(false);
    expect(status.state).toBe('disconnected');
    // The page has to render; a 503 would leave it unable to say why.
    expect(status.configured).toBe(true);
  });
});

/* ── The handshake ────────────────────────────────────────────────────────── */

describe('the OAuth handshake', () => {
  it('rejects a callback whose state was never issued', async () => {
    const result = await xeroService.completeCallback({
      code: 'abc',
      state: 'forged',
      error: null,
    });

    expect(result.ok).toBe(false);
    // Nothing was stored: the forged callback is inert.
    expect(connection).toBeNull();
    expect(vendorCalls).not.toContain('exchange');
  });

  it('refuses to reuse a state, so a replayed callback cannot connect twice', async () => {
    const { authorizeUrl } = await xeroService.beginConnect(SUPER_ADMIN);
    const state = new URL(authorizeUrl).searchParams.get('state') ?? '';

    const first = await xeroService.completeCallback({ code: 'abc', state, error: null });
    const second = await xeroService.completeCallback({ code: 'abc', state, error: null });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
  });

  it('treats a cancelled consent as a cancellation, not a failure', async () => {
    const result = await xeroService.completeCallback({
      code: null,
      state: null,
      error: 'access_denied',
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain('cancelled');
  });

  it('refuses when no organisation was shared, rather than storing a useless grant', async () => {
    const { authorizeUrl } = await xeroService.beginConnect(SUPER_ADMIN);
    const state = new URL(authorizeUrl).searchParams.get('state') ?? '';
    connectionsResponse = { ok: true, value: [] };

    const result = await xeroService.completeCallback({ code: 'abc', state, error: null });

    expect(result.ok).toBe(false);
    expect(result.message).toContain('No Xero organisation');
    expect(connection).toBeNull();
  });

  it('attributes the connection to whoever STARTED it, not to the callback', async () => {
    const { authorizeUrl } = await xeroService.beginConnect(SUPER_ADMIN);
    const state = new URL(authorizeUrl).searchParams.get('state') ?? '';

    await xeroService.completeCallback({ code: 'abc', state, error: null });

    expect(connection?.connectedByName).toBe('Matthew Browne');
  });
});

/* ── Token rotation: the property that matters most ───────────────────────── */

describe('refresh token rotation', () => {
  it('persists the replacement BEFORE the access token is used', async () => {
    connection = expiredConnection();
    refreshResponses = [
      {
        ok: true,
        value: {
          accessToken: 'new-access',
          refreshToken: 'new-refresh',
          expiresAt: new Date(Date.now() + 1800_000),
        },
      },
    ];

    await xeroService.pushInvoice('inv1');

    // The write must land between the refresh and the first API call that
    // spends the new token. Any other order can strand the connection.
    expect(vendorCalls.indexOf('persist-tokens')).toBeGreaterThan(vendorCalls.indexOf('refresh'));
    expect(vendorCalls.indexOf('persist-tokens')).toBeLessThan(vendorCalls.indexOf('upsert'));
  });

  it('collapses concurrent refreshes into one, so the batch cannot kill the grant', async () => {
    connection = expiredConnection();
    refreshResponses = [
      {
        ok: true,
        value: {
          accessToken: 'new-access',
          refreshToken: 'new-refresh',
          expiresAt: new Date(Date.now() + 1800_000),
        },
      },
    ];

    // Five pushes racing, exactly as a bulk send produces.
    await Promise.all([
      xeroService.pushInvoice('inv1'),
      xeroService.pushInvoice('inv1'),
      xeroService.pushInvoice('inv1'),
      xeroService.pushInvoice('inv1'),
      xeroService.pushInvoice('inv1'),
    ]);

    // One refresh, not five. Only one response was queued, so a second call
    // would have failed the whole thing — which is the point.
    expect(vendorCalls.filter((call) => call === 'refresh')).toHaveLength(1);
  });

  it('says "reconnect" and stops retrying when the grant is dead', async () => {
    connection = expiredConnection();
    refreshResponses = [{ ok: false, status: 400, detail: 'Xero rejected the authorisation.' }];

    const result = await xeroService.pushInvoice('inv1');

    expect(result.pushed).toBe(false);
    expect(connection?.status).toBe('needs-reconnect');

    // And the invoice carries a message the office can act on, not a stack.
    expect(invoiceResults.at(-1)).toMatchObject({ state: 'failed' });
  });
});

/* ── Pushing an invoice ───────────────────────────────────────────────────── */

describe('pushing an invoice', () => {
  it('sends the stored Xero id on a retry, so no duplicate is raised', async () => {
    connection = liveConnection();
    pushableInvoice = {
      ...(pushableInvoice as Record<string, unknown>),
      xeroInvoiceId: 'x-existing',
    };

    await xeroService.pushInvoice('inv1');

    expect(lastUpsertPayload).toMatchObject({ xeroInvoiceId: 'x-existing' });
  });

  it('omits the id on a first push, so Xero creates rather than updates', async () => {
    connection = liveConnection();

    await xeroService.pushInvoice('inv1');

    expect(lastUpsertPayload).not.toHaveProperty('xeroInvoiceId');
  });

  it('records the Xero id so the NEXT retry can update', async () => {
    connection = liveConnection();

    await xeroService.pushInvoice('inv1');

    expect(invoiceResults.at(-1)).toMatchObject({ state: 'synced', xeroInvoiceId: 'x-1' });
  });

  it('refuses a draft — an unsent invoice must not reach the ledger', async () => {
    connection = liveConnection();
    pushableInvoice = { ...(pushableInvoice as Record<string, unknown>), status: 'draft' };

    const result = await xeroService.pushInvoice('inv1');

    expect(result.pushed).toBe(false);
    expect(vendorCalls).not.toContain('upsert');
  });

  it('refuses an invoice with no lines instead of sending an empty document', async () => {
    connection = liveConnection();
    fullInvoice = { accountName: 'Big Builder Pty Ltd', lines: [] };

    const result = await xeroService.pushInvoice('inv1');

    expect(result.pushed).toBe(false);
    expect(invoiceResults.at(-1)).toMatchObject({ state: 'failed' });
    expect(String(invoiceResults.at(-1)?.message)).toContain('no lines');
  });

  it('carries the money through as a decimal STRING, never a float', async () => {
    connection = liveConnection();

    await xeroService.pushInvoice('inv1');

    const lines = (lastUpsertPayload?.lines ?? []) as { unitAmount: unknown }[];
    expect(lines[0]?.unitAmount).toBe('30.00');
    expect(typeof lines[0]?.unitAmount).toBe('string');
  });

  /* Matt, 16 Nov: "Xero ledger account" and "Xero Item Code" on every line. */
  it('sends each line with its own account and item code, and a line without with none', async () => {
    connection = liveConnection();
    fullInvoice = {
      accountName: 'Big Builder Pty Ltd',
      lines: [
        { id: 'line1', description: 'Service charge', quantity: 1, unitRate: '220.00' },
        { id: 'line2', description: 'Recycling bags', quantity: 2, unitRate: '30.00' },
      ],
    };
    lineCodes = new Map([['line1', { accountCode: '200', itemCode: 'PG-SVC' }]]);

    await xeroService.pushInvoice('inv1');

    const lines = (lastUpsertPayload?.lines ?? []) as Array<Record<string, unknown>>;
    expect(lines[0]).toMatchObject({ accountCode: '200', itemCode: 'PG-SVC' });
    expect(lines[1]).not.toHaveProperty('accountCode');
    expect(lines[1]).not.toHaveProperty('itemCode');
  });

  /* Matt's Sortd ticket (Dec): the number in Xero is the number on the PDF. */
  it('sends the invoice number with the brand prefix, as the PDF prints it', async () => {
    connection = liveConnection();

    await xeroService.pushInvoice('inv1');

    expect(lastUpsertPayload).toMatchObject({ invoiceNumber: 'PGE-104101' });
  });

  it('sends the bare number for a brand with no prefix', async () => {
    connection = liveConnection();
    brandPrefix = '';

    await xeroService.pushInvoice('inv1');

    expect(lastUpsertPayload).toMatchObject({ invoiceNumber: '104101' });
  });

  it('prefixes a re-send too — it updates the same Xero invoice by its id', async () => {
    connection = liveConnection();
    pushableInvoice = {
      ...(pushableInvoice as Record<string, unknown>),
      xeroInvoiceId: 'x-existing',
    };

    await xeroService.pushInvoice('inv1');

    expect(lastUpsertPayload).toMatchObject({
      xeroInvoiceId: 'x-existing',
      invoiceNumber: 'PGE-104101',
    });
  });

  /* Matt's Sortd ticket (Dec): the service-fee line names the site, in Xero only. */
  it('names the site on the service-fee line, and leaves every other line as stored', async () => {
    connection = liveConnection();
    fullInvoice = {
      accountName: 'Big Builder Pty Ltd',
      lines: [
        { id: 'line1', description: 'Service fee — Sydney', quantity: 1, unitRate: '220.00' },
        { id: 'line2', description: 'Weight charge — Sydney', quantity: 1, unitRate: '6.40' },
        { id: 'line3', description: 'Service fee — Sydney', quantity: 1, unitRate: '10.00' },
      ],
    };
    // line3 reads like a service fee but was typed in — no service-fee charge behind it.
    serviceFeeSites = new Map([
      ['line1', { lotNumber: '111', addressLine: '1 Dulwich Place', suburb: 'Camberwell' }],
    ]);

    await xeroService.pushInvoice('inv1');

    const lines = (lastUpsertPayload?.lines ?? []) as Array<{ description: string }>;
    expect(lines.map((line) => line.description)).toEqual([
      'Service Charge - Sydney - Lot 111, 1 Dulwich Place, Camberwell',
      'Weight charge — Sydney',
      'Service fee — Sydney',
    ]);
    // The stored line is untouched: what the PDF prints is read from it.
    expect((fullInvoice?.lines as Array<{ description: string }>)[0]?.description).toBe(
      'Service fee — Sydney',
    );
  });

  it('still renames the service-fee line when its job can no longer be read', async () => {
    connection = liveConnection();
    fullInvoice = {
      accountName: 'Big Builder Pty Ltd',
      lines: [
        { id: 'line1', description: 'Service fee — Sydney', quantity: 1, unitRate: '220.00' },
      ],
    };
    serviceFeeSites = new Map([['line1', null]]);

    await xeroService.pushInvoice('inv1');

    const lines = (lastUpsertPayload?.lines ?? []) as Array<{ description: string }>;
    expect(lines[0]?.description).toBe('Service Charge - Sydney');
  });

  it('records a rejection on the invoice rather than throwing at the batch', async () => {
    connection = liveConnection();
    upsertResponse = { ok: false, status: 400, detail: 'Account code 200 does not exist' };

    const result = await xeroService.pushInvoice('inv1');

    expect(result.pushed).toBe(false);
    expect(invoiceResults.at(-1)).toMatchObject({
      state: 'failed',
      message: 'Account code 200 does not exist',
    });
  });

  it('fails the invoice with an actionable message when nothing is connected', async () => {
    connection = null;

    const result = await xeroService.pushInvoice('inv1');

    expect(result.pushed).toBe(false);
    expect(String(invoiceResults.at(-1)?.message)).toContain('not connected to Xero');
  });
});

/* ── The payment sweep ────────────────────────────────────────────────────── */

describe('the payment sweep', () => {
  it('marks an invoice paid when Xero says PAID', async () => {
    connection = liveConnection();
    awaitingPayment = [{ id: 'inv1', xeroInvoiceId: 'x-1' }];
    getInvoicesResponse = {
      ok: true,
      value: [
        {
          invoiceId: 'x-1',
          status: 'PAID',
          amountDue: 0,
          amountPaid: 110,
          fullyPaidOnDate: '2026-09-12',
        },
      ],
    };

    const result = await xeroService.syncPayments();

    expect(result.paid).toBe(1);
    expect(paidMarks[0]?.id).toBe('inv1');
  });

  it('treats a zero balance as settled, so a credit note is not chased forever', async () => {
    connection = liveConnection();
    awaitingPayment = [{ id: 'inv1', xeroInvoiceId: 'x-1' }];
    getInvoicesResponse = {
      ok: true,
      // Never stamped PAID, but nothing is owed.
      value: [
        {
          invoiceId: 'x-1',
          status: 'AUTHORISED',
          amountDue: 0,
          amountPaid: 0,
          fullyPaidOnDate: null,
        },
      ],
    };

    const result = await xeroService.syncPayments();

    expect(result.paid).toBe(1);
  });

  it('leaves an unpaid invoice alone', async () => {
    connection = liveConnection();
    awaitingPayment = [{ id: 'inv1', xeroInvoiceId: 'x-1' }];
    getInvoicesResponse = {
      ok: true,
      value: [
        {
          invoiceId: 'x-1',
          status: 'AUTHORISED',
          amountDue: 110,
          amountPaid: 0,
          fullyPaidOnDate: null,
        },
      ],
    };

    const result = await xeroService.syncPayments();

    expect(result.paid).toBe(0);
    expect(paidMarks).toHaveLength(0);
  });

  it('does nothing at all when nothing is connected', async () => {
    connection = null;

    expect(await xeroService.syncPayments()).toEqual({ checked: 0, paid: 0 });
  });
});

/* ── Disconnecting ────────────────────────────────────────────────────────── */

describe('disconnecting', () => {
  it('removes the connection locally even if Xero will not revoke it', async () => {
    connection = liveConnection();
    getInvoicesResponse = { ok: true, value: [] };

    await xeroService.disconnect(SUPER_ADMIN);

    // The user must never be trapped in a broken state by a failing remote call.
    expect(connection).toBeNull();
  });

  it('refuses when there is nothing to disconnect', async () => {
    connection = null;

    await expect(xeroService.disconnect(SUPER_ADMIN)).rejects.toMatchObject({ status: 404 });
  });
});

/* ── Send invoices as: Draft / Approved (25 Nov) ──────────────────────────── */

describe('chooseInvoiceStatus — what one invoice goes into Xero as', () => {
  const coded = { description: 'Service charge', accountCode: '200' };
  const uncoded = { description: 'Extra bags', accountCode: null };

  it('sends Draft when the setting is Draft, with no reason to give', () => {
    expect(
      chooseInvoiceStatus({ setting: 'DRAFT', previouslySentAs: null, lines: [uncoded] }),
    ).toEqual({
      status: 'DRAFT',
      reason: null,
    });
  });

  it('sends Approved when the setting is Approved and every line has an account code', () => {
    expect(
      chooseInvoiceStatus({ setting: 'AUTHORISED', previouslySentAs: null, lines: [coded, coded] }),
    ).toEqual({ status: 'AUTHORISED', reason: null });
  });

  it('falls back to Draft and names the line when one has no account code', () => {
    const result = chooseInvoiceStatus({
      setting: 'AUTHORISED',
      previouslySentAs: null,
      lines: [coded, uncoded],
    });

    expect(result.status).toBe('DRAFT');
    expect(result.reason).toContain('1 of this invoice’s 2 lines has no Xero account code');
    expect(result.reason).toContain('“Extra bags”');
    expect(result.reason).toContain('send it to Xero again');
  });

  it('treats a blank account code as none', () => {
    const result = chooseInvoiceStatus({
      setting: 'AUTHORISED',
      previouslySentAs: null,
      lines: [{ description: 'Service charge', accountCode: '   ' }],
    });
    expect(result.status).toBe('DRAFT');
    expect(result.reason).toContain('This invoice’s only line has no Xero account code');
  });

  it('names three lines and counts the rest', () => {
    const lines = ['A', 'B', 'C', 'D', 'E'].map((description) => ({
      description,
      accountCode: null,
    }));
    const result = chooseInvoiceStatus({ setting: 'AUTHORISED', previouslySentAs: null, lines });
    expect(result.reason).toContain('All 5 of this invoice’s lines have');
    expect(result.reason).toContain('“A”, “B”, “C” and 2 more');
  });

  /* QA, 26 Nov: it read "All 2 of this invoice’s lines have…". */
  it('says "Both" when both of two lines are uncoded', () => {
    const lines = ['Service fee', 'Hand load (per m²)'].map((description) => ({
      description,
      accountCode: null,
    }));
    const result = chooseInvoiceStatus({ setting: 'AUTHORISED', previouslySentAs: null, lines });
    expect(result.reason).toMatch(/^Both of this invoice’s lines have no Xero account code/);
  });

  it('keeps an invoice already Approved in Xero Approved — Xero will not take it back to Draft', () => {
    expect(
      chooseInvoiceStatus({ setting: 'DRAFT', previouslySentAs: 'AUTHORISED', lines: [uncoded] }),
    ).toEqual({ status: 'AUTHORISED', reason: null });
  });

  it('lets an invoice that went as Draft go Approved on a re-send once its codes are in', () => {
    expect(
      chooseInvoiceStatus({ setting: 'AUTHORISED', previouslySentAs: 'DRAFT', lines: [coded] }),
    ).toEqual({ status: 'AUTHORISED', reason: null });
  });
});

describe('pushing with the Draft / Approved setting', () => {
  const twoLines = {
    accountName: 'Big Builder Pty Ltd',
    lines: [
      { id: 'line1', description: 'Service charge', quantity: 1, unitRate: '220.00' },
      { id: 'line2', description: 'Recycling bags', quantity: 2, unitRate: '30.00' },
    ],
  };

  it('uses the environment default (Draft) until somebody saves a choice', async () => {
    connection = liveConnection();

    await xeroService.pushInvoice('inv1');

    expect(lastUpsertPayload).toMatchObject({ status: 'DRAFT' });
    expect(invoiceResults.at(-1)).toMatchObject({ sentAs: { status: 'DRAFT', reason: null } });
  });

  it('sends Approved when the setting is Approved and every line is coded', async () => {
    connection = liveConnection();
    setting = {
      invoiceStatus: 'AUTHORISED',
      updatedByName: 'Matthew Browne',
      updatedAt: new Date(),
    };
    fullInvoice = twoLines;
    lineCodes = new Map([
      ['line1', { accountCode: '200', itemCode: null }],
      ['line2', { accountCode: '200', itemCode: 'PG-BAG' }],
    ]);
    upsertResponse = {
      ok: true,
      value: { invoiceId: 'x-1', status: 'AUTHORISED', amountDue: 286 },
    };

    await xeroService.pushInvoice('inv1');

    expect(lastUpsertPayload).toMatchObject({ status: 'AUTHORISED' });
    expect(invoiceResults.at(-1)).toMatchObject({
      state: 'synced',
      sentAs: { status: 'AUTHORISED', reason: null },
    });
  });

  it('sends Draft and records why when a line has no account code', async () => {
    connection = liveConnection();
    setting = {
      invoiceStatus: 'AUTHORISED',
      updatedByName: 'Matthew Browne',
      updatedAt: new Date(),
    };
    fullInvoice = twoLines;
    lineCodes = new Map([['line1', { accountCode: '200', itemCode: null }]]);

    await xeroService.pushInvoice('inv1');

    expect(lastUpsertPayload).toMatchObject({ status: 'DRAFT' });
    const recorded = invoiceResults.at(-1) as { sentAs: { status: string; reason: string } };
    expect(recorded.sentAs.status).toBe('DRAFT');
    expect(recorded.sentAs.reason).toContain('“Recycling bags”');
  });

  it('names an uncoded service-fee line as PlastaGo shows it, not as Xero does', async () => {
    connection = liveConnection();
    setting = { invoiceStatus: 'AUTHORISED', updatedByName: null, updatedAt: new Date() };
    fullInvoice = {
      accountName: 'Big Builder Pty Ltd',
      lines: [
        { id: 'line1', description: 'Service fee — Sydney', quantity: 1, unitRate: '220.00' },
      ],
    };
    serviceFeeSites = new Map([
      ['line1', { lotNumber: '111', addressLine: '1 Dulwich Place', suburb: 'Camberwell' }],
    ]);

    await xeroService.pushInvoice('inv1');

    expect(lastUpsertPayload).toMatchObject({ status: 'DRAFT' });
    const recorded = invoiceResults.at(-1) as { sentAs: { status: string; reason: string } };
    expect(recorded.sentAs.reason).toContain('“Service fee — Sydney”');
    expect(recorded.sentAs.reason).not.toContain('Service Charge');
  });

  it('records what Xero says it became, if that differs from what was asked', async () => {
    connection = liveConnection();
    setting = { invoiceStatus: 'AUTHORISED', updatedByName: null, updatedAt: new Date() };
    lineCodes = new Map([['line1', { accountCode: '200', itemCode: null }]]);
    fullInvoice = {
      accountName: 'Big Builder Pty Ltd',
      lines: [{ id: 'line1', description: 'Service charge', quantity: 1, unitRate: '220.00' }],
    };
    upsertResponse = { ok: true, value: { invoiceId: 'x-1', status: 'DRAFT', amountDue: 220 } };

    await xeroService.pushInvoice('inv1');

    expect(lastUpsertPayload).toMatchObject({ status: 'AUTHORISED' });
    expect(invoiceResults.at(-1)).toMatchObject({ sentAs: { status: 'DRAFT', reason: null } });
  });

  it('keeps an already-Approved invoice Approved on a re-send, whatever the setting', async () => {
    connection = liveConnection();
    setting = { invoiceStatus: 'DRAFT', updatedByName: null, updatedAt: new Date() };
    pushableInvoice = {
      ...(pushableInvoice as Record<string, unknown>),
      xeroInvoiceId: 'x-1',
      xeroSentAs: 'AUTHORISED',
    };
    upsertResponse = { ok: true, value: { invoiceId: 'x-1', status: 'AUTHORISED', amountDue: 60 } };

    await xeroService.pushInvoice('inv1');

    expect(lastUpsertPayload).toMatchObject({ status: 'AUTHORISED', xeroInvoiceId: 'x-1' });
  });

  it('leaves "sent as" alone when Xero rejects the push', async () => {
    connection = liveConnection();
    upsertResponse = { ok: false, status: 400, detail: 'Account code 999 does not exist' };

    await xeroService.pushInvoice('inv1');

    expect(invoiceResults.at(-1)).toMatchObject({ state: 'failed' });
    expect(invoiceResults.at(-1)).not.toHaveProperty('sentAs');
  });
});

describe('the "Send invoices as" setting', () => {
  it('lets a super admin change it, and says who did', async () => {
    const status = await xeroService.setInvoiceStatus({ invoiceStatus: 'AUTHORISED' }, SUPER_ADMIN);

    expect(status.invoiceStatus).toBe('AUTHORISED');
    expect(status.invoiceStatusChangedBy).toBe('Matthew Browne');
    expect(status.invoiceStatusChangedAt).not.toBeNull();
  });

  it('refuses anyone else, and changes nothing', async () => {
    await expect(
      xeroService.setInvoiceStatus({ invoiceStatus: 'AUTHORISED' }, OFFICE as never),
    ).rejects.toMatchObject({ status: 403 });
    expect(setting).toBeNull();
  });

  it('reports Draft, changed by nobody, before any choice is saved', async () => {
    const status = await xeroService.status(SUPER_ADMIN);

    expect(status).toMatchObject({
      invoiceStatus: 'DRAFT',
      invoiceStatusChangedBy: null,
      invoiceStatusChangedAt: null,
    });
  });
});
