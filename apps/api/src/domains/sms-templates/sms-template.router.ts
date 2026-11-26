import { SmsEnabledWriteSchema, SmsTemplateWriteSchema } from '@plastago/shared';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { asyncHandler } from '../../lib/async-handler.js';
import { AppError } from '../../lib/app-error.js';
import { requireAuth, requireRole } from '../../middleware/require-auth.js';
import { validate } from '../../middleware/validate.js';
import { smsTemplateController } from './sms-template.controller.js';
import { SmsTemplateKeyParamsSchema } from './sms-template.schemas.js';

/**
 * Router layer — paths and middleware only. No logic.
 *
 * Super Admin only, gated here AND in the service. The preview is a POST
 * because it carries the unsaved edit; it stores nothing.
 */
export const smsTemplateRouter = Router();

smsTemplateRouter.use(requireAuth, requireRole('super-admin'));

/**
 * A test SMS is a real, billed text, so a stuck button cannot be allowed to
 * send dozens. Tighter than the email test for that reason. Keyed by user.
 */
const testLimiter = rateLimit({
  windowMs: 60_000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: (req) => req.auth?.userId ?? 'anonymous',
  handler: (_req, _res, next) => {
    next(new AppError(429, 'RATE_LIMITED', 'That is a lot of test texts — try again in a minute'));
  },
});

smsTemplateRouter.get('/', asyncHandler(smsTemplateController.list));

smsTemplateRouter.put(
  '/:key',
  validate({ params: SmsTemplateKeyParamsSchema, body: SmsTemplateWriteSchema }),
  asyncHandler(smsTemplateController.save),
);

/** Back to the built-in wording. */
/** The On/Off switch on one text (Matt, 16 Nov). */
smsTemplateRouter.put(
  '/:key/enabled',
  validate({ params: SmsTemplateKeyParamsSchema, body: SmsEnabledWriteSchema }),
  asyncHandler(smsTemplateController.setEnabled),
);

smsTemplateRouter.delete(
  '/:key',
  validate({ params: SmsTemplateKeyParamsSchema }),
  asyncHandler(smsTemplateController.reset),
);

smsTemplateRouter.post(
  '/:key/preview',
  validate({ params: SmsTemplateKeyParamsSchema, body: SmsTemplateWriteSchema }),
  asyncHandler(smsTemplateController.preview),
);

smsTemplateRouter.post(
  '/:key/test',
  testLimiter,
  validate({ params: SmsTemplateKeyParamsSchema, body: SmsTemplateWriteSchema }),
  asyncHandler(smsTemplateController.sendTest),
);
