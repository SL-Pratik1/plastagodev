import {
  CERTIFICATE_SCOPES,
  CERTIFICATE_STATES,
  CERTIFICATE_TYPES,
  CERTIFICATE_WEIGHT_BASES,
  CERTIFICATE_WEIGHING_METHODS,
} from '@plastago/shared';
import { Schema, model } from 'mongoose';

export const CERTIFICATES_COLLECTION = 'certificates';

/**
 * M9.5 · F52 — a Certificate of Recycling.
 *
 * ── Why this is stored and not computed on demand ─────────────────────────
 * Because it is a DOCUMENT, not a view. These go into builders' Green Star and
 * NABERS submissions, and the figure on the copy a customer filed last March
 * has to still say what it said last March — even after a late tip-off
 * reconciliation moves the underlying weights.
 *
 * So issuing one FREEZES its numbers. A certificate recomputed at read time
 * would quietly disagree with the PDF somebody already submitted to an auditor,
 * which is the one failure this record exists to prevent.
 *
 * ⚠️ The weight is the RECOVERED weight from the tip-off reconciliation
 * (M4.4) — never derived from the m² used for pricing. Those are two different
 * quantities: m² is the board installed, kg is what came back on the truck.
 */
const certificateSchema = new Schema(
  {
    /**
     * The number quoted in a submission — "CERT-2026-0042" (before 30 Nov: "PG-CERT-2026-0041").
     *
     * Human-readable and unique, because an auditor referring back to one needs
     * something they can read off a printed page.
     */
    reference: { type: String, required: true, trim: true },

    scope: { type: String, required: true, enum: CERTIFICATE_SCOPES },
    /**
     * `draft` until somebody issues it.
     *
     * A draft can be regenerated freely as more jobs complete; an issued one
     * cannot change at all. That is the whole point of the two states.
     */
    state: { type: String, required: true, enum: CERTIFICATE_STATES, default: 'draft' },

    /** REFERENCE → `accounts._id`. Who it is for. */
    accountId: { type: Schema.Types.ObjectId, required: true, ref: 'Account' },
    /** Frozen copy — the certificate must read the same in five years. */
    accountName: { type: String, required: true, trim: true },
    /** Frozen copy of the customer's own address — "ISSUED TO" (2 Nov). */
    accountAddress: { type: String, default: null, trim: true },

    /**
     * REFERENCE → `brands._id`. The letterhead, colour, badge and wording it
     * prints (2 Nov).
     *
     * Taken from the customer at preparation and then FROZEN, like everything
     * else here: a customer who later moves brand must not change the company
     * named on a certificate that is already in somebody's Green Star pack.
     */
    brandId: { type: Schema.Types.ObjectId, required: true, ref: 'Brand' },

    /** Set when the scope narrows to one site or one job. */
    siteName: { type: String, default: null, trim: true },
    /**
     * Frozen copy of the site address.
     *
     * An auditor matches a certificate to a development by its address; the site
     * NAME is whatever the builder nicknamed the job, and two of them are called
     * "Stage 2". Copied rather than joined, like `accountName` above.
     */
    siteAddress: { type: String, default: null, trim: true },
    /** REFERENCE → `jobs._id`, on a single-job certificate. */
    jobId: { type: Schema.Types.ObjectId, default: null, ref: 'Job' },
    jobNumber: { type: Number, default: null, min: 1 },
    /** Frozen copy of the job's PO, printed beside the pickup number. Job scope only. */
    poNumber: { type: String, default: null, trim: true },
    /** `YYYY-MM-DD` — the day the material left the site. Job scope only. */
    collectedOn: { type: String, default: null },
    /** The instant it left, for the time printed beside that date. Job scope only. */
    collectedAt: { type: Date, default: null },

    periodFrom: { type: String, required: true },
    periodTo: { type: String, required: true },

    /* ── The figures, frozen at issue ────────────────────────────────── */
    jobs: { type: Number, required: true, min: 0, default: 0 },

    /**
     * ⚠️ Null where no job in scope has a recorded area.
     *
     * A fixed-price builder's POs carry none (Matt, 31:04), and the certificate
     * is still valid — the figure that matters is the tonnage, which comes off
     * the weighbridge. A zero here would claim they installed no plasterboard.
     */
    areaM2: { type: Number, default: null, min: 0 },

    /**
     * The number the whole document exists for, in WHOLE KILOGRAMS.
     *
     * Matt's own wording: *"Your job of X amount of square metres had X amount
     * of waste, and that has been successfully diverted from landfill."* Both
     * figures appear; only this one is auditable.
     *
     * Kilograms since 2 Nov (Matt: kg, not tonnes). It replaced
     * `tonnesDiverted`, which was rounded to 0.1 t — see `certificate.migration`.
     */
    kgDiverted: { type: Number, required: true, min: 0, default: 0 },

    /**
     * Which of the two certificates this is (Matt, 16 Nov: "m² & kg / kg
     * only") — the customer's choice, or kg only when a pickup it covers has no
     * m² (24 Nov); frozen at preparation like the figures. A row from before
     * reads as `m2-and-kg`, which is what it printed.
     */
    certificateType: { type: String, enum: CERTIFICATE_TYPES, default: 'm2-and-kg' },

    /* ── The audit trail, frozen with the figures ─────────────────────── */

    /**
     * How that tonnage was arrived at — `weighed` or `apportioned`.
     *
     * ⚠️ Only `weighed` is ever issued (Matt, 32:11: an estimated weight
     * *"doesn't meet compliance regulation"*). Stored anyway rather than
     * inferred at read time, because the job it came from can be re-reconciled
     * later and the document must keep saying what it was based on.
     */
    weightBasis: {
      type: String,
      required: true,
      enum: CERTIFICATE_WEIGHT_BASES,
      default: 'weighed',
    },
    /** Crane scale, weighbridge, or both (Matt, 16 Nov) — frozen with the figures. */
    weighingMethod: {
      type: String,
      enum: CERTIFICATE_WEIGHING_METHODS,
      default: 'crane-scale',
    },

    /**
     * The weighbridge docket the load was tipped against.
     *
     * Null where the run carries none. It is the half of "diverted from
     * landfill" the crane scale cannot evidence: the scale says what left the
     * site, the docket says what reached the facility.
     */
    docketNumber: { type: String, default: null, trim: true },
    /** When it was tipped — a different moment from when it was collected. */
    tippedOffAt: { type: Date, default: null },

    /* ── Issue ───────────────────────────────────────────────────────── */
    issuedAt: { type: Date, default: null },
    /** The email address it went to. Often the sustainability team (31:04). */
    issuedTo: { type: String, default: null, trim: true },
    issuedByName: { type: String, default: null, trim: true },

    /** REFERENCE → the generated PDF in object storage. Null until rendered. */
    storageKey: { type: String, default: null },
  },
  { collection: CERTIFICATES_COLLECTION, timestamps: true, versionKey: false },
);

/** The reference an auditor quotes. A duplicate would be unresolvable. */
certificateSchema.index({ reference: 1 }, { unique: true, name: 'reference_unique' });

/** One account's certificates, newest first — the portal's only query. */
certificateSchema.index({ accountId: 1, periodTo: -1 }, { name: 'account_period' });

/** The office's list, and the drafts still waiting to be issued. */
certificateSchema.index({ state: 1, createdAt: -1 }, { name: 'state_created' });

/**
 * ⚠️ At most ONE certificate per job.
 *
 * Two certificates for one pickup would let the same tonnage be claimed twice
 * in two different Green Star submissions. Partial, because `jobId` is null on
 * every account- and period-scoped certificate.
 */
certificateSchema.index(
  { jobId: 1 },
  {
    unique: true,
    name: 'job_unique',
    partialFilterExpression: { jobId: { $type: 'objectId' } },
  },
);

export const CertificateModel = model('Certificate', certificateSchema);
