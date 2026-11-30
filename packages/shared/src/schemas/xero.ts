import * as z from 'zod';
import { IsoDateTimeSchema, NonEmptyStringSchema, ObjectIdSchema } from './primitives.js';

/**
 * A customer linked to a Xero contact (27 Nov show-and-tell, Matt 1:15–1:24).
 *
 * The office picks, for each customer, the contact in Xero that its invoices
 * belong to — because the name a builder trades under in PlastaGo ("Montana
 * Homes") is often not the legal name its Xero contact carries ("Western Star
 * Civil and Construction"). Every invoice pushed to Xero then goes to that
 * contact. PlastaGo never creates a Xero contact.
 */

/**
 * Xero's ContactID — a GUID. Checked for shape so a typo is a 422 here rather
 * than a confusing answer from Xero. Lower-cased: Xero returns them lower-case,
 * and a link compared against a search result must match it exactly.
 */
export const XeroContactIdSchema = z
  .string()
  .trim()
  .regex(
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
    'That is not a Xero contact id. Pick the contact from the list.',
  )
  .transform((value) => value.toLowerCase())
  .meta({ id: 'XeroContactId', example: '5b96e86b-418e-48e8-8949-308c14aec278' });

/**
 * Where a customer stands with Xero.
 *
 * - `linked` — its invoices go to the linked contact.
 * - `not-linked` — nobody has linked it. A push uses a Xero contact with
 *   exactly the customer's name and links it; with none, the invoice waits.
 * - `needs-relink` — linked, but the contact was archived, merged or removed in
 *   Xero, or belongs to a different Xero organisation than the connected one.
 */
export const XERO_LINK_STATES = ['linked', 'not-linked', 'needs-relink'] as const;
export const XeroLinkStateSchema = z.enum(XERO_LINK_STATES).meta({ id: 'XeroLinkState' });
export type XeroLinkState = z.infer<typeof XeroLinkStateSchema>;

export const XERO_LINK_STATE_LABELS: Record<XeroLinkState, string> = {
  linked: 'Linked',
  'not-linked': 'Not linked',
  'needs-relink': 'Needs relinking',
};

/** How a link was made: picked by somebody, or matched by exact name on a push. */
export const XERO_LINK_SOURCES = ['manual', 'auto-name'] as const;
export const XeroLinkSourceSchema = z.enum(XERO_LINK_SOURCES).meta({ id: 'XeroLinkSource' });
export type XeroLinkSource = z.infer<typeof XeroLinkSourceSchema>;

/** The Xero connection, as far as linking needs to know. */
export const XERO_CONNECTION_STATES = [
  'not-configured',
  'not-connected',
  'needs-reconnect',
  'connected',
] as const;
export const XeroConnectionStateSchema = z
  .enum(XERO_CONNECTION_STATES)
  .meta({ id: 'XeroConnectionState' });
export type XeroConnectionState = z.infer<typeof XeroConnectionStateSchema>;

export const XeroConnectionSummarySchema = z
  .object({
    state: XeroConnectionStateSchema,
    /** The connected organisation, when there is one. */
    organisationName: z.string().nullable(),
    /** What to do about it, ready for the screen. Null when connected. */
    message: z.string().nullable(),
  })
  .meta({ id: 'XeroConnectionSummary' });
export type XeroConnectionSummary = z.infer<typeof XeroConnectionSummarySchema>;

/** One customer's link, as the customer card shows it. */
export const XeroContactLinkSchema = z
  .object({
    contactId: z.string(),
    /** Xero's name for it, refreshed whenever a push reads the contact. */
    contactName: NonEmptyStringSchema,
    /** Null when it was matched by name on a push rather than picked. */
    linkedByName: z.string().nullable(),
    linkedAt: IsoDateTimeSchema,
    source: XeroLinkSourceSchema,
    /** Why it needs relinking, found on a push. Null while healthy. */
    problem: z.string().nullable(),
    /** Linked in a Xero organisation other than the one connected now. */
    otherOrganisationName: z.string().nullable(),
  })
  .meta({ id: 'XeroContactLink' });
export type XeroContactLink = z.infer<typeof XeroContactLinkSchema>;

export const XeroCustomerLinkSchema = z
  .object({
    accountId: ObjectIdSchema,
    accountName: NonEmptyStringSchema,
    state: XeroLinkStateSchema,
    link: XeroContactLinkSchema.nullable(),
    xero: XeroConnectionSummarySchema,
  })
  .meta({ id: 'XeroCustomerLink' });
export type XeroCustomerLink = z.infer<typeof XeroCustomerLinkSchema>;

/** Link or change: the contact picked from the list. */
export const XeroContactLinkBodySchema = z
  .object({ contactId: XeroContactIdSchema })
  .meta({ id: 'XeroContactLinkBody' });
export type XeroContactLinkBody = z.infer<typeof XeroContactLinkBodySchema>;

/** The picker's search. Empty lists every contact, A to Z. */
export const XERO_CONTACT_SEARCH_MAX = 100;
export const XeroContactSearchQuerySchema = z
  .object({
    search: z
      .string()
      .trim()
      .max(
        XERO_CONTACT_SEARCH_MAX,
        `Search for at most ${String(XERO_CONTACT_SEARCH_MAX)} characters`,
      )
      .default(''),
    page: z.coerce.number().int().min(1, 'Page starts at 1').max(1000).default(1),
  })
  .meta({ id: 'XeroContactSearchQuery' });
export type XeroContactSearchQuery = z.infer<typeof XeroContactSearchQuerySchema>;

/** A customer already linked to a contact, named in the picker. */
export const XeroLinkedCustomerSchema = z
  .object({ accountId: ObjectIdSchema, code: z.string(), name: z.string() })
  .meta({ id: 'XeroLinkedCustomer' });

export const XeroContactOptionSchema = z
  .object({
    contactId: z.string(),
    name: NonEmptyStringSchema,
    email: z.string().nullable(),
    accountNumber: z.string().nullable(),
    /** Customers already linked to it — two trading names can share one contact. */
    linkedTo: z.array(XeroLinkedCustomerSchema),
  })
  .meta({ id: 'XeroContactOption' });
export type XeroContactOption = z.infer<typeof XeroContactOptionSchema>;

export const XeroContactSearchResultSchema = z
  .object({
    organisationName: z.string(),
    contacts: z.array(XeroContactOptionSchema),
    page: z.number().int(),
    hasMore: z.boolean(),
  })
  .meta({ id: 'XeroContactSearchResult' });
export type XeroContactSearchResult = z.infer<typeof XeroContactSearchResultSchema>;

/** The Customers page banner: how many active customers still need linking. */
export const XeroLinkSummarySchema = z
  .object({
    xero: XeroConnectionSummarySchema,
    activeCustomers: z.number().int().nonnegative(),
    notLinked: z.number().int().nonnegative(),
    needsRelink: z.number().int().nonnegative(),
  })
  .meta({ id: 'XeroLinkSummary' });
export type XeroLinkSummary = z.infer<typeof XeroLinkSummarySchema>;
