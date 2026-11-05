import * as z from 'zod';
import { IsoDateSchema, IsoDateTimeSchema } from './primitives.js';

/**
 * The public photo page (Matt, 2 Nov) — "Photos for this job are available
 * at: …", printed on the invoice.
 *
 * ── Who reads this ─────────────────────────────────────────────────────────
 * Anyone holding the link: the builder's accounts clerk, a site manager the
 * invoice was forwarded to. No login. So it carries what the PORTAL already
 * shows a customer about a completed job — and deliberately less: no driver
 * name and no GPS position, which a page with no login has no business
 * handing to whoever the email reached.
 */

/**
 * The token in the link: 43 URL-safe characters (32 random bytes).
 *
 * Checked for shape before any lookup, so a mistyped or truncated link is a
 * clean 404 rather than a database query.
 */
export const PhotoLinkTokenSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, 'That photo link is not valid')
  .meta({ id: 'PhotoLinkToken' });

export const PublicJobPhotoSchema = z
  .object({
    caption: z.string(),
    takenAt: IsoDateTimeSchema,
    /** A short-lived signed link to the image. */
    url: z.string(),
  })
  .meta({ id: 'PublicJobPhoto' });

export const PublicJobPhotosSchema = z
  .object({
    jobNumber: z.number().int().positive(),
    /** "Lot 42 (#12) Example Road, Rouse Hill" — the collection, as the invoice names it. */
    siteAddress: z.string(),
    /** The Sydney date it was collected, or null if it has not been yet. */
    collectedOn: IsoDateSchema.nullable(),
    /** Whose page this is — the brand's name, colour and logo. */
    brand: z.object({
      name: z.string(),
      colour: z.string(),
      logoUrl: z.string().nullable(),
    }),
    /** Uploaded photos only, in the order they were taken. */
    photos: z.array(PublicJobPhotoSchema),
  })
  .meta({ id: 'PublicJobPhotos' });

export type PublicJobPhoto = z.infer<typeof PublicJobPhotoSchema>;
export type PublicJobPhotos = z.infer<typeof PublicJobPhotosSchema>;
