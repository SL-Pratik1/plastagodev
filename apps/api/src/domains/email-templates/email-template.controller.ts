import type {
  EmailEnabledWriteSchema,
  EmailKeepCopyWriteSchema,
  EmailTemplateWriteSchema,
} from '@plastago/shared';
import type { Request, Response } from 'express';
import { AppError } from '../../lib/app-error.js';
import type { ValidatedRequest } from '../../middleware/validate.js';
import type { EmailTemplateKeyParamsSchema } from './email-template.schemas.js';
import { emailTemplateService, type Caller } from './email-template.service.js';

/**
 * Controller layer — HTTP in, HTTP out. No business rules, no Mongoose.
 *
 * Arrow-function properties, not methods: Express receives them as bare
 * references, so a `this`-bound method would silently lose its receiver.
 */

type WithKey = ValidatedRequest<{ params: typeof EmailTemplateKeyParamsSchema }>;
type WithKeyAndBody = ValidatedRequest<{
  params: typeof EmailTemplateKeyParamsSchema;
  body: typeof EmailTemplateWriteSchema;
}>;
type WithKeyAndEnabled = ValidatedRequest<{
  params: typeof EmailTemplateKeyParamsSchema;
  body: typeof EmailEnabledWriteSchema;
}>;
type WithKeyAndKeepCopy = ValidatedRequest<{
  params: typeof EmailTemplateKeyParamsSchema;
  body: typeof EmailKeepCopyWriteSchema;
}>;

export const emailTemplateController = {
  list: async (req: Request, res: Response): Promise<void> => {
    res.json(await emailTemplateService.list(callerOf(req)));
  },

  save: async (req: WithKeyAndBody, res: Response): Promise<void> => {
    const { key } = req.validated.params;
    res.json(await emailTemplateService.save(key, req.validated.body, callerOf(req)));
  },

  setKeepCopy: async (req: WithKeyAndKeepCopy, res: Response): Promise<void> => {
    const { key } = req.validated.params;
    res.json(
      await emailTemplateService.setKeepCopy(key, req.validated.body.keepCopy, callerOf(req)),
    );
  },

  setEnabled: async (req: WithKeyAndEnabled, res: Response): Promise<void> => {
    const { key } = req.validated.params;
    res.json(await emailTemplateService.setEnabled(key, req.validated.body.enabled, callerOf(req)));
  },

  reset: async (req: WithKey, res: Response): Promise<void> => {
    res.json(await emailTemplateService.reset(req.validated.params.key, callerOf(req)));
  },

  // Renders in memory — nothing to wait for — but the route helper takes a promise.
  preview: (req: WithKeyAndBody, res: Response): Promise<void> => {
    const { key } = req.validated.params;
    res.json(emailTemplateService.preview(key, req.validated.body, callerOf(req)));
    return Promise.resolve();
  },

  sendTest: async (req: WithKeyAndBody, res: Response): Promise<void> => {
    const { key } = req.validated.params;
    res.json(await emailTemplateService.sendTest(key, req.validated.body, callerOf(req)));
  },
};

function callerOf(req: Request): Caller {
  if (!req.auth) throw AppError.unauthenticated('Sign in to continue');
  return {
    userId: req.auth.userId,
    name: req.auth.name,
    roles: req.auth.roles as Caller['roles'],
  };
}
