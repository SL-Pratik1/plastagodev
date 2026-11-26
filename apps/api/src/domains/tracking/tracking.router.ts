import { LocationPingSchema } from '@plastago/shared';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { asyncHandler } from '../../lib/async-handler.js';
import { AppError } from '../../lib/app-error.js';
import { requireAuth, requireRole } from '../../middleware/require-auth.js';
import { validate } from '../../middleware/validate.js';
import { trackingController } from './tracking.controller.js';

/**
 * Router layer — paths and middleware only. No logic.
 *
 * Two routers, because the live driver map has two audiences: the driver's
 * phone sends (`/driver/location`), the office reads (`/dispatch/live-drivers`).
 * Each carries the same gate as the area it is mounted in.
 */

/**
 * One ping every 30 seconds is 2 a minute; 12 leaves room for a reconnect and
 * still stops a runaway app from writing a row a second all day.
 */
const pingLimiter = rateLimit({
  windowMs: 60_000,
  limit: 12,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: (req) => req.auth?.userId ?? 'anonymous',
  handler: (_req, _res, next) => {
    next(
      new AppError(
        429,
        'RATE_LIMITED',
        'Location is sent every 30 seconds — this phone is sending too often',
      ),
    );
  },
});

/** Mounted at `/driver/location`. Scoped to the signed-in driver, like `/driver`. */
export const driverLocationRouter = Router();

driverLocationRouter.use(requireAuth);
driverLocationRouter.use(requireRole('driver'));

/*
 * Not behind the idempotency middleware `/driver` uses: a ping is never queued
 * or replayed, and a repeat of one is harmless.
 */
driverLocationRouter.post(
  '/',
  pingLimiter,
  validate({ body: LocationPingSchema }),
  asyncHandler(trackingController.ping),
);

/** Mounted at `/dispatch/live-drivers`. The same roles as the rest of Dispatch. */
export const liveDriverMapRouter = Router();

liveDriverMapRouter.use(requireAuth);
liveDriverMapRouter.use(requireRole('super-admin', 'operations', 'allocator', 'office-staff'));

liveDriverMapRouter.get('/', asyncHandler(trackingController.liveMap));
