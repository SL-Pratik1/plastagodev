import type { Response } from 'express';
import type { ValidatedRequest } from '../../middleware/validate.js';
import type { PhotoLinkParamsSchema } from './photo-link.router.js';
import { photoLinkService } from './photo-link.service.js';

/** Controller layer — HTTP in, HTTP out. No business rules, no Mongoose. */
export const photoLinkController = {
  publicView: async (
    req: ValidatedRequest<{ params: typeof PhotoLinkParamsSchema }>,
    res: Response,
  ): Promise<void> => {
    // Signed image links expire, so the page must never be served from a cache.
    res.set('Cache-Control', 'no-store');
    res.json(await photoLinkService.publicView(req.validated.params.token));
  },
};
