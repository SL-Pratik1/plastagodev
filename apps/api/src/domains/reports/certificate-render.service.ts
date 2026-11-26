import {
  standardCertificateOutcome,
  type Certificate,
  type TemplatePreview,
} from '@plastago/shared';
import { AppError } from '../../lib/app-error.js';
import { logger } from '../../lib/logger.js';
import { renderCertificatePdf } from '../../integrations/certificate-pdf.js';
import { buildKey, getStorage } from '../../integrations/storage.js';
import { brandRepository, type BrandLetterhead } from '../brands/brand.repository.js';
import { settingsRepository } from '../settings/settings.repository.js';
import { reportRepository } from './report.repository.js';

const log = logger.child({ module: 'certificate-render' });

/**
 * Producing the Certificate of Recycling PDF (M9.5 · F52).
 *
 * ── Why this is its own service ───────────────────────────────────────────
 * Rendering needs domains that the reporting service has no other reason to
 * know about — the brand whose letterhead it prints, the settings that hold the
 * signer, and object storage. Putting that inside `reportService` would give
 * the reporting domain a storage dependency for one method; putting it inside
 * the renderer would make a drawing module perform I/O.
 *
 * So this is the seam, exactly as `invoiceRenderService` is for invoices: it
 * READS, hands the renderer a flat snapshot, and writes back exactly one thing
 * — the storage key.
 */

interface CertificateBranding {
  letterhead: BrandLetterhead;
  logo: Uint8Array | null;
  /** Read only while the brand has the badge switched on — no storage trip otherwise. */
  gbcaBadge: Uint8Array | null;
}

/**
 * Shared by a batch of renders.
 *
 * ⚠️ The signer is read ONCE, and each brand's letterhead once per brand on
 * first use. The logo and the signature are storage round trips, and doing
 * them per certificate to draw the same images is the difference between a
 * bulk render that finishes and one that times out.
 */
export interface CertificateRenderContext {
  signer: { name: string; title: string };
  signature: Uint8Array | null;
  brands: Map<string, Promise<CertificateBranding | null>>;
}

export const certificateRenderService = {
  /** Build the context a batch of renders shares. */
  async context(): Promise<CertificateRenderContext> {
    const { invoicing } = await settingsRepository.get();

    return {
      signer: {
        name: invoicing.certificateSignatureName,
        title: invoicing.certificateSignatureTitle,
      },
      signature: await loadImage(invoicing.certificateSignatureKey, 'signature'),
      brands: new Map(),
    };
  },

  /**
   * Render one certificate and store the bytes. Returns the storage key.
   *
   * ⚠️ Called only AFTER the record has been issued, and that ordering is the
   * point. The figures are frozen by then, so the PDF and the record can never
   * disagree — a render of a draft would produce a document whose numbers were
   * still allowed to move.
   */
  async render(certificate: Certificate, context: CertificateRenderContext): Promise<string> {
    const branding = await brandingFor(certificate.brandId, context);
    if (!branding) {
      throw AppError.dependencyUnavailable(
        'The brand this certificate was issued under no longer exists. Check Settings → Brands.',
      );
    }

    const pdf = await renderCertificatePdf({
      certificate,
      branding: branding.letterhead,
      logo: branding.logo,
      gbcaBadge: branding.gbcaBadge,
      outcomeText: outcomeTextOf(branding.letterhead),
      signer: context.signer,
      signature: context.signature,
    });

    const key = buildKey({
      scope: 'certificates',
      ownerId: certificate.id,
      kind: 'pdf',
      contentType: 'application/pdf',
    });

    await getStorage().put(key, pdf, 'application/pdf');
    await reportRepository.recordCertificatePdf(certificate.id, key);

    log.info(
      { certificateId: certificate.id, reference: certificate.reference, bytes: pdf.byteLength },
      'certificate pdf stored',
    );

    return key;
  },

  /**
   * The bytes to attach to an email: the stored PDF where one exists.
   *
   * ⚠️ The email must carry the document that IS the certificate, not a fresh
   * rendering of it. A customer who receives one copy by email and downloads
   * another from the portal must be holding the same file — otherwise "fixed at
   * issue", printed on both, is not true.
   */
  async bytesForSending(
    certificate: Certificate,
    context: CertificateRenderContext,
  ): Promise<Buffer | null> {
    try {
      const key =
        (await reportRepository.certificateStorageKey(certificate.id, null)) ??
        (await this.render(certificate, context));

      return await readAll(key);
    } catch (error) {
      /*
       * Never fatal. A PDF that could not be produced must not undo an issue
       * that is already written — the office can see the failure and resend,
       * and the certificate is in the portal either way.
       */
      log.error({ err: error, certificateId: certificate.id }, 'certificate pdf unavailable');
      return null;
    }
  },

  /**
   * A sample certificate on one brand, as it would print today (2 Nov).
   *
   * So the office can see the letterhead, colour, badge and — above all — the
   * "Material & recycling outcome" wording they typed before a customer does.
   * Obviously invented data, and never stored against any record.
   */
  async preview(brandId: string): Promise<TemplatePreview> {
    const context = await this.context();
    const branding = await brandingFor(brandId, context);
    if (!branding) throw AppError.notFound('That brand could not be found');

    const pdf = await renderCertificatePdf({
      certificate: sampleCertificate(brandId),
      branding: branding.letterhead,
      logo: branding.logo,
      gbcaBadge: branding.gbcaBadge,
      outcomeText: outcomeTextOf(branding.letterhead),
      signer: context.signer,
      signature: context.signature,
    });

    const key = buildKey({
      scope: 'brands',
      ownerId: brandId,
      kind: 'certificate-preview',
      contentType: 'application/pdf',
    });
    await getStorage().put(key, pdf, 'application/pdf');

    log.info({ brandId }, 'certificate preview rendered');

    return {
      url: await getStorage().presignDownload(key),
      fileName: `Preview — ${branding.letterhead.name} certificate.pdf`,
    };
  },
};

/**
 * The letterhead a certificate prints: the brand it was issued under, cached
 * per brand for a batch.
 */
async function brandingFor(
  brandId: string,
  context: CertificateRenderContext,
): Promise<CertificateBranding | null> {
  let entry = context.brands.get(brandId);
  if (!entry) {
    entry = (async () => {
      const letterhead = await brandRepository.findLetterhead(brandId);
      if (!letterhead) return null;
      const [logo, gbcaBadge] = await Promise.all([
        loadImage(letterhead.logoKey, 'logo'),
        letterhead.showGbcaBadge ? loadImage(letterhead.gbcaBadgeKey, 'gbca badge') : null,
      ]);
      return { letterhead, logo, gbcaBadge };
    })();
    context.brands.set(brandId, entry);
  }
  return entry;
}

/** The brand's own outcome wording, or the standard wording in its name when it has none. */
function outcomeTextOf(letterhead: BrandLetterhead): string {
  return letterhead.certificateOutcomeText.trim() || standardCertificateOutcome(letterhead.name);
}

/**
 * The certificate a preview claims to be about — obviously invented, so a
 * preview that escapes into an inbox cannot be mistaken for a real one.
 */
function sampleCertificate(brandId: string): Certificate {
  return {
    id: '000000000000000000000000',
    reference: 'PG-CERT-SAMPLE',
    scope: 'job',
    state: 'issued',
    accountId: '000000000000000000000000',
    accountName: 'Sample Constructions Pty Ltd',
    accountAddress: '1 Sample Street, Sampleton 2000',
    brandId,
    siteName: 'Sample Estate',
    siteAddress: 'Lot 42, 42 Example Road, Sydney',
    jobNumber: 99999,
    poNumber: 'PO-SAMPLE-001',
    collectedOn: '2026-09-01',
    collectedAt: '2026-09-01T05:25:00.000Z',
    periodFrom: '2026-09-01',
    periodTo: '2026-09-01',
    jobs: 1,
    areaM2: 180,
    kgDiverted: 1840,
    certificateType: 'm2-and-kg',
    weightBasis: 'weighed',
    weighingMethod: 'crane-scale',
    docketNumber: 'WB-SAMPLE',
    tippedOffAt: '2026-09-01T07:10:00.000Z',
    issuedAt: '2026-09-02T00:00:00.000Z',
    issuedTo: null,
    issuedByName: null,
    hasPdf: false,
  };
}

/** Image bytes from storage, or null where there are none or they cannot be read. */
async function loadImage(
  key: string,
  what: 'logo' | 'signature' | 'gbca badge',
): Promise<Uint8Array | null> {
  if (key.trim() === '') return null;

  try {
    return await readAll(key);
  } catch (error) {
    // A missing image degrades the document; it never fails one.
    log.warn({ err: error, key, what }, 'certificate image could not be read');
    return null;
  }
}

/** Drain a storage stream into one buffer. */
async function readAll(key: string): Promise<Buffer> {
  const stream = await getStorage().get(key);
  const chunks: Buffer[] = [];

  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }

  return Buffer.concat(chunks);
}
