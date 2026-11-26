import { PickupReportEmailWriteSchema } from '@plastago/shared';
import { Router } from 'express';
import { asyncHandler } from '../../lib/async-handler.js';
import { requireAuth, requireRole } from '../../middleware/require-auth.js';
import { validate } from '../../middleware/validate.js';
import { reportController } from './report.controller.js';
import {
  CertificateIdParamsSchema,
  CertificatePreviewSchema,
  ListCertificatesQuerySchema,
  PickupReportAccountParamsSchema,
  PickupVolumeQuerySchema,
  PrepareCertificateSchema,
  ReportFiltersQuerySchema,
} from './report.schemas.js';

/**
 * Router layer — paths and middleware only. No logic.
 *
 * ── Why there is no generic report endpoint ───────────────────────────────
 * Three named routes and nothing else. F31's custom report builder is v1.1 and
 * Risk 5 names the WYSIWYG designer as the biggest single scope trap in the
 * project — a `POST /reports/run` taking a query object is exactly how that
 * starts, and it is far easier not to add one than to remove it later.
 */
export const reportRouter = Router();

reportRouter.use(requireAuth);
reportRouter.use(requireRole('super-admin', 'operations', 'office-staff'));

/**
 * M9.1 — the monthly pickup volume report.
 *
 * PARITY, not an improvement: PlastaGo produces this today and at least one
 * customer requires it.
 */
/** Matt's Pickup Volumes report (2 Nov) — several customers at once, kg by day and by zone. */
reportRouter.get(
  '/pickup-volumes',
  validate({ query: PickupVolumeQuerySchema }),
  asyncHandler(reportController.pickupVolumes),
);

/*
 * The monthly pickup report, emailed to a customer on the 1st (Matt, 16 Nov) —
 * set up on the customer page. "send" emails last month's now.
 */
reportRouter.get(
  '/pickup-volumes/emails/:accountId',
  validate({ params: PickupReportAccountParamsSchema }),
  asyncHandler(reportController.pickupReportEmail),
);

reportRouter.put(
  '/pickup-volumes/emails/:accountId',
  validate({ params: PickupReportAccountParamsSchema, body: PickupReportEmailWriteSchema }),
  asyncHandler(reportController.savePickupReportEmail),
);

reportRouter.post(
  '/pickup-volumes/emails/:accountId/send',
  validate({ params: PickupReportAccountParamsSchema }),
  asyncHandler(reportController.sendPickupReportEmail),
);

reportRouter.get(
  '/volume',
  validate({ query: ReportFiltersQuerySchema }),
  asyncHandler(reportController.monthlyVolume),
);

/** M9.3 — the Sydney / Wollongong / Newcastle split. */
reportRouter.get(
  '/zones',
  validate({ query: ReportFiltersQuerySchema }),
  asyncHandler(reportController.zoneVolume),
);

/**
 * M9.6 — the financial summary.
 *
 * Narrower than the others in the service: margin is for operations and
 * super-admins, not for everybody who can read a volume report.
 */
reportRouter.get(
  '/financial',
  validate({ query: ReportFiltersQuerySchema }),
  asyncHandler(reportController.financial),
);

/* ── M9.5 · F52 · diversion certificates ─────────────────────────────────── */

reportRouter.get(
  '/certificates',
  validate({ query: ListCertificatesQuerySchema }),
  asyncHandler(reportController.certificates),
);

/**
 * Prepares a DRAFT.
 *
 * Never issues directly: the figures freeze at issue, and going straight there
 * gives nobody the chance to notice an unreconciled tip-off.
 */
reportRouter.post(
  '/certificates',
  validate({ body: PrepareCertificateSchema }),
  asyncHandler(reportController.prepareCertificate),
);

/**
 * Freezes it, renders the PDF and emails the customer.
 *
 * Once issued it cannot be re-issued — see the service.
 */
/**
 * A sample certificate on one brand (2 Nov) — `{ url, fileName }`. Before
 * `/certificates/:id/…` only for reading order: the paths cannot collide.
 */
reportRouter.post(
  '/certificates/preview',
  validate({ body: CertificatePreviewSchema }),
  asyncHandler(reportController.previewCertificate),
);

reportRouter.post(
  '/certificates/:id/issue',
  validate({ params: CertificateIdParamsSchema }),
  asyncHandler(reportController.issueCertificate),
);

/**
 * A short-lived link to the stored PDF, for the office's own preview.
 *
 * ⚠️ POST rather than GET although it reads. It mints a credential — a signed
 * URL — and a GET would end up in browser history, in a referrer header and in
 * any proxy log between here and the office.
 */
reportRouter.post(
  '/certificates/:id/pdf',
  validate({ params: CertificateIdParamsSchema }),
  asyncHandler(reportController.certificatePdf),
);

/** Sends the STORED document again — never a fresh rendering of it. */
reportRouter.post(
  '/certificates/:id/resend',
  validate({ params: CertificateIdParamsSchema }),
  asyncHandler(reportController.resendCertificate),
);
