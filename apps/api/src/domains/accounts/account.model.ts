import {
  ACCOUNT_STATUSES,
  ACCOUNT_TYPES,
  CAPTURE_MODES,
  CERTIFICATE_DELIVERIES,
  CERTIFICATE_TYPES,
  CONTACT_ROLES,
  PO_POLICIES,
} from '@plastago/shared';
import { Schema, model } from 'mongoose';

export const ACCOUNTS_COLLECTION = 'accounts';
export const CONTACTS_COLLECTION = 'contacts';

/**
 * The account — the party that gets invoiced (M1.2).
 *
 * ⚠️ Account ≠ Builder. *iPlasta Pty Ltd* is the account; *GJ Gardner* is the
 * builder whose site is serviced. There is deliberately no `Customer` model —
 * the word means different things to different people in this business, and the
 * party model exists to keep them apart.
 *
 * ── References, never embedding ───────────────────────────────────────────
 * Contacts and the terms acceptance live in their own collections keyed by
 * `accountId`. Both look "owned" and both are still references: a contact's
 * notification preferences are edited far more often than the account, and
 * rewriting a whole account document to flip one SMS toggle is how two writers
 * lose each other's changes.
 */
const accountSchema = new Schema(
  {
    /**
     * The customer code — CLA001.
     *
     * Quoted on every invoice and said aloud on the phone. Unique, and upper-cased
     * on write so `cla001` and `CLA001` cannot both exist.
     */
    code: { type: String, required: true, trim: true, uppercase: true },
    name: { type: String, required: true, trim: true },

    /**
     * Builder or contractor — the field that decides two whole journeys.
     *
     * Matt, 21:55: a builder has purchase orders and site supervisors; a
     * contractor has neither and books straight off the form.
     */
    accountType: { type: String, required: true, enum: ACCOUNT_TYPES },

    /** REFERENCE → `brands._id`. Whose letterhead, prefix and terms the customer gets. */
    brandId: { type: Schema.Types.ObjectId, required: true, ref: 'Brand' },

    /**
     * ⚠️ Decides every invoice on this account (M6.1).
     *
     * Not a preference — a wrong rate card is a pricing incident that nobody
     * notices until the customer does. Required, never defaulted.
     *
     * REFERENCE → `ratecards._id`, with no `enum`: an administrator adds cards
     * at runtime, and a compile-time list here would have Mongo reject a card
     * that genuinely exists. The service checks the card exists before writing.
     */
    /** REFERENCE → `ratecards._id` (an ObjectId since 5 Nov; it was the card's slug). */
    rateCardId: { type: Schema.Types.ObjectId, required: true, ref: 'RateCard' },

    /**
     * M7.5 — which invoice template this account's invoices print on.
     *
     * REFERENCE → `invoicetemplates._id`. Null means "whatever the brand's
     * default is", resolved at render time rather than stamped here: a new
     * account should follow its brand without somebody having to pick, and
     * changing the brand default should carry those accounts with it.
     *
     * ⚠️ Resolved at RENDER time, but the resolved name is then frozen onto
     * the invoice — see `invoices.templateName`. Reassigning an account must
     * not change how an invoice already sent to a customer would reprint.
     */
    /** REFERENCE → `invoicetemplates._id` (an ObjectId since 5 Nov). */
    invoiceTemplateId: { type: Schema.Types.ObjectId, default: null, ref: 'InvoiceTemplate' },

    poPolicy: { type: String, required: true, enum: PO_POLICIES },
    /**
     * What the customer is SHOWN (7 Dec): `area-and-weight` — every job's kg;
     * `area-only` — kg only on a job charged per kg. Every bagged job is
     * weighed either way. See `customerSeesWeight`.
     */
    captureMode: { type: String, required: true, enum: CAPTURE_MODES },
    status: { type: String, required: true, enum: ACCOUNT_STATUSES, default: 'active' },

    abn: { type: String, required: true, trim: true },
    paymentTermsDays: { type: Number, required: true, min: 0, max: 90 },
    /**
     * REFERENCE → `zones._id`.
     *
     * ⚠️ No `enum`: zones are records an administrator creates, so Mongo can no
     * longer vouch for the value. `accountService` checks it exists.
     */
    primaryZoneId: { type: Schema.Types.ObjectId, required: true, ref: 'Zone' },

    /**
     * M4.8b — this builder contractually requires a Site Risk Assessment.
     *
     * Account-level only. The per-site exception went with the Sites module
     * (Matt, 0:29): a job is created once and never revisited, so a standing
     * per-site override has nowhere to live.
     */
    riskAssessmentRequired: { type: Boolean, required: true, default: false },

    /**
     * Matt, 7 Dec — this customer's sites need a driver induction. *"Induction
     * required option can be removed as this should be a customer option, not
     * a per-site option."*
     *
     * It used to be a tick on each booking, so it was only as reliable as
     * whoever filled the form in that day. Held here and copied onto each job
     * at booking (`jobs.inductionRequired`, which the driver app and the
     * dispatch board read); switching it reaches the open jobs, exactly like
     * the risk assessment above.
     *
     * A flag, not a gate: drivers see a badge, and nothing stops a run
     * starting without one. Absent on accounts from before 7 Dec — read as
     * off, which is what none of them asked for.
     */
    inductionRequired: { type: Boolean, required: true, default: false },

    /**
     * Where diversion certificates are emailed (Matt, 31:04) — up to five
     * addresses since 2 Nov (Matt: certificate delivery options).
     *
     * A separate destination from invoices on purpose — for most builders it is
     * a compliance or ESG mailbox with no connection to accounts payable. Empty
     * falls back to the sustainability contact. Replaced the single
     * `certificateEmail` — see `account.migration.ts`.
     */
    certificateEmails: { type: [String], default: [] },

    /**
     * Matt, 21 Oct: *"an option needs to be added to customers whether they
     * receive certificates or not."* Ticked, a certificate is issued at tip-off;
     * not ticked, none is, nothing is sent and the portal hides certificates.
     * Needs m² + kg — see the account service.
     */
    receivesCertificates: { type: Boolean, required: true, default: false },

    /**
     * Matt, 2 Nov — how a certificate customer gets theirs: `email` sends each
     * one to `certificateEmails` as it is issued; `portal` sends nothing and
     * leaves it in their portal to download.
     */
    certificateDelivery: {
      type: String,
      required: true,
      enum: CERTIFICATE_DELIVERIES,
      default: 'email',
    },

    /**
     * Matt, 16 Nov: *"There needs to be 2 different types of recycling
     * certificates: m² & kg / kg only."* Chosen per customer (24 Nov). Absent
     * on an account from before: read as m² and kg, which is what it got.
     */
    certificateType: {
      type: String,
      required: true,
      enum: CERTIFICATE_TYPES,
      default: 'm2-and-kg',
    },

    /**
     * Matt, 21 Oct — the onboarding tick when the account was opened. On: their
     * administrator completes the details and director's guarantee and signs the
     * terms before using the portal. Off: already covered by a signed contract.
     * Absent on accounts opened before then, which were never asked.
     */
    termsRequired: { type: Boolean, required: true, default: false },

    preferredPickupWindow: { type: String, default: null, trim: true },

    /**
     * B.2 — whether a supervisor joining by customer code needs approving.
     * Off by default: most builders want their people working immediately, and
     * an approval step nobody expects is a supervisor locked out on day one.
     */
    approveNewSupervisors: { type: Boolean, required: true, default: false },

    /*
     * ── The registered business details the CUSTOMER supplies ──────────────
     *
     * Separate from `name`, which is what the office typed at conversion. The
     * customer is the authority on their own registered name and address.
     *
     * ⚠️ Also writable by the OFFICE now. These used to be set exclusively by
     * the portal form, which meant a wrong suburb could not be corrected by the
     * people who invoice from it — see `accountService.update`.
     */
    tradingName: { type: String, default: null, trim: true },
    addressLine: { type: String, default: null, trim: true },
    suburb: { type: String, default: null, trim: true },
    postcode: { type: String, default: null, trim: true },

    /**
     * When the customer last completed their own details, if ever.
     *
     * Replaces the derived onboarding state that the terms acceptance used to
     * provide. A date rather than a flag: "have they filled this in?" and "is
     * what they filled in still current?" are the same question a year later,
     * and only a date answers both.
     *
     * ⚠️ Set by the PORTAL form only. An office correction does not stamp it —
     * the office typing an address is not the customer confirming one, and
     * conflating the two would make the date claim something it cannot.
     */
    detailsCompletedAt: { type: Date, default: null },
    notes: { type: String, default: '', trim: true },
  },
  { collection: ACCOUNTS_COLLECTION, timestamps: true, versionKey: false },
);

/*
 * ── Indexes ───────────────────────────────────────────────────────────────
 * Designed, not guessed. The grid's default view is "active accounts, newest
 * work first", and the search box matches name or code.
 */

/** The code is the account's public identity. Two accounts cannot share one. */
accountSchema.index({ code: 1 }, { unique: true, name: 'code_unique' });

/** The grid's standing filters. Compound because they are always used together. */
accountSchema.index({ status: 1, brandId: 1, name: 1 }, { name: 'status_brand_name' });

/** "Show me the contractors" — Matt asked for this split to be sliceable. */
accountSchema.index({ accountType: 1, status: 1 }, { name: 'type_status' });

/**
 * Free-text search over the two things anyone actually types.
 *
 * A text index rather than a regex scan: `name` is the search box's primary
 * target and a leading-wildcard regex cannot use an index at all.
 */
accountSchema.index({ name: 'text', code: 'text' }, { name: 'account_search' });

export const AccountModel = model('Account', accountSchema);

/**
 * A contact on an account (M8.4) — its own collection, by reference.
 *
 * Any number per account since 8 Dec (Matt: *"invoices to accounts contacts,
 * pickup emails to site contacts, with editable recipients"*). Each carries
 * the two ticks that say what it receives, and its own channel preferences.
 */
const contactSchema = new Schema(
  {
    /** REFERENCE → `accounts._id`. */
    accountId: { type: Schema.Types.ObjectId, required: true, ref: 'Account' },
    name: { type: String, required: true, trim: true },
    /**
     * The kind it was created as. Nothing is routed by it any more — see
     * `CONTACT_ROLES` — except that a row stored before the ticks existed
     * reads its ticks from it (`toContact`).
     */
    role: { type: String, required: true, enum: CONTACT_ROLES },

    /**
     * ⚠️ No default, deliberately. ABSENT means "stored before 8 Dec", and the
     * read falls back to the role; a default would turn every old accounts
     * contact into one that gets no invoices.
     */
    receivesInvoices: { type: Boolean },
    receivesPickupEmails: { type: Boolean },

    /**
     * Both nullable, and at least one is enforced in the service.
     *
     * A site contact often has only a mobile and an accounts contact often has
     * only an email — requiring both would block the majority of real contacts.
     */
    email: { type: String, default: null, lowercase: true, trim: true },
    mobile: { type: String, default: null, trim: true },

    notifyBySms: { type: Boolean, required: true, default: false },
    notifyByEmail: { type: Boolean, required: true, default: false },
  },
  { collection: CONTACTS_COLLECTION, timestamps: true, versionKey: false },
);

/**
 * Mongo filter for the contacts who get invoices: ticked "Invoices", or stored
 * as an accounts contact before the ticks existed (8 Dec) — the query twin of
 * `toContact` in the repository, for reads that never build a `Contact`.
 */
export const RECEIVES_INVOICES_FILTER = {
  $or: [
    { receivesInvoices: true },
    { receivesInvoices: { $exists: false }, role: 'accounts' as const },
  ],
};

/** Every read of a contact is "the contacts for this account". */
contactSchema.index({ accountId: 1, role: 1 }, { name: 'account_role' });

export const ContactModel = model('Contact', contactSchema);

/*
 * ── The terms acceptance collection: REMOVED ──────────────────────────────
 *
 * `TermsAcceptanceModel` used to live here — one append-only row per account
 * recording who accepted the terms, their role, when, and the wording version.
 * The account's onboarding state was derived from whether a row existed, and
 * the portal refused a customer administrator every screen until one did.
 *
 * Removed on the client's instruction; see the note in
 * `packages/shared/src/schemas/party.ts` for the reasoning and for what was
 * kept. Whether the customer has filled in their own details is now
 * `detailsCompletedAt` on the account itself, which carries no legal meaning.
 *
 * ⚠️ The `termsacceptances` COLLECTION is deliberately not dropped. Rows a real
 * customer signed are their signature, and a code change is not the place to
 * destroy them — nothing reads the collection any more, and it can be dropped
 * by hand once the client confirms they want it gone.
 */
