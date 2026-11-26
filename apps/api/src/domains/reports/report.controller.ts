import type { Response } from 'express';
import { AppError } from '../../lib/app-error.js';
import type { ValidatedRequest } from '../../middleware/validate.js';
import type { PickupReportEmailWriteSchema } from '@plastago/shared';
import { pickupReportEmailService } from './pickup-report-email.service.js';
import { reportService, type Caller } from './report.service.js';
import type {
  CertificateIdParamsSchema,
  PickupReportAccountParamsSchema,
  CertificatePreviewSchema,
  ListCertificatesQuerySchema,
  PickupVolumeQuerySchema,
  PrepareCertificateSchema,
  ReportFiltersQuerySchema,
} from './report.schemas.js';

/** Controller layer — HTTP in, HTTP out. No business rules, no Mongoose. */

function callerFrom(req: { auth?: Express.Request['auth'] }): Caller {
  if (!req.auth) throw AppError.unauthenticated('Sign in to continue');

  return {
    userId: req.auth.userId,
    name: req.auth.name,
    roles: req.auth.roles as Caller['roles'],
    accountId: req.auth.accountId,
  };
}

export const reportController = {
  pickupVolumes: async (
    req: ValidatedRequest<{ query: typeof PickupVolumeQuerySchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await reportService.pickupVolumes(req.validated.query, callerFrom(req)));
  },

  /* ── The monthly pickup report email (Matt, 16 Nov) ───────────────────── */

  pickupReportEmail: async (
    req: ValidatedRequest<{ params: typeof PickupReportAccountParamsSchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await pickupReportEmailService.get(req.validated.params.accountId, callerFrom(req)));
  },

  savePickupReportEmail: async (
    req: ValidatedRequest<{
      params: typeof PickupReportAccountParamsSchema;
      body: typeof PickupReportEmailWriteSchema;
    }>,
    res: Response,
  ): Promise<void> => {
    res.json(
      await pickupReportEmailService.save(
        req.validated.params.accountId,
        req.validated.body,
        callerFrom(req),
      ),
    );
  },

  sendPickupReportEmail: async (
    req: ValidatedRequest<{ params: typeof PickupReportAccountParamsSchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(
      await pickupReportEmailService.sendNow(req.validated.params.accountId, callerFrom(req)),
    );
  },

  monthlyVolume: async (
    req: ValidatedRequest<{ query: typeof ReportFiltersQuerySchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await reportService.monthlyVolume(req.validated.query, callerFrom(req)));
  },

  zoneVolume: async (
    req: ValidatedRequest<{ query: typeof ReportFiltersQuerySchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await reportService.zoneVolume(req.validated.query, callerFrom(req)));
  },

  financial: async (
    req: ValidatedRequest<{ query: typeof ReportFiltersQuerySchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await reportService.financial(req.validated.query, callerFrom(req)));
  },

  certificates: async (
    req: ValidatedRequest<{ query: typeof ListCertificatesQuerySchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await reportService.certificates(req.validated.query, callerFrom(req)));
  },

  /** 201 with the DRAFT. Issuing is a separate, deliberate act. */
  prepareCertificate: async (
    req: ValidatedRequest<{ body: typeof PrepareCertificateSchema }>,
    res: Response,
  ): Promise<void> => {
    res
      .status(201)
      .json(await reportService.prepareCertificate(req.validated.body, callerFrom(req)));
  },

  /** `{ url, fileName }` — a sample on one brand, never stored against a record. */
  previewCertificate: async (
    req: ValidatedRequest<{ body: typeof CertificatePreviewSchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await reportService.previewCertificate(req.validated.body.brandId, callerFrom(req)));
  },

  issueCertificate: async (
    req: ValidatedRequest<{ params: typeof CertificateIdParamsSchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await reportService.issueCertificate(req.validated.params.id, callerFrom(req)));
  },

  /** `{ url }` — a short-lived link, never the storage key. */
  certificatePdf: async (
    req: ValidatedRequest<{ params: typeof CertificateIdParamsSchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await reportService.certificatePdfUrl(req.validated.params.id, callerFrom(req)));
  },

  resendCertificate: async (
    req: ValidatedRequest<{ params: typeof CertificateIdParamsSchema }>,
    res: Response,
  ): Promise<void> => {
    res.json(await reportService.resendCertificate(req.validated.params.id, callerFrom(req)));
  },
};
