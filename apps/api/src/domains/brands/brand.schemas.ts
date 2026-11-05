import { BrandIdSchema } from '@plastago/shared';
import * as z from 'zod';

/**
 * Request shapes that belong to the transport rather than the domain: path
 * params and the upload confirm. The brand itself is `@plastago/shared`'s
 * `BrandWriteSchema`, reused verbatim.
 */

/** `:id` — a malformed id is a 422 here rather than a lookup that 404s. */
export const BrandIdParamsSchema = z.object({ id: BrandIdSchema }).meta({ id: 'BrandIdParams' });

/** `:id/images/:slot` — the two images a brand owns, and nothing else. */
export const BrandImageParamsSchema = z
  .object({ id: BrandIdSchema, slot: z.enum(['logo', 'gbca-badge']) })
  .meta({ id: 'BrandImageParams' });

/** The storage key the browser PUT the bytes to. Checked against the brand in the service. */
export const ImageConfirmSchema = z
  .object({ key: z.string().trim().min(1).max(512) })
  .meta({ id: 'BrandImageConfirm' });
