import { siteLine, type PublicJobPhotos } from '@plastago/shared';
import { publicUrlFor } from '../../config/env.js';
import { getStorage } from '../../integrations/storage.js';
import { AppError } from '../../lib/app-error.js';
import { todayInSydney } from '../../lib/business-day.js';
import { logger } from '../../lib/logger.js';
import { brandRepository } from '../brands/brand.repository.js';
import { jobRepository } from '../jobs/job.repository.js';
import { photoLinkRepository } from './photo-link.repository.js';

const log = logger.child({ module: 'photo-links' });

/** Where the public page lives, under the console's own address (Matt's mock: erp.…). */
const PAGE_PATH = '/photos';

/** The same not-found for a malformed token, an unknown one and a vanished job. */
const NOT_FOUND = 'This photo link is not valid. Ask the office for a new one.';

export const photoLinkService = {
  /**
   * The link printed on an invoice for this job — made on first use, then the
   * same every time, so a reprint matches the copy the customer already has.
   */
  async urlForJob(jobId: string): Promise<string> {
    const token = await photoLinkRepository.tokenFor(jobId);
    return `${publicUrlFor('admin')}${PAGE_PATH}/${token}`;
  },

  /** What a template PREVIEW prints — the right address, with no real job behind it. */
  sampleUrl(): string {
    return `${publicUrlFor('admin')}${PAGE_PATH}/sample`;
  },

  /**
   * What the public page shows. No caller: the token IS the access check.
   *
   * ⚠️ One message for every failure. Telling "no such token" apart from "the
   * job is gone" would let somebody probing tokens learn which ones were real.
   */
  async publicView(token: string): Promise<PublicJobPhotos> {
    const jobId = await photoLinkRepository.jobIdFor(token);
    if (!jobId) throw AppError.notFound(NOT_FOUND);

    const job = await jobRepository.findById(jobId, {
      accountId: null,
      bookedByUserId: null,
      driverId: null,
    });
    if (!job) throw AppError.notFound(NOT_FOUND);

    const [brand, rows] = await Promise.all([
      brandRepository.findLetterhead(job.brandId),
      photoLinkRepository.uploadedPhotos(jobId),
    ]);

    const storage = getStorage();
    // A photo whose link cannot be signed is left out, not shown broken.
    const photos = (
      await Promise.all(
        rows.map(async (row) => {
          try {
            return {
              caption: row.caption,
              takenAt: row.takenAt.toISOString(),
              url: await storage.presignDownload(row.storageKey),
            };
          } catch (error) {
            log.warn({ err: error, jobId }, 'could not sign a public photo link');
            return null;
          }
        }),
      )
    ).filter((photo) => photo !== null);

    const logoUrl =
      brand && brand.logoKey !== ''
        ? await storage.presignDownload(brand.logoKey).catch(() => null)
        : null;

    return {
      jobNumber: job.jobNumber,
      // The name already holds the street (21 Oct), so it is said once.
      siteAddress: siteLine([job.siteName, job.addressLine, job.suburb]),
      collectedOn: job.completedAt ? todayInSydney(new Date(job.completedAt)) : null,
      brand: {
        name: brand?.name ?? 'PlastaGo',
        colour: brand?.colour ?? '#1a4d3a',
        logoUrl,
      },
      photos,
    };
  },
};
