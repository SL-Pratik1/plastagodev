import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AccountModel } from '../src/domains/accounts/account.model.js';
import { accountRepository } from '../src/domains/accounts/account.repository.js';
import { XeroConnectionModel, XeroContactLinkModel } from '../src/domains/xero/xero.model.js';
import { xeroRepository } from '../src/domains/xero/xero.repository.js';

/**
 * Customer ↔ Xero contact links (27 Nov) against a real Mongo — skips where
 * there is none. A fake cannot show that the unique index really holds one link
 * per customer, that an exact-name match never overwrites a pick, or that the
 * Customers grid's filter and the banner count the same customers.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_xero_link_test';

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    reachable = true;
    await XeroContactLinkModel.createIndexes();
  } catch {
    reachable = false;
  }
});

afterAll(async () => {
  if (reachable) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

const TENANT = 'tenant-plastago';
const WESTERN_STAR = '5b96e86b-418e-48e8-8949-308c14aec278';
const KEYSTONE_CONTACT = '7c11a2b3-0000-4000-8000-00000000c002';

let montana = '';
let keystone = '';
let atlas = '';

async function account(code: string, name: string, status = 'active'): Promise<string> {
  const inserted = await AccountModel.collection.insertOne({
    code,
    name,
    accountType: 'builder',
    brandId: new mongoose.Types.ObjectId(),
    rateCardId: new mongoose.Types.ObjectId(),
    poPolicy: 'not-required',
    captureMode: 'area-only',
    status,
    abn: '12345678901',
    paymentTermsDays: 7,
    primaryZoneId: new mongoose.Types.ObjectId(),
  });
  return inserted.insertedId.toHexString();
}

async function connect(tenantId = TENANT): Promise<void> {
  await XeroConnectionModel.collection.insertOne({
    _id: 'singleton' as unknown as mongoose.Types.ObjectId,
    tenantId,
    tenantName: 'PlastaGo Pty Ltd',
    status: 'connected',
  });
}

function link(accountId: string, contactId: string, contactName: string) {
  return {
    accountId,
    contactId,
    contactName,
    tenantId: TENANT,
    tenantName: 'PlastaGo Pty Ltd',
    userId: new mongoose.Types.ObjectId().toHexString(),
    name: 'Ruby Office',
  };
}

const OFFICE_SCOPE = { accountId: null };
const PAGE = { page: 1, pageSize: 50 };

beforeEach(async ({ skip }) => {
  if (!reachable) skip();
  await Promise.all([
    AccountModel.collection.deleteMany({}),
    XeroContactLinkModel.collection.deleteMany({}),
    XeroConnectionModel.collection.deleteMany({}),
  ]);
  montana = await account('MON001', 'Montana Homes');
  keystone = await account('KEY001', 'Keystone Builders');
  atlas = await account('ATL001', 'Atlas Construct');
  await account('DOR001', 'Dormant Pty Ltd', 'inactive');
  await connect();
});

describe('one link per customer', () => {
  it('a change replaces the link rather than adding a second', async () => {
    await xeroRepository.saveContactLink(link(montana, KEYSTONE_CONTACT, 'Keystone Builders'));
    await xeroRepository.saveContactLink(
      link(montana, WESTERN_STAR, 'Western Star Civil and Construction'),
    );

    const rows = await XeroContactLinkModel.find({}).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.contactId).toBe(WESTERN_STAR);
  });

  it('the unique index refuses a second row for the same customer', async () => {
    await xeroRepository.saveContactLink(link(montana, WESTERN_STAR, 'Western Star'));
    await expect(
      XeroContactLinkModel.collection.insertOne({
        accountId: new mongoose.Types.ObjectId(montana),
        contactId: KEYSTONE_CONTACT,
      }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('an exact-name match never overwrites a contact somebody picked', async () => {
    await xeroRepository.saveContactLink(link(montana, WESTERN_STAR, 'Western Star'));
    await xeroRepository.autoLinkContact({
      accountId: montana,
      contactId: KEYSTONE_CONTACT,
      contactName: 'Montana Homes',
      tenantId: TENANT,
      tenantName: 'PlastaGo Pty Ltd',
    });

    const stored = await xeroRepository.findContactLink(montana);
    expect(stored).toMatchObject({ contactId: WESTERN_STAR, source: 'manual' });
  });

  it('two pushes racing to auto-link the same customer leave one link and no error', async () => {
    const input = {
      accountId: keystone,
      contactId: KEYSTONE_CONTACT,
      contactName: 'Keystone Builders',
      tenantId: TENANT,
      tenantName: 'PlastaGo Pty Ltd',
    };
    await Promise.all([
      xeroRepository.autoLinkContact(input),
      xeroRepository.autoLinkContact(input),
    ]);

    const rows = await XeroContactLinkModel.find({}).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'auto-name', linkedByName: null });
  });

  it('a problem is only stamped on the contact the push read', async () => {
    await xeroRepository.saveContactLink(link(montana, WESTERN_STAR, 'Western Star'));
    await xeroRepository.markLinkProblem(montana, KEYSTONE_CONTACT, 'stale push');
    expect((await xeroRepository.findContactLink(montana))?.problem).toBeNull();

    await xeroRepository.markLinkProblem(
      montana,
      WESTERN_STAR,
      '“Western Star” is archived in Xero.',
    );
    expect((await xeroRepository.findContactLink(montana))?.problem).toMatch(/archived/);

    await xeroRepository.confirmContactLink(montana, WESTERN_STAR, 'Western Star Pty Ltd');
    expect(await xeroRepository.findContactLink(montana)).toMatchObject({
      problem: null,
      contactName: 'Western Star Pty Ltd',
    });
  });

  it('unlink removes the row and reports whether there was one', async () => {
    await xeroRepository.saveContactLink(link(montana, WESTERN_STAR, 'Western Star'));
    expect(await xeroRepository.deleteContactLink(montana)).toBe(true);
    expect(await xeroRepository.deleteContactLink(montana)).toBe(false);
  });
});

describe('the Customers grid, its filter and the banner agree', () => {
  beforeEach(async () => {
    // Montana linked; Keystone linked but archived in Xero; Atlas linked in old books.
    await xeroRepository.saveContactLink(link(montana, WESTERN_STAR, 'Western Star'));
    await xeroRepository.saveContactLink(link(keystone, KEYSTONE_CONTACT, 'Keystone Builders'));
    await xeroRepository.markLinkProblem(keystone, KEYSTONE_CONTACT, 'archived');
    await xeroRepository.saveContactLink({
      ...link(atlas, WESTERN_STAR, 'Western Star'),
      tenantId: 'tenant-old',
    });
  });

  it('labels every row', async () => {
    const result = await accountRepository.list(PAGE, OFFICE_SCOPE);
    const byCode = Object.fromEntries(result.data.map((row) => [row.code, row.xeroLink]));
    expect(byCode).toEqual({
      MON001: 'linked',
      KEY001: 'needs-relink',
      ATL001: 'needs-relink',
      DOR001: 'not-linked',
    });
  });

  it('filters by each state, with totals to match', async () => {
    const codes = async (xeroLink: 'linked' | 'not-linked' | 'needs-relink') => {
      const result = await accountRepository.list({ ...PAGE, xeroLink }, OFFICE_SCOPE);
      return { codes: result.data.map((row) => row.code).sort(), total: result.meta.total };
    };

    expect(await codes('linked')).toEqual({ codes: ['MON001'], total: 1 });
    expect(await codes('needs-relink')).toEqual({ codes: ['ATL001', 'KEY001'], total: 2 });
    expect(await codes('not-linked')).toEqual({ codes: ['DOR001'], total: 1 });
  });

  it('combines with the other facets', async () => {
    const result = await accountRepository.list(
      { ...PAGE, xeroLink: 'not-linked', status: 'active' },
      OFFICE_SCOPE,
    );
    expect(result.data).toEqual([]);
  });

  it('counts only ACTIVE customers for the banner', async () => {
    expect(await xeroRepository.linkSummary()).toEqual({ active: 3, notLinked: 0, needsRelink: 2 });
  });

  it('with nothing connected, a link cannot be judged against an organisation — it counts as linked', async () => {
    await XeroConnectionModel.collection.deleteMany({});
    const states = await xeroRepository.linkStatesFor([atlas]);
    expect(states.get(atlas)).toBe('linked');
  });

  it('names the customers sharing a contact, in this organisation only', async () => {
    const shared = await xeroRepository.customersLinkedTo(TENANT, [WESTERN_STAR, KEYSTONE_CONTACT]);
    expect(shared.get(WESTERN_STAR)?.map((row) => row.code)).toEqual(['MON001']);
    expect(shared.get(KEYSTONE_CONTACT)?.map((row) => row.code)).toEqual(['KEY001']);
  });

  it('never tells a customer-role caller, and ignores the facet for them', async () => {
    const scope = { accountId: montana };
    const result = await accountRepository.list({ ...PAGE, xeroLink: 'not-linked' }, scope);
    expect(result.data.map((row) => [row.code, row.xeroLink])).toEqual([['MON001', null]]);
  });
});
