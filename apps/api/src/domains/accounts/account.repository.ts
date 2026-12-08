import type {
  Account,
  AccountListItem,
  AccountStatus,
  AccountType,
  BrandId,
  CaptureMode,
  CertificateDelivery,
  CertificateType,
  Contact,
  ContactRole,
  PageMeta,
  PoPolicy,
  RateCardId,
  TermsSignatureSummary,
  XeroLinkState,
  Zone,
} from '@plastago/shared';
import { normaliseMobile } from '@plastago/shared';
import { zoneLabelFor } from '../settings/zone-lookup.js';
import mongoose from 'mongoose';
import { withTransaction } from '../../lib/transaction.js';
import { TermsDocumentModel, TermsSignatureModel } from '../terms/terms.model.js';
import { PickupReportSettingModel } from '../reports/pickup-report-email.model.js';
import { xeroRepository } from '../xero/xero.repository.js';
import { JobModel } from '../jobs/job.model.js';
import { AccountModel, ContactModel } from './account.model.js';

/**
 * Repository layer — the ONLY file in this domain that touches Mongoose
 * (§6A.3 #5).
 *
 * It owns two things besides queries:
 *
 *  1. **The storage ↔ contract translation.** `_id` becomes `id`, `Date`
 *     becomes an ISO string, `Decimal128` becomes a decimal string. No Mongo
 *     type escapes this file, so the service is testable without a database.
 *
 *  2. **Row-level scoping.** A customer-role caller may only ever see their own
 *     account, and that constraint is applied to the QUERY here rather than
 *     filtered afterwards in a controller (§6A.3 #5). A filter someone can
 *     forget to apply is not a boundary.
 */

/**
 * The filter this repository builds.
 *
 * Declared rather than using Mongoose's `FilterQuery`, which v9 no longer
 * exports as a namespace member. Narrow on purpose: every key here is one this
 * file sets, so a typo in a facet name is a compile error rather than a filter
 * that silently matches everything.
 */
interface AccountFilter {
  _id?: mongoose.Types.ObjectId;
  status?: AccountStatus;
  accountType?: AccountType;
  brandId?: mongoose.Types.ObjectId;
  rateCardId?: mongoose.Types.ObjectId;
  poPolicy?: PoPolicy;
  captureMode?: CaptureMode;
  $text?: { $search: string };
  /** Derived constraints that must survive alongside the scope clause. */
  $and?: Array<{ _id: { $in: mongoose.Types.ObjectId[] } | { $nin: mongoose.Types.ObjectId[] } }>;
}

/** Who is asking. Enough to scope a query, and nothing more. */
export interface AccountScope {
  /** Null for office and admin roles — they legitimately see every account. */
  accountId: string | null;
}

export interface ListAccountsQuery {
  page: number;
  pageSize: number;
  sort?: string | undefined;
  q?: string | undefined;
  status?: AccountStatus | undefined;
  accountType?: AccountType | undefined;
  brandId?: BrandId | undefined;
  rateCardId?: RateCardId | undefined;
  poPolicy?: PoPolicy | undefined;
  captureMode?: CaptureMode | undefined;
  /** The Customers grid's "Xero" facet (27 Nov). Office callers only. */
  xeroLink?: XeroLinkState | undefined;
}

export interface CreateAccountInput {
  code: string;
  name: string;
  accountType: AccountType;
  brandId: BrandId;
  rateCardId: RateCardId;
  poPolicy: PoPolicy;
  captureMode: CaptureMode;
  abn: string;
  paymentTermsDays: number;
  primaryZoneId: Zone;
  notes: string;
  contact: { name: string; email: string | null } | null;
  receivesCertificates: boolean;
  certificateDelivery: CertificateDelivery;
  certificateEmails: string[];
  certificateType: CertificateType;
  /** The onboarding tick — see `termsRequired` on the model. */
  termsRequired: boolean;
}

/** A contact as the service hands it over: blanks already turned into null. */
export interface ContactWrite {
  name: string;
  /** Lowercased. */
  email: string | null;
  /** Normalised to `0412345678`. */
  mobile: string | null;
  receivesInvoices: boolean;
  receivesPickupEmails: boolean;
}

/**
 * What the office may correct afterwards.
 *
 * Mirrors `AccountUpdate` in the contract. Held as its own type rather than
 * reusing `CreateAccountInput` because the two are genuinely different sets: a
 * create settles the commercial terms, an edit deliberately cannot touch them.
 */
export interface UpdateAccountInput {
  name: string;
  tradingName: string | null;
  abn: string;
  addressLine: string | null;
  suburb: string | null;
  postcode: string | null;
  certificateEmails: string[];
  /** Left out keeps what is stored. */
  receivesCertificates?: boolean | undefined;
  /** Left out keeps what is stored. */
  certificateDelivery?: CertificateDelivery | undefined;
  /** Left out keeps what is stored. */
  certificateType?: CertificateType | undefined;
  notes: string;
}

/** Shape of a `.lean()` account document. */
interface RawAccount {
  _id: mongoose.Types.ObjectId;
  code: string;
  name: string;
  accountType: AccountType;
  brandId: mongoose.Types.ObjectId;
  /** REFERENCE → `ratecards._id`. Lean reads hand back the ObjectId (since 5 Nov). */
  rateCardId: mongoose.Types.ObjectId;
  poPolicy: PoPolicy;
  captureMode: CaptureMode;
  status: AccountStatus;
  abn: string;
  paymentTermsDays: number;
  primaryZoneId: mongoose.Types.ObjectId;
  invoiceTemplateId: mongoose.Types.ObjectId | null;
  riskAssessmentRequired: boolean;
  /** Absent on accounts written before 7 Dec — read as off. */
  inductionRequired?: boolean;
  /** Absent until the 2 Nov migration has run — read as none. */
  certificateEmails?: string[];
  /** Absent on accounts written before 21 Oct — read as not ticked. */
  receivesCertificates?: boolean;
  /** Absent before 2 Nov — read as emailed, which is what every one was. */
  certificateDelivery?: CertificateDelivery;
  /** Absent before 24 Nov — read as m² and kg, which is what every one got. */
  certificateType?: CertificateType;
  termsRequired?: boolean;
  preferredPickupWindow: string | null;
  tradingName: string | null;
  addressLine: string | null;
  suburb: string | null;
  postcode: string | null;
  detailsCompletedAt: Date | null;
  notes: string;
  /** From `timestamps: true`. Present on every document Mongoose writes. */
  createdAt: Date;
}

export interface RawContact {
  _id: mongoose.Types.ObjectId;
  accountId: mongoose.Types.ObjectId;
  name: string;
  role: ContactRole;
  email: string | null;
  mobile: string | null;
  /** Absent on a row stored before 8 Dec — see `toContact`. */
  receivesInvoices?: boolean;
  receivesPickupEmails?: boolean;
  notifyBySms: boolean;
  notifyByEmail: boolean;
}

/**
 * Sort fields a caller may name.
 *
 * An allow-list, not a pass-through: `sort` arrives from a querystring, and
 * handing an arbitrary string to Mongo lets a caller sort by any field in the
 * document — including ones the projection deliberately withholds.
 */
const SORTABLE: Record<string, string> = {
  name: 'name',
  code: 'code',
  status: 'status',
  accountType: 'accountType',
  createdAt: 'createdAt',
};

export const accountRepository = {
  /**
   * The accounts grid.
   *
   * `openJobCount` and `lastJobAt` come from the jobs collection, one
   * aggregate for the page (`jobStatsFor`). They were placeholders — 0 and
   * null for every customer — from before the jobs domain existed, and the
   * grid said "Open jobs 0" for everybody (1 Dec live QA).
   */
  async list(
    query: ListAccountsQuery,
    scope: AccountScope,
  ): Promise<{ data: AccountListItem[]; meta: PageMeta }> {
    const filter = buildFilter(query, scope);
    const office = scope.accountId === null;

    /*
     * The "Xero" facet (27 Nov), as an id constraint — the link lives in its
     * own collection. Office only: a customer's own link is not theirs to see,
     * so the facet is ignored for them rather than answered.
     */
    if (office && query.xeroLink) {
      const { op, ids } = await xeroRepository.accountIdsInLinkState(query.xeroLink);
      filter.$and = [
        ...(filter.$and ?? []),
        op === '$in' ? { _id: { $in: ids } } : { _id: { $nin: ids } },
      ];
    }

    const sortKey = query.sort?.replace(/^-/, '') ?? '';
    // Typed as the literal union rather than `number`, so the sort object below
    // needs no assertion to satisfy it.
    const direction: 1 | -1 = query.sort?.startsWith('-') ? -1 : 1;
    const sortField = SORTABLE[sortKey];

    /*
     * A text search orders by relevance unless the caller asked otherwise.
     * Falling back to `name` gives a stable, alphabetical grid — Mongo's
     * natural order is not an order anyone can predict.
     */
    const sort: Record<string, 1 | -1 | { $meta: 'textScore' }> = sortField
      ? { [sortField]: direction }
      : query.q
        ? { score: { $meta: 'textScore' } }
        : { name: 1 };

    const projection = query.q && !sortField ? { score: { $meta: 'textScore' } } : {};

    const statSort = JOB_STAT_SORTS.has(sortKey) ? (sortKey as JobStatSort) : null;
    const [rows, total] = statSort
      ? await pageByJobStat(filter, statSort, direction, query.page, query.pageSize)
      : await Promise.all([
          AccountModel.find(filter, projection)
            .sort(sort)
            .skip((query.page - 1) * query.pageSize)
            .limit(query.pageSize)
            .lean<RawAccount[]>(),
          AccountModel.countDocuments(filter),
        ]);

    const ids = rows.map((row) => row._id);
    const [xeroLinks, stats] = await Promise.all([
      office ? xeroRepository.linkStatesFor(ids.map((id) => id.toHexString())) : null,
      jobStatsFor(ids),
    ]);

    return {
      data: rows.map((row) =>
        toListItem(
          row,
          xeroLinks?.get(row._id.toHexString()) ?? (office ? 'not-linked' : null),
          stats.get(row._id.toHexString()),
        ),
      ),
      meta: {
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
      },
    };
  },

  /** One account, with its contacts. Null when it does not exist or is out of scope. */
  async findById(id: string, scope: AccountScope): Promise<Account | null> {
    if (!mongoose.isValidObjectId(id)) return null;
    // Scoping applied to the QUERY: a customer asking for another account's id
    // gets "not found", which is also the correct answer to give them.
    if (scope.accountId !== null && scope.accountId !== id) return null;

    const account = await AccountModel.findById(id).lean<RawAccount>();
    if (!account) return null;

    const office = scope.accountId === null;
    const [contacts, terms, xeroLinks, stats] = await Promise.all([
      ContactModel.find({ accountId: account._id }).sort({ name: 1, _id: 1 }).lean<RawContact[]>(),
      termsOf(account),
      office ? xeroRepository.linkStatesFor([id]) : Promise.resolve(null),
      // The customer page's "Open jobs" card reads this too.
      jobStatsFor([account._id]),
    ]);

    return {
      ...toListItem(account, xeroLinks?.get(id) ?? (office ? 'not-linked' : null), stats.get(id)),
      // M7.5 — null means "follow the brand", resolved when the PDF renders.
      invoiceTemplateId: account.invoiceTemplateId ? String(account.invoiceTemplateId) : null,
      riskAssessmentRequired: account.riskAssessmentRequired,
      inductionRequired: account.inductionRequired ?? false,
      certificateEmails: resolveCertificateEmails(account, contacts),
      receivesCertificates: account.receivesCertificates ?? false,
      certificateDelivery: account.certificateDelivery ?? 'email',
      certificateType: account.certificateType ?? 'm2-and-kg',
      ...terms,
      abn: account.abn,
      /*
       * The customer's own registered details.
       *
       * ⚠️ Returned at last. The portal onboarding form has always WRITTEN
       * these, and no endpoint has ever read them back — so a customer's
       * trading name and registered address were stored where the office that
       * invoices them could not look.
       */
      tradingName: account.tradingName ?? null,
      addressLine: account.addressLine ?? null,
      suburb: account.suburb ?? null,
      postcode: account.postcode ?? null,
      detailsCompletedAt: account.detailsCompletedAt?.toISOString() ?? null,
      paymentTermsDays: account.paymentTermsDays,
      primaryZoneId: account.primaryZoneId.toString(),
      /*
       * Named here rather than by the caller. One extra read of a collection
       * holding a handful of rows, and it means neither the office screen nor
       * the customer portal has to hold a zone map to render one field.
       */
      primaryZoneLabel: await zoneLabelFor(account.primaryZoneId),
      contacts: contacts.map(toContact),
      preferredPickupWindow: account.preferredPickupWindow,
      notes: account.notes,
      createdAt: account.createdAt.toISOString(),
    };
  },

  /**
   * Active accounts registered under an ABN — the purchase-order matcher's
   * strongest signal, because a builder prints its ABN on every order and it
   * never changes with how the name happens to be read.
   *
   * Matched on the digits, in either stored form ("82089425829" or
   * "82 089 425 829"), so an account keyed in with spaces is still found.
   */
  async findActiveByAbn(abn: string): Promise<Array<{ id: string; name: string; code: string }>> {
    const digits = abn.replace(/\D/g, '');
    if (digits.length !== 11) return [];

    const spaced = `${digits.slice(0, 2)} ${digits.slice(2, 5)} ${digits.slice(5, 8)} ${digits.slice(8)}`;
    const rows = await AccountModel.find(
      { abn: { $in: [digits, spaced] }, status: 'active' },
      { name: 1, code: 1 },
    )
      .limit(5)
      .lean<Array<{ _id: mongoose.Types.ObjectId; name: string; code: string }>>();

    return rows.map((row) => ({ id: row._id.toHexString(), name: row.name, code: row.code }));
  },

  /** True when the code is already taken. Used before an insert, for a clear error. */
  async codeExists(code: string): Promise<boolean> {
    const existing = await AccountModel.exists({ code: code.trim().toUpperCase() });
    return existing !== null;
  },

  /**
   * The next unused code on the same three-letter prefix, e.g. TES001 → TES002.
   *
   * ── Why the server answers this and not the form ──────────────────────────
   * The convert dialog suggests a code from the company name — first three
   * letters plus 001 — and every second builder called "Test…", "Thrive…" or
   * "Thornton…" therefore collides on the same one. Rejecting that with "code
   * already in use" and no alternative leaves the person guessing at numbers
   * against a list only the server can see.
   *
   * Returns `null` when the prefix is not the expected shape or all 999 are
   * taken — the caller then falls back to plain "choose another code", because
   * a suggestion that is itself wrong is worse than none.
   */
  async nextFreeCode(code: string): Promise<string | null> {
    const prefix = code.trim().toUpperCase().slice(0, 3);
    if (!/^[A-Z]{3}$/.test(prefix)) return null;

    /*
     * Anchored so the prefix cannot match mid-string, and the suffix must be
     * exactly three digits — `TES0012` is somebody else's numbering scheme,
     * not a higher number in ours.
     */
    const taken = await AccountModel.find({ code: new RegExp(`^${prefix}[0-9]{3}$`) })
      .select({ code: 1 })
      .lean<{ code: string }[]>();

    const used = new Set(taken.map((row) => row.code));

    for (let n = 1; n <= 999; n += 1) {
      const candidate = `${prefix}${String(n).padStart(3, '0')}`;
      if (!used.has(candidate)) return candidate;
    }

    return null;
  },

  /**
   * Create the account, its first contact and (optionally) its terms row.
   *
   * ── One transaction, three collections ───────────────────────────────────
   * Reference-based modelling means a "create account" is a multi-document
   * write, so it needs a transaction (§6A.3 #3). Without one, a crash between
   * the account insert and the contact insert leaves an account whose invoices
   * have nowhere to go — and nothing in the data says it is broken.
   */
  async create(input: CreateAccountInput): Promise<AccountListItem> {
    /*
     * The account is written FIRST, deliberately.
     *
     * On a standalone deployment `withTransaction` runs these sequentially, and
     * a failure part-way leaves what has already committed. An account with no
     * contact is a visible record the office can complete by hand; a contact
     * with no account is an orphan nobody can see. Parent first, compensate by
     * removing it — see `lib/transaction.ts`.
     */
    let accountId: mongoose.Types.ObjectId | null = null;

    return withTransaction(
      async (session) => {
        const options = session ? { session } : {};

        const [account] = await AccountModel.create(
          [
            {
              code: input.code.trim().toUpperCase(),
              name: input.name,
              accountType: input.accountType,
              brandId: input.brandId,
              rateCardId: input.rateCardId,
              poPolicy: input.poPolicy,
              captureMode: input.captureMode,
              status: 'active',
              abn: input.abn,
              paymentTermsDays: input.paymentTermsDays,
              primaryZoneId: new mongoose.Types.ObjectId(input.primaryZoneId),
              // Off by default: the account rule is a builder's contractual
              // demand, not a PlastaGo policy. Defaulting it on would make
              // every driver on a new account fill in an unrequested form.
              riskAssessmentRequired: false,
              // Off for the same reason (Matt, 7 Dec): an induction is the
              // customer's requirement, set on their page once they say so.
              inductionRequired: false,
              certificateEmails: input.certificateEmails,
              receivesCertificates: input.receivesCertificates,
              certificateDelivery: input.certificateDelivery,
              certificateType: input.certificateType,
              termsRequired: input.termsRequired,
              preferredPickupWindow: null,
              notes: input.notes,
            },
          ],
          options,
        );

        if (!account) throw new Error('Account insert returned no document');
        accountId = account._id;

        if (input.contact) {
          await ContactModel.create(
            [
              {
                accountId: account._id,
                name: input.contact.name,
                role: 'accounts',
                email: input.contact.email,
                mobile: null,
                // The person their invoices go to (8 Dec ticks). Pickup emails
                // are for the site, so that tick starts off.
                receivesInvoices: input.contact.email !== null,
                receivesPickupEmails: false,
                // Only opt them into email if there is an address to send to.
                notifyBySms: false,
                notifyByEmail: input.contact.email !== null,
              },
            ],
            options,
          );
        }

        /*
         * The monthly pickup report starts ON for every new customer (25 Nov).
         * No address is stored: with none typed it goes to the Accounts
         * contact, so a later change of that contact is followed. A customer
         * with no Accounts email is skipped and the card says so.
         */
        await PickupReportSettingModel.create(
          [{ accountId: account._id, enabled: true, emails: [], freightItemIds: [] }],
          options,
        );

        // A customer created a moment ago has no Xero contact yet.
        return toListItem(account.toObject<RawAccount>(), 'not-linked');
      },
      {
        label: 'accounts.create',
        // Only ever runs on the degraded path. Removes the parent and anything
        // that did land under it, so a retry with the same code is not blocked
        // by a half-written account holding the unique index.
        compensate: async () => {
          if (!accountId) return;
          await Promise.all([
            ContactModel.deleteMany({ accountId }),
            PickupReportSettingModel.deleteMany({ accountId }),
            AccountModel.deleteOne({ _id: accountId }),
          ]);
        },
      },
    );
  },

  /**
   * Correct an existing account's details.
   *
   * One collection since 8 Dec: the accounts contact left this form for the
   * Contacts tab (`addContact` / `updateContact` / `removeContact`), because a
   * customer can now have several and "the" accounts contact no longer exists.
   *
   * ⚠️ `detailsCompletedAt` is deliberately NOT touched. That date means "the
   * customer confirmed this", and the office typing an address is not the
   * customer confirming one.
   *
   * Returns false when no such account exists, so the caller can 404 rather
   * than report a success that changed nothing.
   */
  async update(id: string, input: UpdateAccountInput): Promise<boolean> {
    if (!mongoose.isValidObjectId(id)) return false;

    const result = await AccountModel.updateOne(
      { _id: new mongoose.Types.ObjectId(id) },
      {
        $set: {
          name: input.name,
          tradingName: input.tradingName,
          abn: input.abn,
          addressLine: input.addressLine,
          suburb: input.suburb,
          postcode: input.postcode,
          certificateEmails: input.certificateEmails,
          ...(input.receivesCertificates === undefined
            ? {}
            : { receivesCertificates: input.receivesCertificates }),
          ...(input.certificateDelivery === undefined
            ? {}
            : { certificateDelivery: input.certificateDelivery }),
          ...(input.certificateType === undefined ? {} : { certificateType: input.certificateType }),
          notes: input.notes,
        },
      },
    );

    return result.matchedCount === 1;
  },

  /* ── Contacts (8 Dec — several per customer, edited on the Contacts tab) ── */

  /** One customer's contacts, as everything that routes an email reads them. */
  async contactsOf(accountId: string): Promise<Contact[]> {
    if (!mongoose.isValidObjectId(accountId)) return [];
    const rows = await ContactModel.find({ accountId: new mongoose.Types.ObjectId(accountId) })
      .sort({ name: 1, _id: 1 })
      .lean<RawContact[]>();
    return rows.map(toContact);
  },

  /** True when the account exists — so a contact is never added to nothing. */
  async exists(accountId: string): Promise<boolean> {
    if (!mongoose.isValidObjectId(accountId)) return false;
    return (await AccountModel.exists({ _id: new mongoose.Types.ObjectId(accountId) })) !== null;
  },

  /**
   * A new contact. The channels start ON for whichever address was given, the
   * same rule account creation uses — an address typed in is one to use.
   */
  async addContact(accountId: string, input: ContactWrite): Promise<Contact> {
    const [row] = await ContactModel.create([
      {
        accountId: new mongoose.Types.ObjectId(accountId),
        name: input.name,
        // Kept for older readers only; the ticks are what route (see `toContact`).
        role: input.receivesInvoices ? 'accounts' : 'site',
        email: input.email,
        mobile: input.mobile,
        receivesInvoices: input.receivesInvoices,
        receivesPickupEmails: input.receivesPickupEmails,
        notifyByEmail: input.email !== null,
        notifyBySms: input.mobile !== null,
      },
    ]);
    if (!row) throw new Error('Contact insert returned no document');
    return toContact(row.toObject<RawContact>());
  },

  /**
   * Change one contact. Null when it is not THIS account's contact.
   *
   * ⚠️ A channel switch moves only when its ADDRESS changes. The customer may
   * have switched email off in the portal; the office fixing a typo in the
   * mobile must not quietly switch it back on. A new or changed address is
   * one to use, so its switch turns on; a removed one turns off.
   */
  async updateContact(
    accountId: string,
    contactId: string,
    input: ContactWrite,
  ): Promise<Contact | null> {
    if (!mongoose.isValidObjectId(accountId) || !mongoose.isValidObjectId(contactId)) return null;

    const filter = {
      _id: new mongoose.Types.ObjectId(contactId),
      // The account is in the FILTER: another customer's contact id matches nothing.
      accountId: new mongoose.Types.ObjectId(accountId),
    };
    const before = await ContactModel.findOne(filter).lean<RawContact>();
    if (!before) return null;

    const emailChanged = (before.email ?? null) !== input.email;
    const mobileChanged =
      (before.mobile ? normaliseMobile(before.mobile) : null) !==
      (input.mobile ? normaliseMobile(input.mobile) : null);

    const after = await ContactModel.findOneAndUpdate(
      filter,
      {
        $set: {
          name: input.name,
          email: input.email,
          mobile: input.mobile,
          receivesInvoices: input.receivesInvoices,
          receivesPickupEmails: input.receivesPickupEmails,
          ...(emailChanged ? { notifyByEmail: input.email !== null } : {}),
          ...(mobileChanged ? { notifyBySms: input.mobile !== null } : {}),
        },
      },
      { new: true },
    ).lean<RawContact>();

    return after ? toContact(after) : null;
  },

  /** Remove one contact. False when it is not THIS account's contact. */
  async removeContact(accountId: string, contactId: string): Promise<boolean> {
    if (!mongoose.isValidObjectId(accountId) || !mongoose.isValidObjectId(contactId)) return false;
    const result = await ContactModel.deleteOne({
      _id: new mongoose.Types.ObjectId(contactId),
      accountId: new mongoose.Types.ObjectId(accountId),
    });
    return result.deletedCount === 1;
  },

  /** The commercial terms — a targeted `$set`, like the switches below. */
  async setCommercialTerms(
    id: string,
    terms: {
      rateCardId: RateCardId;
      paymentTermsDays: number;
      poPolicy: PoPolicy;
      captureMode: CaptureMode;
    },
  ): Promise<boolean> {
    if (!mongoose.isValidObjectId(id)) return false;
    const result = await AccountModel.updateOne(
      { _id: new mongoose.Types.ObjectId(id) },
      { $set: terms },
    );
    return result.matchedCount === 1;
  },

  /**
   * M4.8b — the account's risk-assessment rule.
   *
   * A targeted `$set`, not a document save: the account is written by more than
   * one flow and a whole-document write would clobber whatever else changed.
   */
  /**
   * Point an account at an invoice template, or back at its brand.
   *
   * A targeted `$set` like its neighbours: the account document is written by
   * several flows, and a whole-document save would clobber whatever else
   * changed in between.
   */
  async setInvoiceTemplate(id: string, invoiceTemplateId: string | null): Promise<boolean> {
    if (!mongoose.isValidObjectId(id)) return false;
    const result = await AccountModel.updateOne({ _id: id }, { $set: { invoiceTemplateId } });
    return result.matchedCount > 0;
  },

  async setRiskAssessmentRequired(id: string, required: boolean): Promise<boolean> {
    if (!mongoose.isValidObjectId(id)) return false;
    const result = await AccountModel.updateOne(
      { _id: id },
      { $set: { riskAssessmentRequired: required } },
    );
    return result.matchedCount > 0;
  },

  /**
   * Matt, 7 Dec — the customer's induction rule. A targeted `$set` like the
   * risk assessment above, for the same reason. `matchedCount`, not
   * `modifiedCount`: re-sending the value already stored is a success.
   */
  async setInductionRequired(id: string, required: boolean): Promise<boolean> {
    if (!mongoose.isValidObjectId(id)) return false;
    const result = await AccountModel.updateOne(
      { _id: id },
      { $set: { inductionRequired: required } },
    );
    return result.matchedCount > 0;
  },

  /**
   * The account's journey — builder or contractor.
   *
   * A targeted `$set` for the same reason as the rule above: the account is
   * written by more than one flow, and a whole-document save would clobber
   * whatever else changed in between.
   */
  async setAccountType(id: string, accountType: AccountType): Promise<boolean> {
    if (!mongoose.isValidObjectId(id)) return false;
    const result = await AccountModel.updateOne({ _id: id }, { $set: { accountType } });
    return result.matchedCount > 0;
  },

  /*
   * `findTermsAcceptance` and `recordTermsAcceptance` used to sit here. Removed
   * with the rest of the terms feature — see the note in `account.model.ts`.
   */
};

/* ── Helpers ──────────────────────────────────────────────────────────────── */

/**
 * Where the account is with the terms (Matt, 21 Oct): whether it is asked, its
 * latest signing, and whether the current version still waits for one.
 */
async function termsOf(account: RawAccount): Promise<{
  termsRequired: boolean;
  termsSignature: TermsSignatureSummary | null;
  termsPending: boolean;
}> {
  const termsRequired = account.termsRequired ?? false;
  const [signature, current] = await Promise.all([
    TermsSignatureModel.findOne({ accountId: account._id })
      .sort({ signedAt: -1 })
      .lean<{ version: number; signedAt: Date; signerName: string; directorName: string; ip: string | null; userAgent: string | null }>(),
    TermsDocumentModel.findOne().sort({ version: -1 }).select({ version: 1 }).lean<{ version: number }>(),
  ]);

  return {
    termsRequired,
    termsSignature: signature
      ? {
          version: signature.version,
          signedAt: signature.signedAt.toISOString(),
          signerName: signature.signerName,
          directorName: signature.directorName,
          ip: signature.ip ?? null,
          userAgent: signature.userAgent ?? null,
        }
      : null,
    termsPending: termsRequired && current !== null && signature?.version !== current.version,
  };
}

function buildFilter(query: ListAccountsQuery, scope: AccountScope): AccountFilter {
  const filter: AccountFilter = {};

  /*
   * The scoping clause, first and unconditional.
   *
   * A customer-role caller is narrowed to their own account here. Everything
   * below is a user-supplied facet and can only narrow further — there is no
   * combination of query parameters that widens this.
   */
  if (scope.accountId !== null) filter._id = new mongoose.Types.ObjectId(scope.accountId);

  if (query.status) filter.status = query.status;
  if (query.accountType) filter.accountType = query.accountType;
  if (query.brandId) filter.brandId = new mongoose.Types.ObjectId(query.brandId);
  if (query.rateCardId && mongoose.isValidObjectId(query.rateCardId)) {
    filter.rateCardId = new mongoose.Types.ObjectId(query.rateCardId);
  }
  if (query.poPolicy) filter.poPolicy = query.poPolicy;
  if (query.captureMode) filter.captureMode = query.captureMode;
  if (query.q) filter.$text = { $search: query.q };

  /*
   * The `onboarding` facet is gone with the terms feature. It filtered on
   * whether an account had accepted, which no longer exists as a state.
   */

  return filter;
}

/* ── Job figures on the accounts grid (1 Dec live QA) ────────────────────── */

/** Still in play — the jobs grid's and the dashboard's "open". */
const OPEN_JOB_STATUSES: readonly string[] = ['booked', 'assigned', 'in-transit', 'arrived'];

interface JobStats {
  openJobCount: number;
  /** When the customer's most recent job was booked. */
  lastJobAt: Date | null;
}

type JobStatSort = 'openJobCount' | 'lastJobAt';
const JOB_STAT_SORTS: ReadonlySet<string> = new Set<JobStatSort>(['openJobCount', 'lastJobAt']);

/**
 * Open jobs and the latest booking, per account, for the ids given — one
 * aggregate over the `account_recent` index, not one query per row. An
 * account with no jobs is simply absent: 0 and null.
 */
async function jobStatsFor(
  accountIds: readonly mongoose.Types.ObjectId[],
): Promise<Map<string, JobStats>> {
  if (accountIds.length === 0) return new Map();

  const rows = await JobModel.aggregate<{
    _id: mongoose.Types.ObjectId;
    open: number;
    last: Date | null;
  }>([
    { $match: { accountId: { $in: [...accountIds] } } },
    {
      $group: {
        _id: '$accountId',
        open: { $sum: { $cond: [{ $in: ['$status', OPEN_JOB_STATUSES] }, 1, 0] } },
        last: { $max: '$createdAt' },
      },
    },
  ]);

  return new Map(
    rows.map((row) => [row._id.toHexString(), { openJobCount: row.open, lastJobAt: row.last }]),
  );
}

/**
 * A page of the grid sorted by a job figure. Those live in another collection,
 * so Mongo cannot sort accounts by them — the column's sort arrow was sent and
 * silently ignored. The customer list is hundreds of rows, not millions: the
 * ids are read once, sorted here, and only the page's documents fetched.
 * Ties fall back to the name, so the order is stable between pages.
 */
async function pageByJobStat(
  filter: AccountFilter,
  sortKey: JobStatSort,
  direction: 1 | -1,
  page: number,
  pageSize: number,
): Promise<[RawAccount[], number]> {
  const all = await AccountModel.find(filter, { _id: 1, name: 1 }).lean<
    Array<{ _id: mongoose.Types.ObjectId; name: string }>
  >();
  const stats = await jobStatsFor(all.map((row) => row._id));

  const valueOf = (id: mongoose.Types.ObjectId): number => {
    const stat = stats.get(id.toHexString());
    if (sortKey === 'openJobCount') return stat?.openJobCount ?? 0;
    return stat?.lastJobAt ? stat.lastJobAt.getTime() : 0;
  };
  const ordered = [...all].sort(
    (a, b) => (valueOf(a._id) - valueOf(b._id)) * direction || a.name.localeCompare(b.name),
  );

  const pageIds = ordered.slice((page - 1) * pageSize, page * pageSize).map((row) => row._id);
  const docs = await AccountModel.find({ _id: { $in: pageIds } }).lean<RawAccount[]>();
  const byId = new Map(docs.map((doc) => [doc._id.toHexString(), doc]));
  const rows = pageIds.flatMap((id) => byId.get(id.toHexString()) ?? []);

  return [rows, all.length];
}

/** Storage → contract. */
function toListItem(
  account: RawAccount,
  xeroLink: XeroLinkState | null,
  stats?: JobStats,
): AccountListItem {
  return {
    id: account._id.toHexString(),
    code: account.code,
    name: account.name,
    brandId: account.brandId.toHexString(),
    rateCardId: String(account.rateCardId),
    accountType: account.accountType,
    poPolicy: account.poPolicy,
    captureMode: account.captureMode,
    status: account.status,
    openJobCount: stats?.openJobCount ?? 0,
    lastJobAt: stats?.lastJobAt ? stats.lastJobAt.toISOString() : null,
    // Null for a customer-role caller — see `AccountListItemSchema.xeroLink`.
    xeroLink,
  };
}

/**
 * A stored contact, as the API and every email route read it.
 *
 * ⚠️ A row from before 8 Dec has no ticks: it reads them from the role it was
 * stored as — "accounts" gets invoices, "site" gets pickup emails — which is
 * exactly who received them before the ticks existed.
 */
export function toContact(contact: RawContact): Contact {
  return {
    id: contact._id.toHexString(),
    name: contact.name,
    email: contact.email,
    mobile: contact.mobile,
    receivesInvoices: contact.receivesInvoices ?? contact.role === 'accounts',
    receivesPickupEmails: contact.receivesPickupEmails ?? contact.role === 'site',
    notifyBySms: contact.notifyBySms,
    notifyByEmail: contact.notifyByEmail,
  };
}

/**
 * Where certificates go, with a deliberate fallback chain.
 *
 * Explicit list (several since 2 Nov) → sustainability contact → none.
 *
 * Matt, 31:04 asked for the explicit field: *"I need a section where we could
 * say that certificates are sent to this specific email address."* It falls
 * back to none rather than the accounts contact's address, because sending a
 * sustainability document to accounts payable is how it gets ignored — and
 * because that fallback also made a cleared certificate email reappear on the
 * edit form whenever it happened to match the accounts contact's address,
 * making the field look like it never saved.
 */
function resolveCertificateEmails(account: RawAccount, contacts: RawContact[]): string[] {
  if (account.certificateEmails && account.certificateEmails.length > 0) {
    return account.certificateEmails;
  }
  const sustainability = contacts.find((c) => c.role === 'sustainability' && c.email);
  return sustainability?.email ? [sustainability.email] : [];
}
