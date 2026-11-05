import { Schema, model, type InferSchemaType, type Types } from 'mongoose';

export const BRANDS_COLLECTION = 'brands';

/**
 * Brand (M1.1) — a first-class dimension, not a setting.
 *
 * ── Why this is a collection ────────────────────────────────────────────────
 * A brand has attributes of its own — a letterhead, bank details, an invoice
 * prefix, payment terms, a GBCA badge — and those are copied into nothing:
 * `accounts.brandId`, `jobs.brandId`, `invoices.brandId`,
 * `invoicetemplates.brandId` and `users.brandIds` hold a REFERENCE to this
 * document, so changing a brand's ABN changes the next document, once.
 *
 * ── Why an ObjectId key (2 Nov) ────────────────────────────────────────────
 * The `_id` used to be the slug (`"plastago"`), pinned by a compile-time enum,
 * which made adding a brand a deploy. Matt asked to add and edit brands in
 * Settings, so a brand is now ordinary relational data with the ordinary Mongo
 * key. `npm run migrate:brands` moved every existing reference over.
 *
 * ⚠️ A brand is never hard-deleted. Jobs and invoices point at it forever, so
 * removing the row would leave a historical invoice unable to name its own
 * letterhead. `active: false` (archived) stops it being offered on a new
 * customer and keeps every old record readable.
 */
const brandSchema = new Schema(
  {
    /** What the office calls it — "PlastaGo". Unique, case-insensitively. */
    name: { type: String, required: true, trim: true },
    /** The legal entity on a tax invoice — "Plasta-Go Pty Ltd". */
    companyName: { type: String, default: '', trim: true },
    /** Eleven digits, no spaces. Empty until somebody types it. */
    abn: { type: String, default: '', trim: true },
    address: { type: String, default: '', trim: true },
    phone: { type: String, default: '', trim: true },
    email: { type: String, default: '', trim: true, lowercase: true },
    /** `#rrggbb` — the certificate heading rule, and a new template's colour. */
    colour: { type: String, required: true, default: '#1a4d3a', trim: true },

    /**
     * In front of every invoice number of this brand. Presentation only — the
     * number itself comes from the ONE shared counter in settings, so changing
     * a prefix renumbers nothing.
     */
    invoicePrefix: { type: String, default: '', trim: true },
    /** The default for a new customer of this brand. Each customer can differ. */
    paymentTermsDays: { type: Number, required: true, min: 0, max: 90, default: 7 },
    paymentTermsText: { type: String, default: '' },
    footerText: { type: String, default: '' },

    /** A BSB and number with no account name is a payment that bounces back. */
    bankAccountName: { type: String, default: '', trim: true },
    bankBsb: { type: String, default: '', trim: true },
    bankAccount: { type: String, default: '', trim: true },

    /**
     * ⚠️ STORAGE KEYS, not URLs.
     *
     * The renderers read the bytes through `StorageProvider.get`, so producing
     * a document never depends on a public bucket or on a signed link that may
     * have expired. Written only by the upload-confirm endpoints, after the
     * bytes have landed — never by the brand form.
     */
    logoKey: { type: String, default: '', trim: true },
    gbcaBadgeKey: { type: String, default: '', trim: true },
    /** Prints the badge. Refused while there is no badge image to print. */
    showGbcaBadge: { type: Boolean, required: true, default: false },

    /**
     * The certificate's "Material & recycling outcome" (Matt, 2 Nov). Blank
     * prints the standard wording in this brand's name — `@plastago/shared`'s
     * `standardCertificateOutcome` — so it never prints nothing.
     */
    certificateOutcomeText: { type: String, default: '' },

    active: { type: Boolean, required: true, default: true },

    /** REFERENCE → `users._id` — who saved it last. */
    updatedById: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { collection: BRANDS_COLLECTION, timestamps: true, versionKey: false },
);

/**
 * One brand per name, ignoring case — "PlastaGo" and "plastago" are the same
 * company to the office, and two of them in a picker is a mis-filed invoice.
 */
brandSchema.index(
  { name: 1 },
  { unique: true, name: 'brand_name_unique', collation: { locale: 'en', strength: 2 } },
);

/**
 * No two brands print the same prefix.
 *
 * The numbers could not collide — they share one counter — but two brands both
 * printing "PGE-" would make the prefix say nothing about whose invoice it is.
 * Partial, because any number of brands may print bare numbers.
 */
brandSchema.index(
  { invoicePrefix: 1 },
  {
    unique: true,
    name: 'brand_prefix_unique',
    collation: { locale: 'en', strength: 2 },
    partialFilterExpression: { invoicePrefix: { $gt: '' } },
  },
);

export type BrandDocument = InferSchemaType<typeof brandSchema> & { _id: Types.ObjectId };

export const BrandModel = model('Brand', brandSchema);
