import * as z from 'zod';
import { BrandIdSchema } from './party.js';
import { ObjectIdSchema } from './primitives.js';

/**
 * Freight items — what a pickup collects (Matt, 2 Nov: "Rate Card – Ability to
 * add more freight items").
 *
 * ── Why records, not a list in the code ───────────────────────────────────
 * They were five fixed values: plasterboard bagged and hand load, and hook
 * bins of 5, 10 and 15 m³. Adding a sixth meant a deploy. Now the office adds
 * them, and every job points at its item by id.
 *
 * ── The two ways an item is priced ────────────────────────────────────────
 *  • `plasterboard-rate` — "Multi Rate" on screen (Matt, 16 Nov): the zone's
 *    service charge plus its second charge — m² × rate, or the card's fixed
 *    weight charge. What bagged and hand-load plasterboard are.
 *  • `set-price` — "Single Rate" on screen: one price per zone on each rate
 *    card, times the quantity, whatever the area. What a hook bin is. Empty or
 *    $0.00 on a card: not offered to that customer.
 *
 * The stored values keep their old names on purpose: jobs, prices and the
 * driver contract all carry them, and only the words on screen changed.
 */
export const FreightItemIdSchema = ObjectIdSchema.meta({ id: 'FreightItemId' });

export const FREIGHT_ITEM_PRICINGS = ['plasterboard-rate', 'set-price'] as const;
export const FreightItemPricingSchema = z
  .enum(FREIGHT_ITEM_PRICINGS)
  .meta({ id: 'FreightItemPricing' });
export type FreightItemPricing = z.infer<typeof FreightItemPricingSchema>;

/** The client's own names for the two pricings (Matt, 16 Nov). */
export const FREIGHT_ITEM_PRICING_NAMES: Record<FreightItemPricing, string> = {
  'plasterboard-rate': 'Multi Rate',
  'set-price': 'Single Rate',
};

export const FREIGHT_ITEM_PRICING_LABELS: Record<FreightItemPricing, string> = {
  'plasterboard-rate': 'Multi Rate — service charge + weight charge (per m², per kg or fixed) per zone',
  'set-price': 'Single Rate — one price per zone × quantity',
};

/**
 * The two items the system itself books (and so cannot be switched off or
 * repriced): the portal picks bagged when bags are asked for and hand load
 * otherwise, an emailed call-up books bagged, and the driver is told which
 * to expect.
 */
/**
 * A Xero account code (Matt, 16 Nov: "Xero ledger account") — the sales
 * account a line is posted to, e.g. `200`. Xero's own limit is 10 characters.
 * Blank is allowed: such a line goes to Xero without one, as before.
 */
export const XeroAccountCodeSchema = z
  .string()
  .trim()
  .max(10, 'A Xero account code is at most 10 characters')
  .regex(/^[A-Za-z0-9._-]*$/, 'Letters, digits, dots, dashes and underscores only');

/** A Xero item code (Matt, 16 Nov), e.g. `HB10`. Xero's own limit is 30 characters. */
export const XeroItemCodeSchema = z
  .string()
  .trim()
  .max(30, 'A Xero item code is at most 30 characters')
  .regex(/^[A-Za-z0-9 ._/-]*$/, 'Letters, digits, spaces, dots, dashes and slashes only');

export const FREIGHT_ITEM_ROLES = ['bagged', 'hand-load'] as const;
export const FreightItemRoleSchema = z.enum(FREIGHT_ITEM_ROLES).meta({ id: 'FreightItemRole' });
export type FreightItemRole = z.infer<typeof FreightItemRoleSchema>;

export const FreightItemSchema = z
  .object({
    id: FreightItemIdSchema,
    name: z.string(),
    pricing: FreightItemPricingSchema,
    /** Set on the two items the system books itself; null on every other. */
    role: FreightItemRoleSchema.nullable(),
    /**
     * The brand a job for this item is invoiced and certified under (Matt,
     * 6 Nov: *"it's the product that's getting sold — it is defining what the
     * brand is, not the customer"*). A pallet of bricks → BrickGo; plasterboard
     * → PlastaGo, whoever the customer is. REFERENCE → `brands._id`.
     */
    brandId: BrandIdSchema,
    /** Switched off: no longer offered for new jobs. Jobs that have it keep it. */
    archived: z.boolean(),
    /**
     * Xero (Matt, 16 Nov): the ledger account every line for this item posts
     * to, and its item code — for Multi Rate, the SERVICE-CHARGE item code;
     * `xeroWeightItemCode` is the weight charge's. Null: sent without one.
     */
    xeroAccountCode: z.string().nullable(),
    xeroItemCode: z.string().nullable(),
    /** Multi Rate only — the weight charge's item code. Always null on Single Rate. */
    xeroWeightItemCode: z.string().nullable(),
  })
  .meta({ id: 'FreightItem' });

export type FreightItem = z.infer<typeof FreightItemSchema>;

/** Adding or changing an item. */
export const FreightItemWriteSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Name the freight item')
      .max(60, 'Keep the name under 60 characters'),
    pricing: FreightItemPricingSchema,
    /** Which brand invoices and certifies this item (6 Nov). Must be an active brand. */
    brandId: BrandIdSchema,
    /** Left out: unchanged. Blank: none. */
    xeroAccountCode: XeroAccountCodeSchema.nullable().optional(),
    xeroItemCode: XeroItemCodeSchema.nullable().optional(),
    xeroWeightItemCode: XeroItemCodeSchema.nullable().optional(),
  })
  .meta({ id: 'FreightItemWrite' });

export type FreightItemWrite = z.infer<typeof FreightItemWriteSchema>;

/**
 * One set-price item's price in one zone of one schedule.
 *
 * Only `set-price` items have one; a `plasterboard-rate` item is priced by the
 * zone's own figures.
 */
export const FreightItemPriceSchema = z
  .object({
    freightItemId: FreightItemIdSchema,
    price: z.string(),
  })
  .meta({ id: 'FreightItemPrice' });

export type FreightItemPrice = z.infer<typeof FreightItemPriceSchema>;
