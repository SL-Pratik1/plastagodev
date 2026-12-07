import type { ApiClient } from '@plastago/api-client';
import type { Services } from '../types.js';
import {
  createHttpCustomerService,
  createHttpDispatchService,
  createHttpInvoiceService,
  createHttpJobService,
  createHttpReportService,
  createHttpVehicleService,
} from './admin.http.js';
import { createHttpAuthService } from './auth.http.js';
import { createHttpDriverRunService } from './driver-run.http.js';
import { createHttpExtractorService } from './extractor.http.js';
import { createHttpPortalService } from './portal.http.js';
import { createHttpQueueService } from './queues.http.js';
import { createHttpSupportService } from './sortd.http.js';
import { createHttpTermsService } from './terms.http.js';
import { createHttpBookingConfirmationService } from './booking-confirmations.http.js';
import { createHttpXeroService } from './xero.http.js';
import {
  createHttpDashboardService,
  createHttpDriverService,
  createHttpLookupService,
  createHttpNotificationService,
  createHttpSettingsService,
  createHttpBrandService,
  createHttpFreightItemService,
  createHttpEmailTemplateService,
  createHttpSmsTemplateService,
  createHttpPublicPhotoService,
  createHttpSuburbService,
  createHttpUserService,
} from './reference.http.js';

/**
 * The service graph, over the real API.
 *
 * ── There is no mock fallback any more ────────────────────────────────────
 * There used to be: each domain moved from `mock` to `http` as its endpoints
 * landed, and the mock kept the app running in between. Every domain is now
 * real, so the fallback is gone and `services/mock/` with it. Keeping a mock
 * beside a working backend is how a screen ends up quietly reading fixtures for
 * a month without anybody noticing.
 *
 * The screens did not change. That is the point of the seam described in
 * `services/README.md`: both sides implemented the same interfaces from
 * `types.ts`, so the swap is this file.
 */
export function createHttpServices(api: ApiClient): Services {
  return {
    auth: createHttpAuthService(api),
    lookups: createHttpLookupService(api),
    suburbs: createHttpSuburbService(api),
    users: createHttpUserService(api),
    customers: createHttpCustomerService(api),
    jobs: createHttpJobService(api),
    dispatch: createHttpDispatchService(api),
    dashboard: createHttpDashboardService(api),
    invoices: createHttpInvoiceService(api),
    reports: createHttpReportService(api),
    drivers: createHttpDriverService(api),
    vehicles: createHttpVehicleService(api),
    notifications: createHttpNotificationService(api),
    settings: createHttpSettingsService(api),
    brands: createHttpBrandService(api),
    freightItems: createHttpFreightItemService(api),
    emailTemplates: createHttpEmailTemplateService(api),
    smsTemplates: createHttpSmsTemplateService(api),
    bookingConfirmations: createHttpBookingConfirmationService(api),
    publicPhotos: createHttpPublicPhotoService(api),
    extractor: createHttpExtractorService(api),
    support: createHttpSupportService(api),
    xero: createHttpXeroService(api),
    queues: createHttpQueueService(api),
    portal: createHttpPortalService(api),
    terms: createHttpTermsService(api),
    driverRun: createHttpDriverRunService(api),
  };
}
