import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A customer linked to a Xero contact (27 Nov show-and-tell, Matt 1:15–1:24).
 *
 * What is pinned here:
 *  1. Link / change / unlink — who may, what is stored (Xero's name, not the
 *     browser's), and the clear refusals: archived, gone, no such customer.
 *  2. The picker's search — passed to Xero as asked, active only, with the
 *     customers already on each contact ("two customers, one contact").
 *  3. Xero off / not connected / lapsed — a sentence that says what to do.
 *  4. The push — a LINKED customer's invoice goes to the linked contact; an
 *     archived, merged, removed or other-organisation contact HOLDS it with a
 *     relink message; an UNLINKED customer uses an exact-name match and links
 *     it, or is held with "link this customer". Never a new contact.
 *
 * The repository and the vendor client are in-memory doubles; the real link
 * rule (`linkStateOf`) is used, so the card and the grid cannot drift from it.
 */

/* ── Doubles ──────────────────────────────────────────────────────────────── */

interface Link {
  accountId: string;
  contactId: string;
  contactName: string;
  tenantId: string;
  tenantName: string;
  source: 'manual' | 'auto-name';
  linkedByName: string | null;
  linkedAt: Date;
  problem: string | null;
}

interface Contact {
  contactId: string;
  name: string;
  status: string;
  mergedToContactId: string | null;
  email?: string | null;
}

let configured = true;
let connection: Record<string, unknown> | null = null;
let accounts = new Map<string, { id: string; code: string; name: string; status: string }>();
let links = new Map<string, Link>();
/** Xero's contacts, by id. */
let xeroContacts = new Map<string, Contact>();
let vendorCalls: string[] = [];
let invoiceResults: Record<string, unknown>[] = [];
let lastUpsert: Record<string, unknown> | null = null;
let lastSearch: Record<string, unknown> | null = null;
let markedDead: string | null = null;
/** Overrides for the next vendor answer, when a test needs a failure. */
let getContactOverride: Record<string, unknown> | null = null;
let searchOverride: Record<string, unknown> | null = null;
let pushable: Record<string, unknown> = {};
let fullInvoice: Record<string, unknown> = {};

vi.mock('../src/domains/xero/xero.repository.js', async () => {
  const actual = await vi.importActual<typeof import('../src/domains/xero/xero.repository.js')>(
    '../src/domains/xero/xero.repository.js',
  );
  return {
    linkStateOf: actual.linkStateOf,
    xeroRepository: {
      findConnection: () => Promise.resolve(connection),
      markNeedsReconnect: (message: string) => {
        markedDead = message;
        if (connection) connection.status = 'needs-reconnect';
        return Promise.resolve();
      },
      updateTokens: () => Promise.resolve(),
      findSetting: () => Promise.resolve(null),
      findPushable: () => Promise.resolve(pushable),
      findLinkableAccount: (id: string) => Promise.resolve(accounts.get(id) ?? null),
      findContactLink: (id: string) => Promise.resolve(links.get(id) ?? null),
      saveContactLink: (
        input: Omit<Link, 'source' | 'linkedByName' | 'linkedAt' | 'problem'> & {
          name: string;
        },
      ) => {
        links.set(input.accountId, {
          accountId: input.accountId,
          contactId: input.contactId,
          contactName: input.contactName,
          tenantId: input.tenantId,
          tenantName: input.tenantName,
          source: 'manual',
          linkedByName: input.name,
          linkedAt: new Date(),
          problem: null,
        });
        return Promise.resolve();
      },
      autoLinkContact: (input: Omit<Link, 'source' | 'linkedByName' | 'linkedAt' | 'problem'>) => {
        vendorCalls.push('auto-link');
        if (!links.has(input.accountId)) {
          links.set(input.accountId, {
            ...input,
            source: 'auto-name',
            linkedByName: null,
            linkedAt: new Date(),
            problem: null,
          });
        }
        return Promise.resolve();
      },
      deleteContactLink: (id: string) => Promise.resolve(links.delete(id)),
      markLinkProblem: (id: string, contactId: string, problem: string) => {
        const link = links.get(id);
        if (link && link.contactId === contactId) link.problem = problem;
        return Promise.resolve();
      },
      confirmContactLink: (id: string, contactId: string, name: string) => {
        const link = links.get(id);
        if (link && link.contactId === contactId) {
          link.contactName = name;
          link.problem = null;
        }
        return Promise.resolve();
      },
      customersLinkedTo: (tenantId: string, contactIds: string[]) => {
        const result = new Map<string, { accountId: string; code: string; name: string }[]>();
        for (const link of links.values()) {
          if (link.tenantId !== tenantId || !contactIds.includes(link.contactId)) continue;
          const account = accounts.get(link.accountId);
          if (!account) continue;
          const list = result.get(link.contactId) ?? [];
          list.push({ accountId: account.id, code: account.code, name: account.name });
          result.set(link.contactId, list);
        }
        return Promise.resolve(result);
      },
      linkSummary: () => {
        const tenantId = (connection?.tenantId as string | undefined) ?? null;
        let notLinked = 0;
        let needsRelink = 0;
        const active = [...accounts.values()].filter((account) => account.status === 'active');
        for (const account of active) {
          const state = actual.linkStateOf(links.get(account.id) ?? null, tenantId);
          if (state === 'not-linked') notLinked += 1;
          if (state === 'needs-relink') needsRelink += 1;
        }
        return Promise.resolve({ active: active.length, notLinked, needsRelink });
      },
    },
  };
});

vi.mock('../src/domains/invoices/invoice.repository.js', () => ({
  invoiceRepository: {
    recordXeroResult: (input: Record<string, unknown>) => {
      invoiceResults.push(input);
      return Promise.resolve(true);
    },
    findById: () => Promise.resolve(fullInvoice),
    xeroCodesForLines: () => Promise.resolve(new Map()),
    serviceFeeSitesForLines: () => Promise.resolve(new Map()),
  },
}));

// The invoice-number prefix (Dec) — pinned in xero.service.test.ts.
vi.mock('../src/domains/brands/brand.repository.js', () => ({
  brandRepository: { findLetterhead: () => Promise.resolve({ invoicePrefix: 'PGE' }) },
}));

vi.mock('../src/integrations/xero.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../src/integrations/xero.js');
  return {
    ...actual,
    xeroClient: {
      get enabled() {
        return configured;
      },
      refresh: () => Promise.resolve({ ok: false, status: 400, detail: 'not under test' }),
      findContact: (_t: string, _tid: string, name: string) => {
        vendorCalls.push(`find:${name}`);
        const found = [...xeroContacts.values()].find((contact) => contact.name === name);
        return Promise.resolve({ ok: true, value: found ?? null });
      },
      getContact: (_t: string, _tid: string, contactId: string) => {
        vendorCalls.push(`get:${contactId}`);
        if (getContactOverride) return Promise.resolve(getContactOverride);
        return Promise.resolve({ ok: true, value: xeroContacts.get(contactId) ?? null });
      },
      searchContacts: (_t: string, _tid: string, input: Record<string, unknown>) => {
        vendorCalls.push('search');
        lastSearch = input;
        if (searchOverride) return Promise.resolve(searchOverride);
        const term = String(input.search).toLowerCase();
        const contacts = [...xeroContacts.values()]
          .filter((contact) => contact.status === 'ACTIVE')
          .filter((contact) => !term || contact.name.toLowerCase().includes(term))
          .map((contact) => ({
            contactId: contact.contactId,
            name: contact.name,
            email: contact.email ?? null,
            accountNumber: null,
          }));
        return Promise.resolve({ ok: true, value: { contacts, hasMore: false } });
      },
      upsertInvoice: (_t: string, _tid: string, payload: Record<string, unknown>) => {
        vendorCalls.push('upsert');
        lastUpsert = payload;
        return Promise.resolve({
          ok: true,
          value: { invoiceId: 'x-inv-1', status: 'DRAFT', amountDue: 110 },
        });
      },
    },
  };
});

vi.mock('../src/config/env.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../src/config/env.js');
  return {
    ...actual,
    env: {
      ...(actual.env as Record<string, unknown>),
      XERO_PROVIDER: 'xero',
      XERO_CLIENT_ID: 'test-client',
      XERO_CLIENT_SECRET: 'test-secret',
      XERO_ENCRYPTION_KEY: 'b'.repeat(64),
      XERO_INVOICE_STATUS: 'DRAFT',
    },
  };
});

const { xeroService } = await import('../src/domains/xero/xero.service.js');
const { seal } = await import('../src/lib/secret-box.js');

/* ── Fixtures ─────────────────────────────────────────────────────────────── */

const MONTANA = '6b0000000000000000000a01';
const KEYSTONE = '6b0000000000000000000a02';
const DORMANT = '6b0000000000000000000a03';

const WESTERN_STAR = '5b96e86b-418e-48e8-8949-308c14aec278';
const KEYSTONE_CONTACT = '7c11a2b3-0000-4000-8000-00000000c002';
const OLD_CONTACT = '9d22b3c4-0000-4000-8000-00000000c003';

const OFFICE = {
  userId: '6aa25516f406854d6538653e',
  name: 'Ruby Office',
  roles: ['office-staff'] as const,
};
const OPERATIONS = {
  userId: '6aa25516f406854d6538653f',
  name: 'Owen Ops',
  roles: ['operations'] as const,
};
const SUPER_ADMIN = {
  userId: '6aa25516f406854d6538653d',
  name: 'Matthew Browne',
  roles: ['super-admin'] as const,
};
const ALLOCATOR = {
  userId: '6aa25516f406854d65386540',
  name: 'Alex Allocator',
  roles: ['allocator'] as const,
};
const DRIVER = {
  userId: '6aa25516f406854d65386541',
  name: 'Dan Driver',
  roles: ['driver'] as const,
};
const CUSTOMER = {
  userId: '6aa25516f406854d65386542',
  name: 'Cara Customer',
  roles: ['customer-administrator'] as const,
};

function liveConnection(): Record<string, unknown> {
  return {
    tenantId: 'tenant-plastago',
    connectionId: 'conn-1',
    tenantName: 'PlastaGo Pty Ltd',
    accessTokenSealed: seal('live-access'),
    refreshTokenSealed: seal('live-refresh'),
    accessExpiresAt: new Date(Date.now() + 20 * 60_000),
    refreshExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60_000),
    status: 'connected',
    statusMessage: null,
    connectedByName: 'Matthew Browne',
    connectedAt: new Date(),
    lastRefreshAt: null,
  };
}

function contact(
  contactId: string,
  name: string,
  status = 'ACTIVE',
  mergedTo: string | null = null,
): Contact {
  return { contactId, name, status, mergedToContactId: mergedTo, email: null };
}

function linkOf(
  accountId: string,
  contactId: string,
  contactName: string,
  extra: Partial<Link> = {},
): Link {
  return {
    accountId,
    contactId,
    contactName,
    tenantId: 'tenant-plastago',
    tenantName: 'PlastaGo Pty Ltd',
    source: 'manual',
    linkedByName: 'Ruby Office',
    linkedAt: new Date('2026-11-20T00:00:00Z'),
    problem: null,
    ...extra,
  };
}

/** An invoice for Montana Homes, sent and ready to push. */
function montanaInvoice(extra: Record<string, unknown> = {}): void {
  pushable = {
    id: 'inv-1',
    invoiceNumber: 104_300,
    brandId: 'brand-1',
    accountId: MONTANA,
    status: 'sent',
    poNumber: 'PO-9',
    issuedOn: '2026-11-27',
    dueOn: '2026-12-04',
    xeroInvoiceId: null,
    xeroSentAs: null,
    ...extra,
  };
  fullInvoice = {
    accountName: 'Montana Homes',
    lines: [{ id: 'l1', description: 'Bag collection', quantity: 1, unitRate: '100.00' }],
  };
}

async function expectRefusal(
  promise: Promise<unknown>,
  status: number,
  message: RegExp,
): Promise<void> {
  await expect(promise).rejects.toMatchObject({ status });
  await expect(promise).rejects.toThrow(message);
}

beforeEach(() => {
  configured = true;
  connection = liveConnection();
  accounts = new Map([
    [MONTANA, { id: MONTANA, code: 'MON001', name: 'Montana Homes', status: 'active' }],
    [KEYSTONE, { id: KEYSTONE, code: 'KEY001', name: 'Keystone Builders', status: 'active' }],
    [DORMANT, { id: DORMANT, code: 'DOR001', name: 'Dormant Pty Ltd', status: 'inactive' }],
  ]);
  links = new Map();
  xeroContacts = new Map([
    [WESTERN_STAR, contact(WESTERN_STAR, 'Western Star Civil and Construction')],
    [KEYSTONE_CONTACT, contact(KEYSTONE_CONTACT, 'Keystone Builders')],
    [OLD_CONTACT, contact(OLD_CONTACT, 'Old Name Pty Ltd', 'ARCHIVED')],
  ]);
  vendorCalls = [];
  invoiceResults = [];
  lastUpsert = null;
  lastSearch = null;
  markedDead = null;
  getContactOverride = null;
  searchOverride = null;
  montanaInvoice();
});

/* ── Link, change, unlink ─────────────────────────────────────────────────── */

describe('linking a customer to a Xero contact', () => {
  it('links, storing Xero’s own name for the contact and who linked it', async () => {
    const view = await xeroService.linkContact(MONTANA, { contactId: WESTERN_STAR }, OFFICE);

    expect(view.state).toBe('linked');
    expect(view.link).toMatchObject({
      contactId: WESTERN_STAR,
      contactName: 'Western Star Civil and Construction',
      linkedByName: 'Ruby Office',
      source: 'manual',
      problem: null,
      otherOrganisationName: null,
    });
    expect(links.get(MONTANA)?.tenantId).toBe('tenant-plastago');
    // Checked with Xero before it was stored.
    expect(vendorCalls).toEqual([`get:${WESTERN_STAR}`]);
  });

  it('changes the link to another contact and records who changed it', async () => {
    links.set(MONTANA, linkOf(MONTANA, KEYSTONE_CONTACT, 'Keystone Builders'));

    const view = await xeroService.linkContact(MONTANA, { contactId: WESTERN_STAR }, OPERATIONS);

    expect(view.link?.contactId).toBe(WESTERN_STAR);
    expect(view.link?.linkedByName).toBe('Owen Ops');
    expect(links.size).toBe(1);
  });

  it('relinking clears a problem a push had found', async () => {
    links.set(
      MONTANA,
      linkOf(MONTANA, OLD_CONTACT, 'Old Name Pty Ltd', {
        problem: '“Old Name Pty Ltd” is archived in Xero.',
      }),
    );

    const view = await xeroService.linkContact(MONTANA, { contactId: WESTERN_STAR }, OFFICE);

    expect(view.state).toBe('linked');
    expect(view.link?.problem).toBeNull();
  });

  it('unlinks', async () => {
    links.set(MONTANA, linkOf(MONTANA, WESTERN_STAR, 'Western Star Civil and Construction'));

    const view = await xeroService.unlinkContact(MONTANA, OFFICE);

    expect(view.state).toBe('not-linked');
    expect(view.link).toBeNull();
    expect(links.has(MONTANA)).toBe(false);
  });

  it('says there is nothing to unlink when the customer is not linked', async () => {
    await expectRefusal(
      xeroService.unlinkContact(MONTANA, OFFICE),
      409,
      /Montana Homes isn’t linked to a Xero contact, so there’s nothing to unlink/,
    );
  });

  it('refuses an archived contact, naming it', async () => {
    await expectRefusal(
      xeroService.linkContact(MONTANA, { contactId: OLD_CONTACT }, OFFICE),
      409,
      /“Old Name Pty Ltd” is archived in Xero\. Invoices can’t go to it — pick an active contact/,
    );
    expect(links.has(MONTANA)).toBe(false);
  });

  it('refuses a contact Xero no longer has', async () => {
    await expectRefusal(
      xeroService.linkContact(
        MONTANA,
        { contactId: '00000000-0000-4000-8000-000000000000' },
        OFFICE,
      ),
      422,
      /That contact no longer exists in PlastaGo Pty Ltd\. Search again and pick another/,
    );
  });

  it('refuses a customer that does not exist', async () => {
    await expectRefusal(
      xeroService.linkContact('6b0000000000000000000fff', { contactId: WESTERN_STAR }, OFFICE),
      404,
      /That customer could not be found/,
    );
  });

  it('lets an inactive customer be linked too — the office may tidy up before go-live', async () => {
    const view = await xeroService.linkContact(
      DORMANT,
      { contactId: KEYSTONE_CONTACT },
      SUPER_ADMIN,
    );
    expect(view.state).toBe('linked');
  });
});

describe('who may link', () => {
  for (const caller of [ALLOCATOR, DRIVER, CUSTOMER]) {
    it(`refuses ${caller.roles[0]} on every link action, and changes nothing`, async () => {
      const refusal =
        /Only Super Admin, Operations and Office Staff can link customers to Xero contacts/;
      await expectRefusal(
        xeroService.linkContact(MONTANA, { contactId: WESTERN_STAR }, caller),
        403,
        refusal,
      );
      await expectRefusal(xeroService.unlinkContact(MONTANA, caller), 403, refusal);
      await expectRefusal(
        xeroService.searchContacts({ search: '', page: 1 }, caller),
        403,
        refusal,
      );
      await expectRefusal(xeroService.contactLink(MONTANA, caller), 403, refusal);
      await expectRefusal(xeroService.linkSummary(caller), 403, refusal);
      expect(links.size).toBe(0);
      expect(vendorCalls).toEqual([]);
    });
  }
});

/* ── Search ───────────────────────────────────────────────────────────────── */

describe('searching the Xero contacts', () => {
  it('asks Xero for the search and page, fifty at a time', async () => {
    const result = await xeroService.searchContacts({ search: 'western', page: 2 }, OFFICE);

    expect(lastSearch).toEqual({ search: 'western', page: 2, pageSize: 50 });
    expect(result.organisationName).toBe('PlastaGo Pty Ltd');
    expect(result.page).toBe(2);
    expect(result.contacts.map((row) => row.name)).toEqual(['Western Star Civil and Construction']);
  });

  it('lists only active contacts', async () => {
    const result = await xeroService.searchContacts({ search: '', page: 1 }, OFFICE);
    expect(result.contacts.map((row) => row.name)).not.toContain('Old Name Pty Ltd');
  });

  it('names every customer already on a contact — two may share one', async () => {
    links.set(MONTANA, linkOf(MONTANA, WESTERN_STAR, 'Western Star Civil and Construction'));
    links.set(KEYSTONE, linkOf(KEYSTONE, WESTERN_STAR, 'Western Star Civil and Construction'));

    const result = await xeroService.searchContacts({ search: 'western', page: 1 }, OFFICE);

    expect(result.contacts[0]?.linkedTo.map((row) => row.code).sort()).toEqual([
      'KEY001',
      'MON001',
    ]);
  });

  it('ignores links made in another Xero organisation', async () => {
    links.set(MONTANA, linkOf(MONTANA, WESTERN_STAR, 'Western Star', { tenantId: 'tenant-old' }));
    const result = await xeroService.searchContacts({ search: 'western', page: 1 }, OFFICE);
    expect(result.contacts[0]?.linkedTo).toEqual([]);
  });

  it('marks the connection dead and says "reconnect" when Xero rejects the token', async () => {
    searchOverride = {
      ok: false,
      status: 401,
      detail: 'Xero rejected the connection. Reconnect to Xero.',
    };

    await expectRefusal(
      xeroService.searchContacts({ search: '', page: 1 }, OFFICE),
      409,
      /A Super Admin needs to reconnect Xero on the Xero page/,
    );
    expect(markedDead).not.toBeNull();
  });

  it('asks the office to wait when Xero is rate limiting', async () => {
    searchOverride = { ok: false, status: 429, detail: 'rate limited' };
    await expectRefusal(
      xeroService.searchContacts({ search: '', page: 1 }, OFFICE),
      429,
      /Xero is busy right now\. Wait a minute and try again/,
    );
  });
});

/* ── Xero off, not connected, lapsed ──────────────────────────────────────── */

describe('when Xero cannot be reached', () => {
  it('says Xero is not set up, and links nothing', async () => {
    configured = false;
    await expectRefusal(
      xeroService.searchContacts({ search: '', page: 1 }, OFFICE),
      503,
      /Xero isn’t set up on this environment/,
    );
    await expectRefusal(
      xeroService.linkContact(MONTANA, { contactId: WESTERN_STAR }, OFFICE),
      503,
      /Xero isn’t set up on this environment/,
    );
  });

  it('says a Super Admin can connect it, when nothing is connected', async () => {
    connection = null;
    await expectRefusal(
      xeroService.searchContacts({ search: '', page: 1 }, OFFICE),
      409,
      /PlastaGo isn’t connected to Xero\. A Super Admin can connect it on the Xero page/,
    );
    const view = await xeroService.contactLink(MONTANA, OFFICE);
    expect(view.xero).toMatchObject({ state: 'not-connected' });
  });

  it('says the connection has lapsed, when it needs reconnecting', async () => {
    connection = { ...liveConnection(), status: 'needs-reconnect' };
    await expectRefusal(
      xeroService.linkContact(MONTANA, { contactId: WESTERN_STAR }, OFFICE),
      409,
      /The connection to PlastaGo Pty Ltd has lapsed\. A Super Admin needs to reconnect Xero/,
    );
  });

  it('still unlinks — it never needs Xero', async () => {
    connection = null;
    links.set(MONTANA, linkOf(MONTANA, WESTERN_STAR, 'Western Star Civil and Construction'));

    const view = await xeroService.unlinkContact(MONTANA, OFFICE);

    expect(view.state).toBe('not-linked');
    expect(vendorCalls).toEqual([]);
  });
});

/* ── The card's view ──────────────────────────────────────────────────────── */

describe('where a customer stands', () => {
  it('needs relinking when its contact is in a different Xero organisation', async () => {
    links.set(
      MONTANA,
      linkOf(MONTANA, WESTERN_STAR, 'Western Star', {
        tenantId: 'tenant-old',
        tenantName: 'Old Books Ltd',
      }),
    );

    const view = await xeroService.contactLink(MONTANA, OFFICE);

    expect(view.state).toBe('needs-relink');
    expect(view.link?.otherOrganisationName).toBe('Old Books Ltd');
  });

  it('needs relinking when a push found the contact archived', async () => {
    links.set(
      MONTANA,
      linkOf(MONTANA, OLD_CONTACT, 'Old Name Pty Ltd', {
        problem: '“Old Name Pty Ltd” is archived in Xero.',
      }),
    );
    const view = await xeroService.contactLink(MONTANA, OFFICE);
    expect(view.state).toBe('needs-relink');
    expect(view.link?.problem).toMatch(/archived/);
  });

  it('counts the ACTIVE customers still to link, and those to relink, for the banner', async () => {
    links.set(KEYSTONE, linkOf(KEYSTONE, OLD_CONTACT, 'Old', { problem: 'archived' }));

    const summary = await xeroService.linkSummary(OFFICE);

    // Montana not linked; Keystone needs relinking; Dormant is inactive and not counted.
    expect(summary).toMatchObject({ activeCustomers: 2, notLinked: 1, needsRelink: 1 });
    expect(summary.xero.state).toBe('connected');
  });
});

/* ── The push ─────────────────────────────────────────────────────────────── */

describe('pushing an invoice for a LINKED customer', () => {
  beforeEach(() => {
    links.set(MONTANA, linkOf(MONTANA, WESTERN_STAR, 'Western Star Civil and Construction'));
  });

  it('sends it to the linked contact — no name lookup, no new contact', async () => {
    const result = await xeroService.pushInvoice('inv-1');

    expect(result).toEqual({ pushed: true, message: null });
    expect(lastUpsert?.contactId).toBe(WESTERN_STAR);
    expect(vendorCalls).toEqual([`get:${WESTERN_STAR}`, 'upsert']);
  });

  it('keeps the card truthful when the contact was renamed in Xero', async () => {
    xeroContacts.set(WESTERN_STAR, contact(WESTERN_STAR, 'Western Star Civil Pty Ltd'));
    await xeroService.pushInvoice('inv-1');
    expect(links.get(MONTANA)?.contactName).toBe('Western Star Civil Pty Ltd');
  });

  it('holds it with a relink message when the contact is archived in Xero', async () => {
    xeroContacts.set(
      WESTERN_STAR,
      contact(WESTERN_STAR, 'Western Star Civil and Construction', 'ARCHIVED'),
    );

    const result = await xeroService.pushInvoice('inv-1');

    expect(result.pushed).toBe(false);
    expect(vendorCalls).not.toContain('upsert');
    expect(invoiceResults.at(-1)).toMatchObject({ state: 'failed' });
    expect(String(invoiceResults.at(-1)?.message)).toBe(
      '“Western Star Civil and Construction” is archived in Xero. Relink Montana Homes to its Xero ' +
        'contact on the customer page, then send this invoice to Xero again.',
    );
    // Recorded on the link, so the customer card and the grid say "needs relinking".
    expect(links.get(MONTANA)?.problem).toBe(
      '“Western Star Civil and Construction” is archived in Xero.',
    );
  });

  it('says so when the contact was merged into another', async () => {
    xeroContacts.set(
      WESTERN_STAR,
      contact(WESTERN_STAR, 'Western Star', 'ARCHIVED', KEYSTONE_CONTACT),
    );
    await xeroService.pushInvoice('inv-1');
    expect(String(invoiceResults.at(-1)?.message)).toMatch(
      /was merged into another contact in Xero\. Relink Montana Homes/,
    );
  });

  it('says so when Xero no longer has the contact', async () => {
    xeroContacts.delete(WESTERN_STAR);
    await xeroService.pushInvoice('inv-1');
    expect(String(invoiceResults.at(-1)?.message)).toMatch(
      /no longer exists in Xero\. Relink Montana Homes/,
    );
    expect(vendorCalls).not.toContain('upsert');
  });

  it('holds it when the link was made in a different Xero organisation — without asking Xero', async () => {
    links.set(
      MONTANA,
      linkOf(MONTANA, WESTERN_STAR, 'Western Star', {
        tenantId: 'tenant-old',
        tenantName: 'Old Books Ltd',
      }),
    );

    const result = await xeroService.pushInvoice('inv-1');

    expect(result.pushed).toBe(false);
    expect(vendorCalls).toEqual([]);
    expect(String(invoiceResults.at(-1)?.message)).toMatch(
      /Montana Homes is linked to a contact in a different Xero organisation \(Old Books Ltd\), not PlastaGo Pty Ltd/,
    );
  });

  it('treats Xero being unreachable as a retry, not as a broken link', async () => {
    getContactOverride = { ok: false, status: 503, detail: 'Could not reach Xero' };

    await xeroService.pushInvoice('inv-1');

    expect(invoiceResults.at(-1)).toMatchObject({
      state: 'failed',
      message: 'Could not reach Xero',
    });
    expect(links.get(MONTANA)?.problem).toBeNull();
  });

  it('goes through again, and clears the problem, once the contact is active again', async () => {
    links.get(MONTANA)!.problem = '“Western Star Civil and Construction” is archived in Xero.';

    const result = await xeroService.pushInvoice('inv-1');

    expect(result.pushed).toBe(true);
    expect(links.get(MONTANA)?.problem).toBeNull();
  });

  it('updates the SAME Xero invoice on a re-send — an existing push is not duplicated', async () => {
    montanaInvoice({ xeroInvoiceId: 'x-existing-7' });
    await xeroService.pushInvoice('inv-1');
    expect(lastUpsert).toMatchObject({ xeroInvoiceId: 'x-existing-7', contactId: WESTERN_STAR });
  });

  it('two customers on one contact both bill to it', async () => {
    links.set(KEYSTONE, linkOf(KEYSTONE, WESTERN_STAR, 'Western Star Civil and Construction'));

    await xeroService.pushInvoice('inv-1');
    const first = lastUpsert?.contactId;
    montanaInvoice({ accountId: KEYSTONE });
    fullInvoice = { ...fullInvoice, accountName: 'Keystone Builders' };
    await xeroService.pushInvoice('inv-1');

    expect(first).toBe(WESTERN_STAR);
    expect(lastUpsert?.contactId).toBe(WESTERN_STAR);
  });
});

describe('pushing an invoice for a customer NOT linked (option B)', () => {
  it('uses a Xero contact with exactly the customer’s name, and links it', async () => {
    montanaInvoice({ accountId: KEYSTONE });
    fullInvoice = { ...fullInvoice, accountName: 'Keystone Builders' };

    const result = await xeroService.pushInvoice('inv-1');

    expect(result.pushed).toBe(true);
    expect(lastUpsert?.contactId).toBe(KEYSTONE_CONTACT);
    expect(links.get(KEYSTONE)).toMatchObject({
      contactId: KEYSTONE_CONTACT,
      source: 'auto-name',
      linkedByName: null,
    });
  });

  it('holds it with "link this customer" when no contact has its exact name — and creates nothing', async () => {
    const result = await xeroService.pushInvoice('inv-1');

    expect(result.pushed).toBe(false);
    expect(vendorCalls).toEqual(['find:Montana Homes']);
    expect(links.has(MONTANA)).toBe(false);
    expect(String(invoiceResults.at(-1)?.message)).toBe(
      'Montana Homes isn’t linked to a Xero contact, and PlastaGo Pty Ltd has no active contact ' +
        'named exactly “Montana Homes”. Link the customer to its Xero contact on the customer page, ' +
        'then send this invoice to Xero again.',
    );
  });

  it('matches on the customer’s CURRENT name, not the name frozen on an older invoice', async () => {
    // Raised while the customer was still called "Keystone Pty"; renamed since.
    montanaInvoice({ accountId: KEYSTONE });
    fullInvoice = { ...fullInvoice, accountName: 'Keystone Pty' };

    const result = await xeroService.pushInvoice('inv-1');

    expect(result.pushed).toBe(true);
    expect(vendorCalls[0]).toBe('find:Keystone Builders');
    expect(lastUpsert?.contactId).toBe(KEYSTONE_CONTACT);
  });

  it('does not link to an exact-name contact that is archived', async () => {
    xeroContacts.set(
      'aa000000-0000-4000-8000-000000000001',
      contact('aa000000-0000-4000-8000-000000000001', 'Montana Homes', 'ARCHIVED'),
    );

    const result = await xeroService.pushInvoice('inv-1');

    expect(result.pushed).toBe(false);
    expect(links.has(MONTANA)).toBe(false);
  });

  it('goes through once the office links it and the push is retried', async () => {
    await xeroService.pushInvoice('inv-1');
    await xeroService.linkContact(MONTANA, { contactId: WESTERN_STAR }, OFFICE);

    const retried = await xeroService.pushInvoice('inv-1');

    expect(retried.pushed).toBe(true);
    expect(lastUpsert?.contactId).toBe(WESTERN_STAR);
  });
});
