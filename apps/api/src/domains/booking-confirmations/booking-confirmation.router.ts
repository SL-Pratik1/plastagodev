import { BookingConfirmationWriteSchema } from '@plastago/shared';
import { Router } from 'express';
import { asyncHandler } from '../../lib/async-handler.js';
import { requireAuth, requireRole } from '../../middleware/require-auth.js';
import { validate } from '../../middleware/validate.js';
import { requireSignedTerms } from '../terms/terms.gate.js';
import { bookingConfirmationController } from './booking-confirmation.controller.js';

/**
 * Router layer — paths and middleware only. No logic.
 *
 * Two routers, because the box has two audiences with different doors: the
 * Super Admin who words it, and the customer who ticks it.
 */

/**
 * `/settings/booking-confirmations` — Super Admin only, gated here AND in the
 * service. Mounted ahead of `/settings` in `routes.ts`, so the settings
 * router's own gates never see these paths.
 */
export const bookingConfirmationSettingsRouter = Router();

bookingConfirmationSettingsRouter.use(requireAuth, requireRole('super-admin'));

bookingConfirmationSettingsRouter.get('/', asyncHandler(bookingConfirmationController.get));

bookingConfirmationSettingsRouter.put(
  '/',
  validate({ body: BookingConfirmationWriteSchema }),
  asyncHandler(bookingConfirmationController.save),
);

/** Back to the shipped wording. */
bookingConfirmationSettingsRouter.delete('/', asyncHandler(bookingConfirmationController.reset));

/**
 * `/portal/booking-confirmations` — the box as the signed-in customer reads
 * it, their own fees filled in.
 *
 * ⚠️ Mounted ahead of `/portal` in `routes.ts`, because the portal router
 * admits customer roles only and would turn the office away at its door. The
 * office may read this (it gets the standard prices): it shows nothing a
 * customer could not see, and the console's own screens quote the same fees.
 * Drivers have no use for it, so they are not let in.
 *
 * The terms gate stays in front, as it does for every portal screen: a
 * customer administrator who still has to sign is sent to sign first.
 */
export const portalBookingConfirmationRouter = Router();

portalBookingConfirmationRouter.use(
  requireAuth,
  requireRole(
    'customer-administrator',
    'customer-site-supervisor',
    'super-admin',
    'operations',
    'office-staff',
    'allocator',
  ),
  requireSignedTerms,
);

portalBookingConfirmationRouter.get('/', asyncHandler(bookingConfirmationController.portal));
