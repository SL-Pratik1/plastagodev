import type { ApiClient } from '@plastago/api-client';
import {
  API_PREFIX,
  BookingConfirmationSettingsSchema,
  PortalBookingConfirmationsSchema,
  type BookingConfirmationWrite,
} from '@plastago/shared';
import type { BookingConfirmationService } from '../types.js';
import { viaService } from './to-service-error.js';

/**
 * "Confirm before you book" (client, 7 Dec) — the Super Admin's wording in
 * Settings and the customer's filled-in box, in one file because they are one
 * record seen from two sides.
 */
export function createHttpBookingConfirmationService(api: ApiClient): BookingConfirmationService {
  const settings = `${API_PREFIX}/settings/booking-confirmations`;
  const portal = `${API_PREFIX}/portal/booking-confirmations`;

  return {
    get: () =>
      viaService(() => api.request(settings, { schema: BookingConfirmationSettingsSchema })),

    save: (input: BookingConfirmationWrite) =>
      viaService(() =>
        api.request(settings, {
          method: 'PUT',
          body: input,
          schema: BookingConfirmationSettingsSchema,
        }),
      ),

    reset: () =>
      viaService(() =>
        api.request(settings, { method: 'DELETE', schema: BookingConfirmationSettingsSchema }),
      ),

    portal: () =>
      viaService(() => api.request(portal, { schema: PortalBookingConfirmationsSchema })),
  };
}
