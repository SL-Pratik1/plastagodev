import type { BookingConfirmationWriteSchema } from '@plastago/shared';
import type { Request, Response } from 'express';
import { AppError } from '../../lib/app-error.js';
import type { ValidatedRequest } from '../../middleware/validate.js';
import { bookingConfirmationService, type Caller } from './booking-confirmation.service.js';

/**
 * Controller layer — HTTP in, HTTP out. No business rules, no Mongoose.
 *
 * Arrow-function properties, not methods: Express receives them as bare
 * references, so a `this`-bound method would silently lose its receiver.
 */

type WithBody = ValidatedRequest<{ body: typeof BookingConfirmationWriteSchema }>;

export const bookingConfirmationController = {
  /* ── Settings → Booking form (Super Admin) ─────────────────────────────── */

  get: async (req: Request, res: Response): Promise<void> => {
    res.json(await bookingConfirmationService.get(callerOf(req)));
  },

  save: async (req: WithBody, res: Response): Promise<void> => {
    res.json(await bookingConfirmationService.save(req.validated.body, callerOf(req)));
  },

  reset: async (req: Request, res: Response): Promise<void> => {
    res.json(await bookingConfirmationService.reset(callerOf(req)));
  },

  /* ── The portal: the box as this customer reads it ─────────────────────── */

  portal: async (req: Request, res: Response): Promise<void> => {
    res.json(await bookingConfirmationService.forPortal(callerOf(req)));
  },
};

function callerOf(req: Request): Caller {
  if (!req.auth) throw AppError.unauthenticated('Sign in to continue');
  return {
    userId: req.auth.userId,
    name: req.auth.name,
    roles: req.auth.roles as Caller['roles'],
    // From the SESSION — never from the request — so no URL can name another account.
    accountId: req.auth.accountId,
  };
}
