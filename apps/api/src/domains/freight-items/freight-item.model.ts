import { FREIGHT_ITEM_PRICINGS, FREIGHT_ITEM_ROLES } from '@plastago/shared';
import { Schema, model } from 'mongoose';

export const FREIGHT_ITEMS_COLLECTION = 'freightitems';

/**
 * What a pickup collects (Matt, 2 Nov: "Rate Card – Ability to add more
 * freight items").
 *
 * Jobs point here by `_id` (`jobs.freightItemId`), and a set-price item's
 * prices live in `freightitemprices`, one row per zone-rate row. Never
 * deleted: a job keeps its item for ever, so an item is switched off instead.
 */
const freightItemSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    /** `plasterboard-rate` (the zone's m² / fixed charge) or `set-price` (a price per zone). */
    pricing: { type: String, required: true, enum: FREIGHT_ITEM_PRICINGS },
    /**
     * The two items the system books itself — the portal's bagged and hand
     * load, and what the driver is told to expect. Null on every other item.
     */
    role: { type: String, enum: [...FREIGHT_ITEM_ROLES, null], default: null },
    /**
     * REFERENCE → `brands._id` — the brand a job for this item is invoiced and
     * certified under (Matt, 6 Nov). Copied onto the job at booking, like the
     * zone, so changing it later never re-brands a job already booked. Items
     * from before are given the business's own brand at boot (`assignItemBrands`).
     */
    brandId: { type: Schema.Types.ObjectId, required: true, ref: 'Brand' },
    /** Switched off: not offered for new jobs. */
    archived: { type: Boolean, required: true, default: false },
    /**
     * Xero (Matt, 16 Nov): the ledger account and item code(s) an invoice line
     * for this item goes with. On Multi Rate, `xeroItemCode` is the service
     * charge's and `xeroWeightItemCode` the weight charge's. Null: none.
     */
    xeroAccountCode: { type: String, default: null, trim: true },
    xeroItemCode: { type: String, default: null, trim: true },
    xeroWeightItemCode: { type: String, default: null, trim: true },
    /** The order the office sees them in — the order they were added. */
    displayOrder: { type: Number, required: true },
  },
  { collection: FREIGHT_ITEMS_COLLECTION, timestamps: true, versionKey: false },
);

/** One "Hook bin 20 m³", whatever its capitals — a second would be a pricing trap. */
freightItemSchema.index(
  { name: 1 },
  { unique: true, name: 'freight_item_name_unique', collation: { locale: 'en', strength: 2 } },
);

/** At most one bagged and one hand-load item: the portal must know which to book. */
freightItemSchema.index(
  { role: 1 },
  {
    unique: true,
    name: 'freight_item_role_unique',
    partialFilterExpression: { role: { $type: 'string' } },
  },
);

export const FreightItemModel = model('FreightItem', freightItemSchema);
