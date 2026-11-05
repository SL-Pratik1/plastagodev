import { EmailTemplateKeySchema } from '@plastago/shared';
import * as z from 'zod';

/** One email, by its key, for the routes. */
export const EmailTemplateKeyParamsSchema = z
  .object({ key: EmailTemplateKeySchema })
  .meta({ id: 'EmailTemplateKeyParams' });
