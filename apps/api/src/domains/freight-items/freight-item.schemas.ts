import { FreightItemIdSchema } from '@plastago/shared';
import * as z from 'zod';

/** One freight item, by id, for the admin routes. */
export const FreightItemIdParamsSchema = z
  .object({ id: FreightItemIdSchema })
  .meta({ id: 'FreightItemIdParams' });
