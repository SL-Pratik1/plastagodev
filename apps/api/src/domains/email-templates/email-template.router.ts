import {
  EmailEnabledWriteSchema,
  EmailKeepCopyWriteSchema,
  EmailTemplateWriteSchema,
} from '@plastago/shared';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { asyncHandler } from '../../lib/async-handler.js';
import { AppError } from '../../lib/app-error.js';
import { requireAuth, requireRole } from '../../middleware/require-auth.js';
import { validate } from '../../middleware/validate.js';
import { emailTemplateController } from './email-template.controller.js';
import { EmailTemplateKeyParamsSchema } from './email-template.schemas.js';

/**
 * Router layer — paths and middleware only. No logic.
 *
 * Super Admin only, gated here AND in the service. The preview is a POST
 * because it carries the unsaved edit; it stores nothing.
 */
export const emailTemplateRouter = Router();

emailTemplateRouter.use(requireAuth, requireRole('super-admin'));

/**
 * A test email goes to a real inbox through the real mailbox, so a stuck
 * button cannot be allowed to send hundreds. Keyed by user.
 */
const testLimiter = rateLimit({
  windowMs: 60_000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: (req) => req.auth?.userId ?? 'anonymous',
  handler: (_req, _res, next) => {
    next(new AppError(429, 'RATE_LIMITED', 'That is a lot of test emails — try again in a minute'));
  },
});

emailTemplateRouter.get('/', asyncHandler(emailTemplateController.list));

emailTemplateRouter.put(
  '/:key',
  validate({ params: EmailTemplateKeyParamsSchema, body: EmailTemplateWriteSchema }),
  asyncHandler(emailTemplateController.save),
);

/** Back to the built-in wording. */
/** The "Keep a copy" switch on one email (Matt, 16 Nov). */
emailTemplateRouter.put(
  '/:key/keep-copy',
  validate({ params: EmailTemplateKeyParamsSchema, body: EmailKeepCopyWriteSchema }),
  asyncHandler(emailTemplateController.setKeepCopy),
);

/** The On/Off switch on one email (Matt, 16 Nov). */
emailTemplateRouter.put(
  '/:key/enabled',
  validate({ params: EmailTemplateKeyParamsSchema, body: EmailEnabledWriteSchema }),
  asyncHandler(emailTemplateController.setEnabled),
);

emailTemplateRouter.delete(
  '/:key',
  validate({ params: EmailTemplateKeyParamsSchema }),
  asyncHandler(emailTemplateController.reset),
);

emailTemplateRouter.post(
  '/:key/preview',
  validate({ params: EmailTemplateKeyParamsSchema, body: EmailTemplateWriteSchema }),
  asyncHandler(emailTemplateController.preview),
);

emailTemplateRouter.post(
  '/:key/test',
  testLimiter,
  validate({ params: EmailTemplateKeyParamsSchema, body: EmailTemplateWriteSchema }),
  asyncHandler(emailTemplateController.sendTest),
);
