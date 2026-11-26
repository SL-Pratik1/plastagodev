import type { SmsEnabledWriteSchema, SmsTemplateWriteSchema } from '@plastago/shared';
import type { Request, Response } from 'express';
import { AppError } from '../../lib/app-error.js';
import type { ValidatedRequest } from '../../middleware/validate.js';
import type { SmsTemplateKeyParamsSchema } from './sms-template.schemas.js';
import { smsTemplateService, type Caller } from './sms-template.service.js';

/**
 * Controller layer — HTTP in, HTTP out. No business rules, no Mongoose.
 *
 * Arrow-function properties, not methods: Express receives them as bare
 * references, so a `this`-bound method would silently lose its receiver.
 */

type WithKey = ValidatedRequest<{ params: typeof SmsTemplateKeyParamsSchema }>;
type WithKeyAndBody = ValidatedRequest<{
  params: typeof SmsTemplateKeyParamsSchema;
  body: typeof SmsTemplateWriteSchema;
}>;
type WithKeyAndEnabled = ValidatedRequest<{
  params: typeof SmsTemplateKeyParamsSchema;
  body: typeof SmsEnabledWriteSchema;
}>;

export const smsTemplateController = {
  list: async (req: Request, res: Response): Promise<void> => {
    res.json(await smsTemplateService.list(callerOf(req)));
  },

  setEnabled: async (req: WithKeyAndEnabled, res: Response): Promise<void> => {
    const { key } = req.validated.params;
    res.json(await smsTemplateService.setEnabled(key, req.validated.body.enabled, callerOf(req)));
  },

  save: async (req: WithKeyAndBody, res: Response): Promise<void> => {
    const { key } = req.validated.params;
    res.json(await smsTemplateService.save(key, req.validated.body, callerOf(req)));
  },

  reset: async (req: WithKey, res: Response): Promise<void> => {
    res.json(await smsTemplateService.reset(req.validated.params.key, callerOf(req)));
  },

  // Renders in memory — nothing to wait for — but the route helper takes a promise.
  preview: (req: WithKeyAndBody, res: Response): Promise<void> => {
    const { key } = req.validated.params;
    res.json(smsTemplateService.preview(key, req.validated.body, callerOf(req)));
    return Promise.resolve();
  },

  sendTest: async (req: WithKeyAndBody, res: Response): Promise<void> => {
    const { key } = req.validated.params;
    res.json(await smsTemplateService.sendTest(key, req.validated.body, callerOf(req)));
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
