import type { LocationPingSchema } from '@plastago/shared';
import type { Request, Response } from 'express';
import { AppError } from '../../lib/app-error.js';
import type { ValidatedRequest } from '../../middleware/validate.js';
import { trackingService } from './tracking.service.js';

/**
 * Controller layer — HTTP in, HTTP out. No business rules, no Mongoose.
 */
export const trackingController = {
  /** The driver's phone, every 30 seconds while a run is started. */
  ping: async (
    req: ValidatedRequest<{ body: typeof LocationPingSchema }>,
    res: Response,
  ): Promise<void> => {
    if (!req.auth) throw AppError.unauthenticated('Sign in to continue');
    await trackingService.recordPing(req.validated.body, { userId: req.auth.userId });
    res.status(204).send();
  },

  /** The office's live driver map. */
  liveMap: async (_req: Request, res: Response): Promise<void> => {
    res.json(await trackingService.liveMap());
  },
};
