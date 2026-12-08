import {
  ACCOUNT_STATUSES,
  ACCOUNT_TYPES,
  CAPTURE_MODES,
  ObjectIdSchema,
  PageQuerySchema,
  PO_POLICIES,
  RateCardIdSchema,
  XERO_LINK_STATES,
} from '@plastago/shared';
import * as z from 'zod';

/**
 * Request shapes that belong to the transport rather than the domain.
 *
 * The contract in `@plastago/shared` describes what an Account *is*; these
 * describe how one is asked for over HTTP — path params and querystring facets.
 * They live here because a route filter is not a domain concept, and putting
 * them in the shared package would ship them to a browser that never sends them.
 */

/** `:id` on every account route. Rejects a malformed id before it reaches Mongo. */
export const AccountIdParamsSchema = z
  .object({ id: ObjectIdSchema })
  .meta({ id: 'AccountIdParams' });

/** `:id/contacts/:contactId` — one contact on one customer (8 Dec). */
export const AccountContactParamsSchema = z
  .object({ id: ObjectIdSchema, contactId: ObjectIdSchema })
  .meta({ id: 'AccountContactParams' });

/**
 * The accounts grid, with the facets the office actually filters by.
 *
 * Every facet is optional and every one narrows — there is no parameter here
 * that can widen a customer-role caller's scope, which is applied separately in
 * the repository.
 */
export const ListAccountsQuerySchema = PageQuerySchema.extend({
  status: z.enum(ACCOUNT_STATUSES).optional(),
  accountType: z.enum(ACCOUNT_TYPES).optional(),
  brandId: ObjectIdSchema.optional(),
  // A filter facet, so the shape is validated but membership is not: the set of
  // cards is runtime data now, and an unknown id simply matches nothing.
  rateCardId: RateCardIdSchema.optional(),
  poPolicy: z.enum(PO_POLICIES).optional(),
  captureMode: z.enum(CAPTURE_MODES).optional(),
  /** 27 Nov — linked, not linked, or needs relinking to a Xero contact. */
  xeroLink: z.enum(XERO_LINK_STATES).optional(),
  // The `onboarding` facet went with the terms feature — it filtered on whether
  // an account had accepted, which is no longer a state an account can be in.
}).meta({ id: 'ListAccountsQuery' });

/**
 * M4.8b — the risk-assessment toggle.
 *
 * An explicit boolean rather than a bare POST-to-toggle: a retried request must
 * land on the same state it asked for, and a toggle flips twice.
 */
export const RiskAssessmentBodySchema = z
  .object({ required: z.boolean() })
  .meta({ id: 'RiskAssessmentBody' });

/**
 * Matt, 7 Dec — the customer's induction rule. An explicit boolean for the same
 * reason as the risk assessment above: a retried request must land where it
 * asked.
 *
 * Strict: an unknown key is refused by name rather than silently dropped, so a
 * client sending `{ inductionRequired: true }` hears which key is wrong instead
 * of only that `required` is missing.
 */
export const InductionBodySchema = z
  .strictObject({ required: z.boolean() })
  .meta({ id: 'InductionBody' });

/**
 * The account's journey — builder or contractor.
 *
 * The target type, not a "switch it" instruction, for the same reason as the
 * toggle above: a retried request has to land where it asked, and there are
 * exactly two values, so the destination is always sayable.
 */
export const AccountTypeBodySchema = z
  .object({ accountType: z.enum(ACCOUNT_TYPES) })
  .meta({ id: 'AccountTypeBody' });
