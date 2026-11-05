import { SmsTemplateKeySchema } from '@plastago/shared';
import * as z from 'zod';

/** One text, by its key, for the routes. */
export const SmsTemplateKeyParamsSchema = z
  .object({ key: SmsTemplateKeySchema })
  .meta({ id: 'SmsTemplateKeyParams' });
