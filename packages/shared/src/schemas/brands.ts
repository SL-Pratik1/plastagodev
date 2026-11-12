import * as z from 'zod';
import { isValidAbn } from './primitives.js';
import { BrandIdSchema } from './party.js';
import { HexColourSchema } from './settings.js';

/**
 * Brands (Matt, 2 Nov) — the company a document is issued in the name of.
 *
 * ── What a brand owns ──────────────────────────────────────────────────────
 * Everything an invoice or a certificate prints that is not the job itself:
 * the letterhead (name, logo, colour, ABN, address, phone, email), the bank
 * details, the invoice prefix, the payment terms and their wording, the footer,
 * the GBCA badge and the certificate's recycling-outcome wording. These used to be ONE set in Settings → Invoicing, shared
 * by every brand, so an EasyLift invoice would have printed PlastaGo's ABN.
 *
 * ── What a brand does NOT own ──────────────────────────────────────────────
 * The invoice NUMBER. There is one counter for the whole business — Xero
 * matches on it and it must never collide — and each brand only puts its own
 * prefix in front of it: PGE-1001, EL-1002, PGE-1003.
 */

/**
 * Printed in front of every invoice number — "PGE-104312".
 *
 * Matt, 7:07: *"customisable invoice number prefixes … if we had PGA, it would
 * put PGA dash in front of the invoice number."* Presentation only: changing it
 * renumbers nothing. Empty is valid and means bare numbers.
 */
export const InvoicePrefixSchema = z
  .string()
  .trim()
  .max(8, 'Keep it short — it sits in front of every invoice number')
  .regex(/^[A-Za-z0-9-]*$/, 'Letters, digits and hyphens only');

/**
 * Days until an invoice is due. 0 is allowed: due on receipt.
 *
 * ⚠️ The bounds carry their own words — unlabelled, Zod answers a mistyped
 * figure with "Too big: expected number to be <=90".
 */
export const PaymentTermsDaysSchema = z
  .number({ error: 'Enter the payment terms in days' })
  .int('Whole days only')
  .min(0, 'Payment terms cannot be negative — use 0 for due on receipt')
  .max(90, 'Ninety days is the longest term we invoice on — check the figure');

/** An ABN, or blank. Spaces are dropped so "51 824 753 556" is stored as typed digits. */
const OptionalAbnSchema = z
  .string()
  .trim()
  .transform((value) => value.replace(/\s/g, ''))
  .refine((value) => value === '' || /^\d{11}$/.test(value), 'An ABN is 11 digits')
  .refine(
    (value) => value === '' || isValidAbn(value),
    'That is not a valid ABN — check it on ABN Lookup',
  );

const OptionalEmailSchema = z
  .string()
  .trim()
  .max(160, 'Keep the email under 160 characters')
  .refine(
    (value) => value === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
    'Enter a valid email address, or leave it blank',
  );

/**
 * One character the documents' built-in font can print — Windows-1252, the
 * only character set the standard PDF fonts carry. Anything else (a tick, an
 * emoji, a name in Chinese) would stop the certificate being drawn at all.
 */
const PRINTABLE_CHARACTER = /[\t\n\r\x20-\x7E\xA0-\xFF€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/;

/**
 * The "Material & recycling outcome" a brand's certificates print (Matt, 2 Nov).
 *
 * Plain text with two marks, because the wording Matt drew has bullets and a
 * bold phrase: a line starting `- ` is a bullet, and `**words**` is bold. Blank
 * means the standard wording — see `standardCertificateOutcome`.
 */
export const CertificateOutcomeTextSchema = z
  .string()
  .trim()
  .max(1500, 'Keep the wording under 1,500 characters so the certificate stays on one page')
  .superRefine((value, ctx) => {
    const unprintable = [...value].find((character) => !PRINTABLE_CHARACTER.test(character));
    if (unprintable !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: `“${unprintable}” cannot be printed on a certificate — use plain letters and punctuation`,
      });
    }
  });

/**
 * The wording a certificate prints when its brand has none of its own — Matt's,
 * from his 2 Nov mock-up, in the brand's name.
 */
export function standardCertificateOutcome(brandName: string): string {
  return [
    '- Material Type: Plasterboard',
    `- Recycling Confirmation: The plasterboard material collected for the job detailed above has been **100% recycled** by ${brandName}.`,
    '',
    `${brandName} certifies acceptance and recycling of the material referenced on this document. ${brandName} certifies that all recycling has been performed in accordance with the NSW EPA Plasterboard Resource Recovery Order 2014.`,
  ].join('\n');
}

/** The fields an administrator types. Shared by the write and the read. */
const BrandFieldsSchema = z.object({
  /** What the office calls it — "PlastaGo". Unique across brands. */
  name: z
    .string()
    .trim()
    .min(1, 'Enter the brand name')
    .max(60, 'Keep the brand name under 60 characters'),
  /** The legal entity on a tax invoice — "Plasta-Go Pty Ltd". */
  companyName: z.string().trim().max(120, 'Keep the company name under 120 characters'),
  /**
   * ⚠️ Required on a valid Australian tax invoice over $82.50 — an invoice
   * without one is not a tax invoice, and the customer may refuse to pay it.
   */
  abn: OptionalAbnSchema,
  address: z.string().trim().max(200, 'Keep the address under 200 characters'),
  phone: z.string().trim().max(40, 'Keep the phone number under 40 characters'),
  email: OptionalEmailSchema,
  /** The heading rule on certificates, and the starting colour of a new invoice template. */
  colour: HexColourSchema,
  invoicePrefix: InvoicePrefixSchema,
  /** The DEFAULT for a new customer of this brand. Each customer can still differ. */
  paymentTermsDays: PaymentTermsDaysSchema,
  /** "Payment due within 7 days of the invoice date…", printed under the bank details. */
  paymentTermsText: z.string().trim().max(500, 'Keep the payment wording under 500 characters'),
  /** One line along the bottom of every page. */
  footerText: z.string().trim().max(200, 'Keep the footer under 200 characters'),
  /** The account NAME the payment goes to. A BSB and number alone bounce back. */
  bankAccountName: z.string().trim().max(120, 'Keep the account name under 120 characters'),
  bankBsb: z.string().trim(),
  bankAccount: z.string().trim().max(20, 'An account number is at most 20 characters'),
  /** Prints the uploaded GBCA member badge. Needs a badge image — see the brand service. */
  showGbcaBadge: z.boolean(),
  certificateOutcomeText: CertificateOutcomeTextSchema,
});

/**
 * What the brand form sends.
 *
 * ── Why the pair rules live here and not only in the service ──────────────
 * They are the same rules on both sides of the wire, so they are written once:
 * the form shows the message against the field as it is typed, and the API
 * refuses the same payload from a script or a stale tab.
 */
export const BrandWriteSchema = BrandFieldsSchema.superRefine((brand, ctx) => {
  const bsb = brand.bankBsb;
  const account = brand.bankAccount;

  // An invoice that prints a BSB with no account number gets paid into nothing.
  if ((bsb === '') !== (account === '')) {
    ctx.addIssue({
      code: 'custom',
      path: [bsb === '' ? 'bankBsb' : 'bankAccount'],
      message: 'Both a BSB and an account number are needed to print payment details',
    });
  }

  if (bsb !== '' && !/^\d{3}-?\d{3}$/.test(bsb)) {
    ctx.addIssue({
      code: 'custom',
      path: ['bankBsb'],
      message: 'A BSB is six digits, e.g. 062-000',
    });
  }

  // The payer's banking software asks for the account name on a first payment.
  if (bsb !== '' && brand.bankAccountName === '') {
    ctx.addIssue({
      code: 'custom',
      path: ['bankAccountName'],
      message: 'The name the account is held in — their bank will ask for it',
    });
  }

  // Half a letterhead is worse than none, because it looks finished.
  if (brand.abn !== '' && brand.companyName === '') {
    ctx.addIssue({
      code: 'custom',
      path: ['companyName'],
      message: 'Which company does this ABN belong to?',
    });
  }
}).meta({ id: 'BrandWrite' });

export const BrandSchema = BrandFieldsSchema.extend({
  id: BrandIdSchema,
  /**
   * False once archived. An archived brand is never deleted — jobs and invoices
   * keep pointing at it — but it is no longer offered on a new customer.
   */
  active: z.boolean(),
  /** Short-lived links to the stored images, for the screen. Null when none is uploaded. */
  logoUrl: z.string().nullable(),
  gbcaBadgeUrl: z.string().nullable(),
  /** Customers on this brand. Archiving is refused while any of them is still active. */
  accountCount: z.number().int().nonnegative(),
  /**
   * Switched-on freight items invoiced under this brand (6 Nov) — archiving is
   * refused while any remain, or new jobs for them would print a retired brand.
   */
  freightItemCount: z.number().int().nonnegative(),
}).meta({ id: 'Brand' });

export type BrandWrite = z.infer<typeof BrandWriteSchema>;
export type BrandWriteInput = z.input<typeof BrandWriteSchema>;
export type Brand = z.infer<typeof BrandSchema>;
