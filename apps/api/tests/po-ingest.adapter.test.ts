import { PDFDocument } from 'pdf-lib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ZONE } from './helpers/fake-settings.js';

/**
 * I6 · M2.12 — turning an extractor result into a review-queue row.
 *
 * ── Why these particular cases ────────────────────────────────────────────
 * Every one is taken from a real purchase order the client supplied, and each
 * asserts a failure that would have cost money silently:
 *
 *  • The Domaine order states 823.41 m². If that is dropped, the job prices at
 *    the call-out fee alone and its tonnage is handed to the rest of the run.
 *  • The Wisdom order states NO square metres, on purpose — it is a fixed-price
 *    account. Treating that absence as a failed read sends every one of their
 *    orders to the top of a queue for a human to confirm a number that is not
 *    on the page.
 *  • BOTH orders print "PLASTA GO" as the vendor. Matching on it would match
 *    every purchase order to us.
 *  • Both print a GST-inclusive total more prominently than the exclusive one.
 *  • Both use DD/MM/YYYY, which read month-first is a different date.
 */

/* ── Doubles ──────────────────────────────────────────────────────────────── */

interface AccountRow {
  id: string;
  name: string;
  code: string;
}

/** What `accountRepository.list` answers with. Set per test. */
let accounts: AccountRow[] = [];
let lastAccountQuery: string | undefined;

/** The suburbs the places table holds. Set per test. */
let places: Array<{
  id: string;
  suburb: string;
  postcode: string;
  zoneId: string;
  zoneLabel: string;
  label: string;
}> =
  [];

let stored: Array<{ key: string; contentType: string }> = [];
let downloadFails = false;
/** What the vendor download returns. Null → a stub that is not a parsable PDF. */
let downloadBody: Buffer | null = null;
/** Accounts by ABN (digits). Set per test. */
let accountsByAbn: Record<string, AccountRow[]> = {};
/** Accounts already holding a confirmed order, by PO number. Set per test. */
let poHolders: Record<string, AccountRow[]> = {};

vi.mock('../src/domains/accounts/account.repository.js', () => ({
  accountRepository: {
    list: (query: { q?: string }) => {
      lastAccountQuery = query.q;
      return Promise.resolve({
        data: accounts,
        meta: { page: 1, pageSize: 5, total: accounts.length, totalPages: 1 },
      });
    },
    findActiveByAbn: (abn: string) => Promise.resolve(accountsByAbn[abn.replace(/\D/g, '')] ?? []),
  },
}));

vi.mock('../src/domains/queues/purchase-order.repository.js', () => ({
  purchaseOrderRepository: {
    accountsHoldingPoNumber: (poNumber: string) => Promise.resolve(poHolders[poNumber] ?? []),
  },
}));

vi.mock('../src/domains/places/place.repository.js', () => ({
  placeRepository: {
    /** Mirrors the real repository's behaviour: suburb contains, postcode prefix. */
    search: (term: string) => {
      const needle = term.trim().toLowerCase();
      return Promise.resolve(
        places.filter(
          (place) =>
            place.suburb.toLowerCase().includes(needle) || place.postcode.startsWith(needle),
        ),
      );
    },
  },
}));

vi.mock('../src/integrations/storage.js', () => ({
  buildKey: (input: { scope: string; ownerId: string; kind: string }) =>
    `${input.scope}/${input.ownerId}/${input.kind}/file.pdf`,
  getStorage: () => ({
    put: (key: string, _body: Buffer, contentType: string) => {
      stored.push({ key, contentType });
      return Promise.resolve();
    },
  }),
}));

vi.mock('../src/integrations/extractor.js', () => ({
  extractorClient: {
    enabled: true,
    downloadFile: () => {
      if (downloadFails) return Promise.reject(new Error('vendor timeout'));
      return Promise.resolve({
        body: downloadBody ?? Buffer.from('%PDF-1.4'),
        contentType: 'application/pdf',
      });
    },
  },
  TERMINAL_FAILURES: new Set(['failed']),
}));

const { adaptExtraction } = await import('../src/domains/queues/po-ingest.adapter.js');

/* ── Fixtures ─────────────────────────────────────────────────────────────── */

/** A 24-character hex id, which is what `buildKey` demands of an owner. */
const EXTRACTION_ID = '6aa1296322fa384a1165608d';

function extraction(
  data: Record<string, unknown>,
  overrides: Partial<{ email: string | null; fileUrl: string | null }> = {},
) {
  return {
    id: EXTRACTION_ID,
    fileName: 'PO.pdf',
    fileType: 'application/pdf',
    status: 'completed',
    extractedData: data,
    error: null,
    documentId: 'tpl1',
    documentName: 'PlastaGo Purchase Order',
    fileUrl: 'https://vendor.example/file.pdf',
    email: 'orders@domainehomes.com.au',
    emailSubject: null,
    createdAt: '2026-07-28T06:20:00.000Z',
    ...overrides,
  };
}

/** The Domaine order, as the template reads it. Real figures. */
const DOMAINE = {
  po_number: '79904106/082',
  builder_name: 'Domaine Homes (NSW) Pty Ltd',
  order_date: '28/07/2026',
  lot_number: '914',
  site_address: '(#10) Broadmeadow way',
  suburb: 'EDGEWORTH',
  postcode: '2285',
  area_m2: '823.41',
  bag_allowance: '2.00',
  supervisor_name: 'Mathew French',
  supervisor_mobile: '0427 821 430',
  amount_ex_gst: '474.68',
};

/** The Wisdom order. Fixed price — no square metres, and that is correct. */
const WISDOM = {
  po_number: '208918.321.01',
  builder_name: 'Wisdom Homes',
  order_date: '22/07/2026',
  lot_number: '959',
  site_address: 'Somervaille Dr',
  suburb: 'CATHERINE FIELD',
  postcode: '2557',
  area_m2: null,
  bag_allowance: null,
  supervisor_name: 'David Luc',
  supervisor_mobile: '0411 601 227',
  amount_ex_gst: '302.00',
};

const context = { receivedAt: new Date('2026-07-28T06:20:00.000Z'), subject: 'Purchase Order' };

const CATHERINE_FIELD = {
  id: 'catherine-field',
  suburb: 'Catherine Field',
  postcode: '2557',
  zoneId: ZONE.sydney,
  zoneLabel: 'Sydney',
  label: 'Catherine Field NSW 2557',
};

beforeEach(() => {
  accounts = [];
  places = [CATHERINE_FIELD];
  stored = [];
  downloadFails = false;
  downloadBody = null;
  lastAccountQuery = undefined;
  accountsByAbn = {};
  poHolders = {};
});

/* ── The two signals that do not depend on how the name was read ───────────── */

describe('matching on what does not change between reads', () => {
  const WISDOM_ACCOUNT = { id: 'accW', name: 'Wisdom Homes Pty Ltd', code: 'WIS001' };

  /*
   * Seen live: the same Wisdom PDF read as "Wisdom Homes" one day and
   * "Wisdom Properties Group Pty Ltd" the next, and the second never matched.
   */
  it('picks the account by the ABN on the letterhead, whatever name was read', async () => {
    accountsByAbn['82089425829'] = [WISDOM_ACCOUNT];
    accounts = [];

    const { input, diagnostics } = await adaptExtraction(
      extraction(
        { ...WISDOM, builder_name: 'Wisdom Properties Group Pty Ltd', builder_abn: '82 089 425 829' },
        { email: 'bob@gmail.com' },
      ),
      context,
    );

    expect(input.suggestedAccountId).toBe('accW');
    expect(diagnostics.matchedBy).toBe('abn');
  });

  it('never matches on PlastaGo’s own ABN from the vendor box', async () => {
    accountsByAbn['22669797915'] = [{ id: 'accP', name: 'Plasta-Go Pty Ltd', code: 'PLA001' }];

    const { input } = await adaptExtraction(
      extraction({ ...WISDOM, builder_abn: '22669797915' }, { email: 'bob@gmail.com' }),
      context,
    );

    expect(input.suggestedAccountId).not.toBe('accP');
  });

  it('ignores an ABN that fails the checksum', async () => {
    accountsByAbn['82089425828'] = [WISDOM_ACCOUNT];

    const { diagnostics } = await adaptExtraction(
      extraction({ ...WISDOM, builder_abn: '82 089 425 828' }, { email: 'bob@gmail.com' }),
      context,
    );

    expect(diagnostics.matchedBy).not.toBe('abn');
  });

  /*
   * A resend names its builder by the order number: one already on file says
   * who it belongs to, so the service can call it a duplicate straight away.
   */
  it('takes the account from an order already on file with the same number', async () => {
    poHolders['208918.321.01'] = [WISDOM_ACCOUNT];
    accounts = [];

    const { input, diagnostics } = await adaptExtraction(
      extraction({ ...WISDOM, builder_name: 'Wisdom Properties Group Pty Ltd' }, { email: 'bob@gmail.com' }),
      context,
    );

    expect(input.suggestedAccountId).toBe('accW');
    expect(diagnostics.matchedBy).toBe('existing-po');
  });

  it('does not choose when two builders hold the same number', async () => {
    poHolders['208918.321.01'] = [WISDOM_ACCOUNT, { id: 'accX', name: 'Other Homes', code: 'OTH001' }];
    accounts = [];

    const { input } = await adaptExtraction(
      extraction(WISDOM, { email: 'bob@gmail.com' }),
      context,
    );

    expect(input.suggestedAccountId).toBeNull();
  });
});

/* ── What the review form pre-fills from ──────────────────────────────────── */

describe('keeping what the page said', () => {
  /*
   * The Domaine order is three pages. "1 page" told the reviewer the terms
   * pages never arrived.
   */
  it('counts the pages of the original', async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    pdf.addPage();
    pdf.addPage();
    downloadBody = Buffer.from(await pdf.save());

    const { input } = await adaptExtraction(extraction(DOMAINE), context);

    expect(input.pageCount).toBe(3);
  });

  it('falls back to one page when the file will not parse', async () => {
    const { input } = await adaptExtraction(extraction(DOMAINE), context);

    expect(input.pageCount).toBe(1);
  });

  /*
   * Both were read and then dropped: the form's Suburb started blank on every
   * order, and the postcode never reached the purchase order.
   */
  it('keeps the suburb and postcode as read, even where the suburb is not serviced', async () => {
    const { input } = await adaptExtraction(extraction(DOMAINE), context);

    expect(input.extractedSuburb).toBe('EDGEWORTH');
    expect(input.extractedPostcode).toBe('2285');
  });

  /*
   * Builders print an unbuilt house's street number in brackets, and "(#10)
   * Broadmeadow way" became the job's address line (Matthew, 16 Dec). The
   * number is kept; the brackets and hash are not.
   */
  it('reads "(#10) Broadmeadow way" as the street address "10 Broadmeadow way"', async () => {
    const { input } = await adaptExtraction(extraction(DOMAINE), context);

    expect(input.extractedSiteAddress).toBe('10 Broadmeadow way');
    const address = input.fields.find((field) => field.key === 'siteAddress');
    expect(address?.value).toMatch(/^10 Broadmeadow way/);
  });

  it('leaves an address with no bracketed number exactly as read', async () => {
    const { input } = await adaptExtraction(extraction(WISDOM), context);

    expect(input.extractedSiteAddress).toBe('Somervaille Dr');
  });

  it('does not keep a postcode that is not four digits', async () => {
    const { input } = await adaptExtraction(
      extraction({ ...DOMAINE, postcode: 'NSW' }),
      context,
    );

    expect(input.extractedPostcode).toBeNull();
  });
});

/* ── The figures that decide the price ────────────────────────────────────── */

describe('reading the values that price a job', () => {
  it('keeps the stated area to the cent-equivalent — 823.41 m², not 823', async () => {
    const { input } = await adaptExtraction(extraction(DOMAINE), context);
    expect(input.extractedAreaM2).toBe(823.41);
  });

  it('strips units the model leaves on a number', async () => {
    const { input } = await adaptExtraction(
      extraction({ ...DOMAINE, area_m2: '823.41 m2' }),
      context,
    );
    expect(input.extractedAreaM2).toBe(823.41);
  });

  /*
   * ⚠️ Regression. Stripping every non-digit rather than removing the unit first
   * kept the "2" out of "m2": a round "1000 m2" became 10002.
   *
   * A tenfold error on the figure that prices the job AND weights the tip-off
   * apportionment, which ends up on an EPA diversion certificate with the
   * customer's name on it. Nothing about it would have looked wrong.
   */
  it('never glues the unit’s own digit onto the quantity', async () => {
    const cases: Array<[string, number]> = [
      ['1000 m2', 1000],
      ['1000m2', 1000],
      ['500 M2', 500],
      ['823.41 sqm', 823.41],
      ['1,120 m2', 1120],
    ];

    for (const [raw, expected] of cases) {
      const { input } = await adaptExtraction(
        extraction({ ...DOMAINE, area_m2: raw }),
        context,
      );
      expect(input.extractedAreaM2, `"${raw}"`).toBe(expected);
    }
  });

  it('reads "2.00 Each" without taking a digit from the unit', async () => {
    const { input } = await adaptExtraction(
      extraction({ ...DOMAINE, bag_allowance: '2.00 Each' }),
      context,
    );
    expect(input.extractedBagAllowance).toBe(2);
  });

  it('reads a bag allowance of "2.00 Each" as two bags', async () => {
    const { input } = await adaptExtraction(extraction(DOMAINE), context);
    expect(input.extractedBagAllowance).toBe(2);
  });

  /*
   * ⚠️ The single most valuable assertion in this file.
   *
   * Matt, 31:04: *"we're on a fixed price with them. So they don't actually give
   * us square metres."* Null is the correct reading; zero would price the job at
   * the call-out fee AND drop the stop out of the m²-weighted tip-off split,
   * handing its share of recovered tonnage to everyone else on the run.
   */
  it('leaves the area NULL on a fixed-price order rather than zero', async () => {
    const { input } = await adaptExtraction(extraction(WISDOM), context);
    expect(input.extractedAreaM2).toBeNull();
  });

  /*
   * Absent and CORRECT. The field is still listed so the reviewer sees the
   * blank against the document rather than the row vanishing — which is what
   * tells them the order genuinely carries no area.
   */
  it('still lists the area field when the order carries no area', async () => {
    const { input } = await adaptExtraction(extraction(WISDOM), context);
    const area = input.fields.find((field) => field.key === 'areaM2');

    expect(area).toBeDefined();
    expect(area?.value).toBeNull();
  });

  it('strips a currency symbol and thousands separator from money', async () => {
    const { input } = await adaptExtraction(
      extraction({ ...DOMAINE, amount_ex_gst: '$1,474.68' }),
      context,
    );
    expect(input.amountExGst).toBe('1474.68');
  });

  it('refuses money it cannot parse rather than storing nonsense', async () => {
    const { input } = await adaptExtraction(
      extraction({ ...DOMAINE, amount_ex_gst: 'see attached' }),
      context,
    );
    expect(input.amountExGst).toBeNull();
  });

  it('reads "N/A" as absent, so the office never sees a supervisor called N/A', async () => {
    const { input } = await adaptExtraction(
      extraction({ ...DOMAINE, supervisor_name: 'N/A' }),
      context,
    );
    expect(input.extractedSupervisorName).toBeNull();
  });
});

/* ── Account matching ─────────────────────────────────────────────────────── */

describe('deciding which customer an order belongs to', () => {
  it('matches on the sender domain when exactly one account fits', async () => {
    accounts = [{ id: 'acc1', name: 'Domaine Homes', code: 'DOM001' }];

    const { input, diagnostics } = await adaptExtraction(extraction(DOMAINE), context);

    expect(diagnostics.matchedBy).toBe('email-domain');
    expect(input.suggestedAccountId).toBe('acc1');
  });

  it('splits a run-together domain into words the name index can match', async () => {
    accounts = [{ id: 'acc1', name: 'Domaine Homes', code: 'DOM001' }];
    await adaptExtraction(extraction(DOMAINE), context);

    // `domainehomes.com.au` has to become "domaine homes" or it matches nothing.
    expect(lastAccountQuery).toBe('domaine homes');
  });

  /*
   * ⚠️ Both sample orders print "PLASTA GO" as the vendor, in a labelled field
   * near the top. An account match that trusted the document without excluding
   * our own domains would match every purchase order to whichever account looks
   * most like PlastaGo.
   */
  it('never matches on our own domain, even with an account that would fit', async () => {
    accounts = [{ id: 'us', name: 'PlastaGo', code: 'PGO001' }];

    const { input, diagnostics } = await adaptExtraction(
      extraction({ ...DOMAINE, builder_name: 'Plasta-Go Pty Ltd' }, {
        email: 'accounts@plastago.com.au',
      }),
      context,
    );

    expect(diagnostics.matchedBy).not.toBe('email-domain');
    expect(input.suggestedAccountId).toBe('us');
    // It fell through to the document name, which is the weaker signal. A human
    // confirms either way — nothing in this queue is applied without one.
    expect(input.accountCandidates[0]?.label).toBe('PlastaGo');
  });

  it('ignores a public mailbox domain and falls back to the document', async () => {
    accounts = [{ id: 'acc1', name: 'Wisdom Homes', code: 'WIS001' }];

    const { diagnostics } = await adaptExtraction(
      extraction(WISDOM, { email: 'bob@gmail.com' }),
      context,
    );

    expect(diagnostics.matchedBy).toBe('document-name');
  });

  it('strips legal noise so "Domaine Homes (NSW) Pty Ltd" matches "Domaine Homes"', async () => {
    accounts = [{ id: 'acc1', name: 'Domaine Homes', code: 'DOM001' }];

    await adaptExtraction(extraction(DOMAINE, { email: 'bob@gmail.com' }), context);

    expect(lastAccountQuery).toBe('domaine homes');
  });

  /*
   * Two candidates that BOTH carry every word is not an answer. `resolveReason`
   * turns this into `ambiguous-account` — two genuine Domaine accounts is a
   * question only the reviewer can settle.
   */
  it('suggests nothing when several accounts genuinely fit, but carries the candidates', async () => {
    accounts = [
      { id: 'acc1', name: 'Domaine Homes', code: 'DOM001' },
      { id: 'acc2', name: 'Domaine Homes QLD', code: 'DOM002' },
    ];

    const { input } = await adaptExtraction(extraction(DOMAINE), context);

    expect(input.suggestedAccountId).toBeNull();
    expect(input.accountCandidates).toHaveLength(2);
  });

  /*
   * ⚠️ The other side of the same rule, seen on the first real email. A search
   * for "domaine homes" also returns every other "… Homes" account; only one
   * carries "domaine". "Domain" and "Domaine" are different builders — so the
   * one that agrees IS the answer, and it arrives alone so the service does not
   * call it ambiguous.
   */
  it('picks the one account that carries every word, out of several "Homes" hits', async () => {
    accounts = [
      { id: 'acc1', name: 'Domaine Homes (NSW) Pty Ltd', code: 'DOM001' },
      { id: 'acc2', name: 'Domain Homes', code: 'DMN001' },
      { id: 'acc3', name: 'Westbrook Homes Pty Ltd', code: 'PWB001' },
    ];

    const byDomain = await adaptExtraction(extraction(DOMAINE), context);
    expect(byDomain.input.suggestedAccountId).toBe('acc1');
    expect(byDomain.input.accountCandidates).toEqual([
      { id: 'acc1', label: 'Domaine Homes (NSW) Pty Ltd', detail: 'DOM001' },
    ]);
    expect(byDomain.diagnostics.matchedBy).toBe('email-domain');

    const byName = await adaptExtraction(
      extraction(DOMAINE, { email: 'bob@gmail.com' }),
      context,
    );
    expect(byName.input.suggestedAccountId).toBe('acc1');
    expect(byName.diagnostics.matchedBy).toBe('document-name');
  });

  /*
   * The name is KEPT even though nothing matched. It is what the reviewer
   * reads off the document to find the right account by hand, and the reason
   * on the row already says no account matched.
   */
  it('keeps the builder name when nothing matched, so a human can place it', async () => {
    accounts = [];

    const { input, diagnostics } = await adaptExtraction(extraction(DOMAINE), context);
    const builder = input.fields.find((field) => field.key === 'accountName');

    expect(builder?.value).toBe('Domaine Homes (NSW) Pty Ltd');
    expect(input.suggestedAccountId).toBeNull();
    expect(diagnostics.matchedBy).toBe('none');
  });

  /*
   * ⚠️ The bug these three exist for, seen on a real order.
   *
   * A Domaine Homes PO matched "Hunter Valley Homes Pty Ltd" — the only account
   * in the book carrying the word "Homes" — and because it was the ONLY hit it
   * was treated as an identification and pre-filled into the reviewer's form.
   * Two such accounts would have been caught by the ambiguous branch above, so
   * the failure needs a short account book, which is exactly when nobody is
   * looking for it.
   */
  it('does not identify an account that shares only a generic word', async () => {
    accounts = [{ id: 'hvh', name: 'Hunter Valley Homes Pty Ltd', code: 'HUN001' }];

    const { input, diagnostics } = await adaptExtraction(
      extraction(DOMAINE, { email: 'bob@gmail.com' }),
      context,
    );

    expect(input.suggestedAccountId).toBeNull();
    expect(diagnostics.matchedBy).toBe('none');
  });

  /*
   * Demoted, not discarded. A near miss is the most useful thing to put in
   * front of somebody who has to choose an account by hand — and it is the
   * right answer when a builder trades under a shortened name.
   */
  it('still offers the near miss as a candidate to choose from', async () => {
    accounts = [{ id: 'hvh', name: 'Hunter Valley Homes Pty Ltd', code: 'HUN001' }];

    const { input } = await adaptExtraction(
      extraction(DOMAINE, { email: 'bob@gmail.com' }),
      context,
    );

    expect(input.accountCandidates).toHaveLength(1);
    expect(input.accountCandidates[0]?.label).toBe('Hunter Valley Homes Pty Ltd');
  });

  /* The check must not break the case it was built around. */
  it('still identifies when every word on the page is in the account name', async () => {
    accounts = [{ id: 'acc1', name: 'Domaine Homes Pty Ltd', code: 'DOM001' }];

    const { input, diagnostics } = await adaptExtraction(
      extraction(DOMAINE, { email: 'bob@gmail.com' }),
      context,
    );

    expect(diagnostics.matchedBy).toBe('document-name');
    expect(input.suggestedAccountId).toBe('acc1');
  });
});

/* ── Suburb and zone ──────────────────────────────────────────────────────── */

describe('resolving the site to a serviceable suburb', () => {
  it('resolves a known suburb by its postcode', async () => {
    const { diagnostics } = await adaptExtraction(extraction(WISDOM), context);

    expect(diagnostics.suburbResolved).toBe(true);
    expect(diagnostics.zone).toBe('Sydney');
  });

  /*
   * ⚠️ The Domaine order is for EDGEWORTH 2285, which is not in the seeded
   * places table — Newcastle holds only Fletcher, Thornton and Medowie. A suburb
   * absent from that table means "we do not go there" (`place.model.ts`), so
   * this order can be confirmed and then never booked. The reviewer has to be
   * warned, which is why it drives the address field's score.
   */
  it('refuses to resolve a suburb PlastaGo does not service', async () => {
    const { input, diagnostics } = await adaptExtraction(extraction(DOMAINE), context);

    expect(diagnostics.suburbResolved).toBe(false);
    expect(diagnostics.zone).toBeNull();

    // The address is still shown, unresolved, for the reviewer to correct.
    const address = input.fields.find((field) => field.key === 'siteAddress');
    expect(address?.value?.toLowerCase()).toContain('edgeworth');
  });

  it('never falls back to a nearby suburb when the name does not match exactly', async () => {
    places = [
      { id: 'oran-park', suburb: 'Oran Park', postcode: '2570', zoneId: ZONE.sydney, zoneLabel: 'Sydney', label: 'Oran Park NSW 2570' },
      { id: 'marsden-park', suburb: 'Marsden Park', postcode: '2765', zoneId: ZONE.sydney, zoneLabel: 'Sydney', label: 'Marsden Park NSW 2765' },
    ];

    const { diagnostics } = await adaptExtraction(
      extraction({ ...WISDOM, suburb: 'Park', postcode: '9999' }),
      context,
    );

    // "Park" matches both by contains. Picking either would be a coin toss on a
    // value that decides the price.
    expect(diagnostics.suburbResolved).toBe(false);
  });

  it('uses the suburb name to break a tie when a postcode covers several', async () => {
    places = [
      CATHERINE_FIELD,
      { id: 'gregory-hills', suburb: 'Gregory Hills', postcode: '2557', zoneId: ZONE.sydney, zoneLabel: 'Sydney', label: 'Gregory Hills NSW 2557' },
    ];

    const { diagnostics } = await adaptExtraction(extraction(WISDOM), context);

    expect(diagnostics.suburbResolved).toBe(true);
    expect(diagnostics.zone).toBe('Sydney');
  });
});

/* ── Dates and phone numbers ──────────────────────────────────────────────── */

describe('reading Australian formats', () => {
  it('reads 22/07/2026 as 22 July, not 7 February', async () => {
    const { input } = await adaptExtraction(extraction(WISDOM), context);
    const date = input.fields.find((field) => field.key === 'issuedOn');

    expect(date?.value).toBe('2026-07-22');
  });

  it('accepts the ISO form the template asks for', async () => {
    const { input } = await adaptExtraction(
      extraction({ ...WISDOM, order_date: '2026-07-22' }),
      context,
    );

    expect(input.fields.find((field) => field.key === 'issuedOn')?.value).toBe('2026-07-22');
  });

  it('normalises a supervisor mobile to 04xx xxx xxx', async () => {
    const { input } = await adaptExtraction(
      extraction({ ...DOMAINE, supervisor_mobile: '+61427821430' }),
      context,
    );

    expect(input.extractedSupervisorMobile).toBe('0427 821 430');
  });

  /*
   * Kept rather than discarded: a blank field hides that the model read
   * something, and the reviewer is looking at the document. A landline where a
   * mobile belongs is exactly what they are there to catch — and now they can
   * correct it in place.
   */
  it('keeps a malformed number rather than dropping it', async () => {
    const { input } = await adaptExtraction(
      extraction({ ...DOMAINE, supervisor_mobile: '1300 855 775' }),
      context,
    );

    expect(input.extractedSupervisorMobile).toBe('1300 855 775');
    expect(input.fields.find((field) => field.key === 'siteSupervisorMobile')?.value).toBe(
      '1300 855 775',
    );
  });
});

/*
 * ⚠️ The "confidence the queue sorts by" block was deleted with the scores.
 *
 * It asserted that a missing PO number drove the document score to zero and
 * that an unserviceable suburb kept it below the auto-accept line. Neither
 * number exists now: the score reported the model’s opinion of itself, and a
 * high one invited confirming an order without opening the document. What the
 * block was really protecting — that a missing number and an unserviceable
 * suburb both reach a human — is covered above and by `resolveReason`, and
 * every extraction reaches one regardless.
 */
/* ── The original document ───────────────────────────────────────────────── */

describe('the stored original', () => {
  it('copies the PDF into our own storage rather than linking the vendor', async () => {
    const { input, diagnostics } = await adaptExtraction(extraction(DOMAINE), context);

    expect(diagnostics.storedOriginal).toBe(true);
    expect(stored).toHaveLength(1);
    expect(input.storageKey).toContain('purchase-orders/');
  });

  /*
   * An extraction with no attached PDF is still worth reviewing — every field is
   * there and the reviewer can open the original email. Dropping the row would
   * lose a real purchase order because a download timed out.
   */
  it('still queues the row when the download fails', async () => {
    downloadFails = true;

    const { input, diagnostics } = await adaptExtraction(extraction(DOMAINE), context);

    expect(diagnostics.storedOriginal).toBe(false);
    expect(input.storageKey).toBeNull();
    expect(input.poNumber).toBe('79904106/082');
  });
});

/* ── What the adapter must never decide ───────────────────────────────────── */

describe('the boundaries this file does not cross', () => {
  /*
   * A purchase order arrives three to four months before the work (Matt,
   * 28:40), so there is no job to attach it to. Suggesting one would mean
   * guessing which future pickup a builder had in mind.
   */
  it('never suggests a job', async () => {
    const { input } = await adaptExtraction(extraction(DOMAINE), context);

    expect(input.suggestedJobId).toBeNull();
    expect(input.jobCandidates).toEqual([]);
  });

  it('keeps the purchase-order number exactly as printed, dots and slashes intact', async () => {
    const domaine = await adaptExtraction(extraction(DOMAINE), context);
    const wisdom = await adaptExtraction(extraction(WISDOM), context);

    expect(domaine.input.poNumber).toBe('79904106/082');
    expect(wisdom.input.poNumber).toBe('208918.321.01');
  });
});
