import { ObjectIdSchema } from '@plastago/shared';
import * as z from 'zod';

/**
 * Request shapes that belong to the transport rather than the domain.
 *
 * `@plastago/shared` describes what a Place *is*; this describes how one is
 * asked for over HTTP.
 */

/**
 * The type-ahead query.
 *
 * Optional and defaulted to empty, so the control can open with something in it
 * rather than an empty box the user has to guess at. Bounded because a 4,000
 * character "suburb" is not a search, it is a probe.
 */
export const SearchPlacesQuerySchema = z
  .object({ q: z.string().trim().max(80).optional().default('') })
  .meta({ id: 'SearchPlacesQuery' });

/**
 * The browser's id for one person typing one address — Google bills the
 * keystrokes and the final lookup as ONE session when they share it.
 */
const AddressSessionSchema = z.uuid('A fresh session id is needed');

/**
 * Street address suggestions (Matt, 2 Nov). Three characters before asking
 * Google anything: fewer matches half the country and still costs a request.
 */
export const AddressSuggestQuerySchema = z
  .object({
    q: z.string().trim().min(3, 'Type at least 3 characters').max(120),
    session: AddressSessionSchema,
  })
  .meta({ id: 'AddressSuggestQuery' });

/** Google's id for a suggestion — letters, digits, `-` and `_`, nothing to inject. */
export const AddressIdParamsSchema = z
  .object({ id: z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/, 'Not an address id') })
  .meta({ id: 'AddressIdParams' });

export const AddressSessionQuerySchema = z
  .object({
    session: AddressSessionSchema,
    /**
     * Set by the two BOOKING forms only (Matt, 7 Dec): an unlisted NSW suburb
     * may then be added to the register as out of area. Anything else that
     * looks an address up — the zone-pin dialog — must not add a suburb.
     */
    forBooking: z.stringbool().optional(),
  })
  .meta({ id: 'AddressSessionQuery' });

/** One suburb, by id, for the admin routes. */
export const PlaceIdParamsSchema = z
  .object({ id: ObjectIdSchema })
  .meta({ id: 'PlaceIdParams' });
