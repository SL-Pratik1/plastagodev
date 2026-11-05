import { FreightItemWriteSchema } from '@plastago/shared';
import { Router } from 'express';
import { asyncHandler } from '../../lib/async-handler.js';
import { requireAuth, requireRole } from '../../middleware/require-auth.js';
import { validate } from '../../middleware/validate.js';
import { freightItemController } from './freight-item.controller.js';
import { FreightItemIdParamsSchema } from './freight-item.schemas.js';

/**
 * Router layer — paths and middleware only. No logic.
 *
 * Reading is open to signed-in users (the service refuses anyone outside the
 * office). Every write is Super Admin or Operations — the rate-card editors —
 * gated here AND in the service.
 */
export const freightItemRouter = Router();

freightItemRouter.use(requireAuth);

freightItemRouter.get('/', asyncHandler(freightItemController.list));

const WRITERS = requireRole('super-admin', 'operations');

freightItemRouter.post(
  '/',
  WRITERS,
  validate({ body: FreightItemWriteSchema }),
  asyncHandler(freightItemController.create),
);

freightItemRouter.put(
  '/:id',
  WRITERS,
  validate({ params: FreightItemIdParamsSchema, body: FreightItemWriteSchema }),
  asyncHandler(freightItemController.update),
);

/** ⚠️ SWITCHES OFF the item. It is never removed — jobs point at it for ever. */
freightItemRouter.post(
  '/:id/archive',
  WRITERS,
  validate({ params: FreightItemIdParamsSchema }),
  asyncHandler(freightItemController.archive),
);

freightItemRouter.post(
  '/:id/restore',
  WRITERS,
  validate({ params: FreightItemIdParamsSchema }),
  asyncHandler(freightItemController.restore),
);
