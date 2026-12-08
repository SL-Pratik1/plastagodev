import mongoose from 'mongoose';
import type { ContactDraft, Role } from '@plastago/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { accountRepository } from '../src/domains/accounts/account.repository.js';
import { accountService } from '../src/domains/accounts/account.service.js';
import { AccountModel, ContactModel } from '../src/domains/accounts/account.model.js';
import { ZONE } from './helpers/fake-settings.js';

/**
 * A customer's contacts (Matt, 7 Dec: *"invoices to accounts contacts, pickup
 * emails to site contacts, with editable recipients"*).
 *
 * Against a real Mongo, because the rules that matter live in the queries: a
 * contact read through another customer's id, the ticks of a row stored before
 * they existed, and a channel switch that must survive an unrelated edit.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_account_contacts_test';

let reachable = false;
let codeNumber = 0;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    reachable = true;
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

beforeEach(async () => {
  if (!reachable) return;
  await AccountModel.deleteMany({});
  await ContactModel.deleteMany({});
});

const OFFICE = {
  userId: 'u1',
  name: 'Renee Boyle',
  roles: ['office-staff'] as Role[],
  accountId: null,
};

async function createCustomer(): Promise<string> {
  codeNumber += 1;
  const created = await accountRepository.create({
    code: `CON${String(codeNumber).padStart(3, '0')}`,
    name: 'Clarendon Homes Pty Ltd',
    accountType: 'builder',
    brandId: new mongoose.Types.ObjectId().toHexString(),
    rateCardId: new mongoose.Types.ObjectId().toHexString(),
    poPolicy: 'not-required',
    captureMode: 'area-and-weight',
    abn: '12345678901',
    paymentTermsDays: 30,
    primaryZoneId: ZONE.sydney,
    notes: '',
    contact: { name: 'Angela Fitzgerald', email: 'ap@clarendon.com.au' },
    receivesCertificates: false,
    certificateDelivery: 'email',
    certificateEmails: [],
    certificateType: 'm2-and-kg',
    termsRequired: false,
  });
  return created.id;
}

function draft(over: Partial<ContactDraft> = {}): ContactDraft {
  return {
    name: 'Dave Smith',
    email: 'dave@clarendon.com.au',
    mobile: '0412 345 678',
    receivesInvoices: false,
    receivesPickupEmails: true,
    ...over,
  };
}

describe('a customer’s contacts', () => {
  it('starts with the creation contact, ticked for invoices only', async ({ skip }) => {
    if (!reachable) skip();
    const id = await createCustomer();

    const contacts = await accountRepository.contactsOf(id);

    expect(contacts).toEqual([
      expect.objectContaining({
        name: 'Angela Fitzgerald',
        email: 'ap@clarendon.com.au',
        receivesInvoices: true,
        receivesPickupEmails: false,
        notifyByEmail: true,
      }),
    ]);
  });

  it('adds several, with a normalised mobile and lowercased email', async ({ skip }) => {
    if (!reachable) skip();
    const id = await createCustomer();

    await accountService.addContact(id, draft({ email: 'Dave@Clarendon.com.au' }), OFFICE);
    const contacts = await accountService.addContact(
      id,
      draft({
        name: 'Second AP',
        email: 'ap2@clarendon.com.au',
        mobile: '',
        receivesInvoices: true,
        receivesPickupEmails: false,
      }),
      OFFICE,
    );

    expect(
      contacts.map((contact) => [
        contact.name,
        contact.receivesInvoices,
        contact.receivesPickupEmails,
      ]),
    ).toEqual([
      ['Angela Fitzgerald', true, false],
      ['Dave Smith', false, true],
      ['Second AP', true, false],
    ]);
    const dave = contacts.find((contact) => contact.name === 'Dave Smith');
    expect(dave).toMatchObject({
      email: 'dave@clarendon.com.au',
      mobile: '0412345678',
      notifyByEmail: true,
      notifyBySms: true,
    });
  });

  it('refuses the same email or mobile twice on one customer, naming who has it', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const id = await createCustomer();
    await accountService.addContact(id, draft(), OFFICE);

    await expect(
      accountService.addContact(
        id,
        draft({ name: 'Copy', email: 'AP@clarendon.com.au', mobile: '' }),
        OFFICE,
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('Angela Fitzgerald'),
      issues: [{ path: 'email', message: expect.any(String) }],
    });
    await expect(
      accountService.addContact(
        id,
        draft({ name: 'Copy', email: '', mobile: '+61412345678', receivesPickupEmails: false }),
        OFFICE,
      ),
    ).rejects.toMatchObject({
      status: 409,
      issues: [{ path: 'mobile', message: expect.any(String) }],
    });
  });

  it('lets a contact keep its own email on an edit', async ({ skip }) => {
    if (!reachable) skip();
    const id = await createCustomer();
    const [angela] = await accountRepository.contactsOf(id);

    const contacts = await accountService.updateContact(
      id,
      angela!.id,
      draft({
        name: 'Angela F',
        email: 'ap@clarendon.com.au',
        mobile: '',
        receivesInvoices: true,
        receivesPickupEmails: true,
      }),
      OFFICE,
    );

    expect(contacts[0]).toMatchObject({
      name: 'Angela F',
      receivesInvoices: true,
      receivesPickupEmails: true,
    });
  });

  /*
   * ⚠️ The customer switched email off in the portal; the office fixing the
   * mobile must not switch it back on. A changed email does turn it on.
   */
  it('moves a channel switch only when its own address changes', async ({ skip }) => {
    if (!reachable) skip();
    const id = await createCustomer();
    const [added] = (await accountService.addContact(id, draft(), OFFICE)).filter(
      (c) => c.name === 'Dave Smith',
    );
    await ContactModel.updateOne({ _id: added!.id }, { $set: { notifyByEmail: false } });

    let contacts = await accountService.updateContact(
      id,
      added!.id,
      draft({ mobile: '0499 888 777' }),
      OFFICE,
    );
    expect(contacts.find((c) => c.id === added!.id)).toMatchObject({
      notifyByEmail: false,
      notifyBySms: true,
    });

    contacts = await accountService.updateContact(
      id,
      added!.id,
      draft({ email: 'new@clarendon.com.au', mobile: '0499888777' }),
      OFFICE,
    );
    expect(contacts.find((c) => c.id === added!.id)).toMatchObject({ notifyByEmail: true });
  });

  it('removes one, and refuses another customer’s contact as not found', async ({ skip }) => {
    if (!reachable) skip();
    const mine = await createCustomer();
    const theirs = await createCustomer();
    const [theirContact] = await accountRepository.contactsOf(theirs);

    await expect(
      accountService.removeContact(mine, theirContact!.id, OFFICE),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      accountService.updateContact(mine, theirContact!.id, draft(), OFFICE),
    ).rejects.toMatchObject({ status: 404 });

    const left = await accountService.removeContact(theirs, theirContact!.id, OFFICE);
    expect(left).toEqual([]);
  });

  it('refuses anyone but the three office roles', async ({ skip }) => {
    if (!reachable) skip();
    const id = await createCustomer();

    for (const role of [
      'allocator',
      'customer-administrator',
      'customer-site-supervisor',
      'driver',
    ] as Role[]) {
      await expect(
        accountService.addContact(id, draft(), {
          ...OFFICE,
          roles: [role],
          accountId: role.startsWith('customer') ? id : null,
        }),
      ).rejects.toMatchObject({ status: 403 });
    }
    expect(await accountRepository.contactsOf(id)).toHaveLength(1);
  });

  it('answers 404 for a customer that does not exist', async ({ skip }) => {
    if (!reachable) skip();

    await expect(
      accountService.addContact(new mongoose.Types.ObjectId().toHexString(), draft(), OFFICE),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('stops at 20 contacts', async ({ skip }) => {
    if (!reachable) skip();
    const id = await createCustomer();
    for (let n = 1; n < 20; n += 1) {
      await accountService.addContact(
        id,
        draft({ name: `P${String(n)}`, email: `p${String(n)}@x.com.au`, mobile: '' }),
        OFFICE,
      );
    }

    await expect(
      accountService.addContact(
        id,
        draft({ name: 'One too many', email: 'p20@x.com.au', mobile: '' }),
        OFFICE,
      ),
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining('up to 20') });
  });
});

/* A row stored before the ticks existed reads them from its role — no migration. */
describe('contacts stored before 8 Dec', () => {
  it('reads "accounts" as Invoices and "site" as Pickup emails', async ({ skip }) => {
    if (!reachable) skip();
    const id = await createCustomer();
    await ContactModel.deleteMany({});
    await ContactModel.collection.insertMany([
      {
        accountId: new mongoose.Types.ObjectId(id),
        name: 'Old AP',
        role: 'accounts',
        email: 'oldap@x.com.au',
        mobile: null,
        notifyByEmail: true,
        notifyBySms: false,
      },
      {
        accountId: new mongoose.Types.ObjectId(id),
        name: 'Old Site',
        role: 'site',
        email: null,
        mobile: '0412000111',
        notifyByEmail: false,
        notifyBySms: true,
      },
      {
        accountId: new mongoose.Types.ObjectId(id),
        name: 'Old ESG',
        role: 'sustainability',
        email: 'esg@x.com.au',
        mobile: null,
        notifyByEmail: true,
        notifyBySms: false,
      },
    ]);

    const contacts = await accountRepository.contactsOf(id);

    expect(
      contacts.map((contact) => [
        contact.name,
        contact.receivesInvoices,
        contact.receivesPickupEmails,
      ]),
    ).toEqual([
      ['Old AP', true, false],
      ['Old ESG', false, false],
      ['Old Site', false, true],
    ]);
  });
});

describe('the contact form’s rules', async () => {
  const { ContactDraftSchema } = await import('@plastago/shared');

  it('needs an email or a mobile, and an email for either tick', () => {
    const none = ContactDraftSchema.safeParse(draft({ email: '', mobile: '' }));
    expect(none.success).toBe(false);
    expect(none.error?.issues[0]?.message).toBe('Add an email or a mobile');

    const tickedNoEmail = ContactDraftSchema.safeParse(
      draft({ email: '', receivesPickupEmails: true }),
    );
    expect(tickedNoEmail.error?.issues[0]?.message).toContain('Add an email');

    expect(
      ContactDraftSchema.safeParse(draft({ email: '', receivesPickupEmails: false })).success,
    ).toBe(true);
  });

  it('refuses a bad email or mobile with a message for the field', () => {
    const bad = ContactDraftSchema.safeParse(draft({ email: 'dave@', mobile: '12345' }));
    expect(bad.error?.issues.map((issue) => issue.path[0])).toEqual(['email', 'mobile']);
  });
});
