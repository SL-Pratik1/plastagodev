import type { Invoice } from '@plastago/shared';
import { AppError } from '../../lib/app-error.js';
import { todayInSydney } from '../../lib/business-day.js';
import { logger } from '../../lib/logger.js';
import { renderInvoicePdf } from '../../integrations/invoice-pdf.js';
import { buildKey, getStorage } from '../../integrations/storage.js';
import { accountRepository } from '../accounts/account.repository.js';
import { brandRepository, type BrandLetterhead } from '../brands/brand.repository.js';
import { customerSeesWeight } from '../driver/weight-readings.js';
import { jobRepository } from '../jobs/job.repository.js';
import { photoLinkService } from '../photo-links/photo-link.service.js';
import { settingsRepository } from '../settings/settings.repository.js';
import { invoiceRepository } from './invoice.repository.js';

const log = logger.child({ module: 'invoice-render' });

/**
 * Producing the invoice PDF (M7.5, M7.6).
 *
 * ── Why this is its own service ───────────────────────────────────────────
 * Rendering needs five domains — the invoice, the account that names a
 * template, the brand whose letterhead it prints, the settings that hold the
 * templates, and the job that supplies the site for the detailed layout.
 * Putting that gathering inside `invoiceService` would give the invoice domain
 * a reason to import all of them for a concern none of them share; putting it
 * inside the renderer would make a drawing module perform I/O.
 *
 * So this is the seam: it READS from everywhere, hands the renderer a flat
 * snapshot, and writes back exactly one thing — the storage key.
 */

/** One brand's letterhead, ready to draw: the record, its prefix and its image bytes. */
export interface BrandBranding {
  letterhead: BrandLetterhead;
  /** "PGE-", or "" for bare numbers. */
  invoiceNumberPrefix: string;
  logo: Uint8Array | null;
  /** This year's GBCA badge — read only while the brand has it switched on. */
  gbcaBadge: Uint8Array | null;
}

/**
 * Shared by a batch of renders.
 *
 * ⚠️ One entry PER BRAND, filled on first use. The logo is a storage round
 * trip, and fifty invoices on the same brand must read it once, not fifty
 * times — the difference between a bulk send that finishes and one that times
 * out. Promises are cached rather than results, so two invoices on one brand
 * rendered concurrently still share a single read.
 */
export interface RenderContext {
  brands: Map<string, Promise<BrandBranding | null>>;
}

export const invoiceRenderService = {
  /** A fresh, empty context for one batch. */
  context(): Promise<RenderContext> {
    return Promise.resolve({ brands: new Map() });
  },

  /** One brand's letterhead outside a batch — the template preview. */
  async brandingFor(brandId: string): Promise<BrandBranding | null> {
    return loadBranding(brandId);
  },

  /**
   * The invoice number exactly as its PDF prints it — "PGE-104312".
   *
   * Through the same cached brand the PDF is drawn from, so the email subject
   * and the attachment name can never disagree with the document.
   */
  async numberLabel(invoice: Invoice, context: RenderContext): Promise<string> {
    const branding = await brandingIn(context, invoice.brandId);
    return `${branding?.invoiceNumberPrefix ?? ''}${String(invoice.invoiceNumber)}`;
  },

  /**
   * Render one invoice and store the bytes. Returns the storage key.
   *
   * Idempotent in the sense that matters: calling it twice produces two
   * objects and repoints the invoice at the newer one, which is what a
   * deliberate reissue should do. The OLD object is deliberately left in
   * place — see the note on `pdfKey`.
   */
  async render(invoice: Invoice, context: RenderContext): Promise<string> {
    const account = await accountRepository.findById(invoice.accountId, { accountId: null });

    const template = await settingsRepository.resolveTemplateFor(
      account?.invoiceTemplateId ?? null,
      invoice.brandId,
    );

    if (!template) {
      /*
       * No template for this brand at all. A configuration gap rather than a
       * request error, and refusing beats inventing a layout: an invoice that
       * went out on the wrong letterhead is not recallable.
       */
      throw AppError.dependencyUnavailable(
        'No invoice template is configured for this brand. Add one in Settings before sending.',
      );
    }

    const [branding, jobContext, photoLink, driverLines] = await Promise.all([
      brandingIn(context, invoice.brandId),
      loadJobContext(invoice.jobId, account?.captureMode ?? null),
      loadPhotoLink(invoice),
      invoiceRepository.driverRaisedLineIds(invoice.id),
    ]);

    if (!branding) {
      // A brand is never deleted, so this is a hand-edited database — refuse rather than guess a letterhead.
      throw AppError.dependencyUnavailable(
        'The brand this invoice belongs to no longer exists. Check Settings → Brands.',
      );
    }

    const pdf = await renderInvoicePdf({
      /*
       * "Raised by" prints for a driver's charge only (1 Dec) — the evidence
       * behind it. The office's own lines keep the name in the admin view.
       */
      invoice: {
        ...invoice,
        lines: invoice.lines.map((line) =>
          driverLines.has(line.id) ? line : { ...line, raisedBy: null },
        ),
      },
      template,
      branding: branding.letterhead,
      invoiceNumberPrefix: branding.invoiceNumberPrefix,
      logo: branding.logo,
      gbcaBadge: branding.gbcaBadge,
      photoLink,
      jobContext,
    });

    const key = buildKey({
      scope: 'invoices',
      ownerId: invoice.id,
      kind: 'pdf',
      contentType: 'application/pdf',
    });

    await getStorage().put(key, pdf, 'application/pdf');

    /*
     * The template's NAME is frozen onto the invoice alongside the key.
     *
     * So a reprint says what it was printed on even after the template has
     * been renamed or deleted — `templateName` is a copy, not a join.
     */
    await invoiceRepository.recordPdf(invoice.id, {
      pdfKey: key,
      templateId: template.id,
      templateName: template.name,
    });

    log.info(
      { invoiceId: invoice.id, templateId: template.id, bytes: pdf.byteLength },
      'invoice pdf stored',
    );

    return key;
  },

  /**
   * Render for sending: reuse the stored PDF where one exists.
   *
   * ⚠️ The email must carry the document that IS the invoice, not a fresh
   * rendering of it. Where a PDF already exists this returns its bytes
   * unchanged, so a resend puts the identical file in front of the customer
   * rather than one re-derived from whatever settings say today.
   */
  async bytesForSending(invoice: Invoice, context: RenderContext): Promise<Buffer | null> {
    try {
      const key = invoice.pdfKey ?? (await this.render(invoice, context));
      return await readAll(key);
    } catch (error) {
      /*
       * Never fatal. A PDF that could not be produced must not stop the
       * invoice being sent or the status transition standing — the office can
       * see the failure and retry, and an email with no attachment still tells
       * the customer the invoice exists.
       */
      log.error({ err: error, invoiceId: invoice.id }, 'invoice pdf unavailable for sending');
      return null;
    }
  },
};

/** The cached branding for one brand in this batch, loading it on first use. */
function brandingIn(context: RenderContext, brandId: string): Promise<BrandBranding | null> {
  let entry = context.brands.get(brandId);
  if (!entry) {
    entry = loadBranding(brandId);
    context.brands.set(brandId, entry);
  }
  return entry;
}

async function loadBranding(brandId: string): Promise<BrandBranding | null> {
  const letterhead = await brandRepository.findLetterhead(brandId);
  if (!letterhead) return null;

  const [logo, gbcaBadge] = await Promise.all([
    loadLogo(letterhead.logoKey),
    // Not read at all while switched off — nothing would print it.
    letterhead.showGbcaBadge ? loadLogo(letterhead.gbcaBadgeKey) : Promise.resolve(null),
  ]);

  return {
    letterhead,
    invoiceNumberPrefix: letterhead.invoicePrefix === '' ? '' : `${letterhead.invoicePrefix}-`,
    logo,
    gbcaBadge,
  };
}

/**
 * The public link to the job's photos (Matt, 2 Nov), or null for an invoice
 * with no job. Never fatal: an invoice that cannot carry its photo link still
 * goes out — the photos are a courtesy, the invoice is not.
 */
async function loadPhotoLink(invoice: Invoice): Promise<string | null> {
  if (invoice.jobId === null) return null;
  try {
    return await photoLinkService.urlForJob(invoice.jobId);
  } catch (error) {
    log.warn({ err: error, invoiceId: invoice.id }, 'photo link unavailable — printing without it');
    return null;
  }
}

/** The logo bytes, or null where there is none or it cannot be read. */
async function loadLogo(key: string): Promise<Uint8Array | null> {
  if (key.trim() === '') return null;

  try {
    return await readAll(key);
  } catch (error) {
    // A missing logo degrades to the wordmark; it never fails an invoice.
    log.warn({ err: error, key }, 'invoice logo could not be read — falling back to text');
    return null;
  }
}

/**
 * M7.5 — what the `detailed` layout prints about the collection.
 *
 * `captureMode` is the customer's: their kg is printed only where they are
 * shown it (7 Dec) — see `customerSeesWeight`. An account that could not be
 * read shows it only on a per-kg job.
 */
async function loadJobContext(jobId: string | null, captureMode: string | null) {
  if (jobId === null) return null;

  const job = await jobRepository.findById(jobId, {
    accountId: null,
    bookedByUserId: null,
    driverId: null,
  });
  if (!job) return null;

  return {
    siteName: job.siteName,
    addressLine: job.addressLine,
    suburb: job.suburb,
    /*
     * The SYDNEY day it was collected (7 Dec, found in QA). Slicing the UTC
     * timestamp printed the day before for any pickup before 11am — the
     * certificate and the photo page said 27 Nov while the invoice said 26.
     */
    collectedOn: job.completedAt === null ? null : todayInSydney(new Date(job.completedAt)),
    recoveredWeightKg: job.recoveredWeightKg,
    expectedAreaM2: job.expectedAreaM2,
    weightShown: customerSeesWeight(captureMode, job.weightPriced),
  };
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
