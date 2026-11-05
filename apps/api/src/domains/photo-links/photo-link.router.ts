import { PhotoLinkTokenSchema } from '@plastago/shared';
import { Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import * as z from 'zod';
import { AppError } from '../../lib/app-error.js';
import { asyncHandler } from '../../lib/async-handler.js';
import { validate } from '../../middleware/validate.js';
import { photoLinkController } from './photo-link.controller.js';

/**
 * Router layer — the PUBLIC routes. No `requireAuth`, on purpose: the link on
 * an invoice opens for whoever holds it (Matt, 2 Nov).
 *
 * Rate-limited per address. A 32-byte token cannot be guessed however many
 * requests are made, but an unauthenticated route still should not be a free
 * way to make the API sign storage links in a loop.
 */
export const publicRouter = Router();

/** `:token` — a malformed link is refused before any lookup. */
export const PhotoLinkParamsSchema = z.object({ token: PhotoLinkTokenSchema });

const viewLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip ?? 'unknown'),
  handler: (_req, _res, next) => {
    next(new AppError(429, 'RATE_LIMITED', 'Too many requests — try again in a minute'));
  },
});

publicRouter.get(
  '/job-photos/:token',
  viewLimiter,
  validate({ params: PhotoLinkParamsSchema }),
  asyncHandler(photoLinkController.publicView),
);
