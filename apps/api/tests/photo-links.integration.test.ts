import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The public photo link on every invoice (Matt, 2 Nov) — on a real database,
 * and over HTTP through the real `createServer()`.
 *
 * ── What these protect ───────────────────────────────────────────────────
 *  • **One link per job, forever.** A reprinted invoice must carry the same
 *    link as the copy the customer already has — even when two invoices on the
 *    same job render at the same moment.
 *  • **No sign-in, and nothing more than it should show.** Uploaded photos
 *    only, and no driver name or GPS position on a page anyone can open.
 *  • **A wrong link is a plain 404**, and a malformed one never reaches the
 *    database.
 */

const JOB_ID = new mongoose.Types.ObjectId().toHexString();
const BRAND_ID = new mongoose.Types.ObjectId().toHexString();

vi.mock('../src/integrations/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/integrations/storage.js')>();
  return {
    ...actual,
    getStorage: () => ({
      presignDownload: (key: string) => Promise.resolve(`https://storage.test/${key}?signed`),
    }),
  };
});

vi.mock('../src/domains/jobs/job.repository.js', () => ({
  jobRepository: {
    findById: (id: string) =>
      Promise.resolve(
        id === JOB_ID
          ? {
              id: JOB_ID,
              jobNumber: 61_338,
              brandId: BRAND_ID,
              siteName: 'Sample Estate',
              addressLine: 'Lot 42, 42 Example Road',
              suburb: 'Rouse Hill',
              // 23:30 UTC on 31 Aug is 09:30 on 1 Sep in Sydney — the date printed.
              completedAt: '2026-08-31T23:30:00.000Z',
            }
          : null,
      ),
  },
}));

vi.mock('../src/domains/brands/brand.repository.js', () => ({
  brandRepository: {
    findLetterhead: () =>
      Promise.resolve({
        name: 'PlastaGo',
        colour: '#1a4d3a',
        logoKey: 'plastago/brands/x/logo/1.png',
      }),
  },
}));

const { photoLinkService } = await import('../src/domains/photo-links/photo-link.service.js');
const { JobPhotoLinkModel } = await import('../src/domains/photo-links/photo-link.model.js');
const { JobPhotoModel } = await import('../src/domains/jobs/job.model.js');
const { createServer } = await import('../src/server.js');

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_photo_links_test';

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    reachable = true;
    await JobPhotoLinkModel.syncIndexes();
  } catch {
    reachable = false;
  }
});

afterAll(async () => {
  if (reachable) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

beforeEach(async () => {
  if (!reachable) return;
  await JobPhotoLinkModel.deleteMany({});
  await JobPhotoModel.deleteMany({});
});

function tokenOf(url: string): string {
  return url.split('/photos/')[1] ?? '';
}

describe('the link printed on an invoice', () => {
  it('is the console’s address with a 43-character token', async ({ skip }) => {
    if (!reachable) skip();
    const url = await photoLinkService.urlForJob(JOB_ID);
    expect(url).toMatch(/\/photos\/[A-Za-z0-9_-]{43}$/);
  });

  it('is the same every time for the same job, so a reprint matches', async ({ skip }) => {
    if (!reachable) skip();
    const first = await photoLinkService.urlForJob(JOB_ID);
    const second = await photoLinkService.urlForJob(JOB_ID);
    expect(second).toBe(first);
    expect(await JobPhotoLinkModel.countDocuments({})).toBe(1);
  });

  it('is still one link when two invoices on the job render at the same moment', async ({
    skip,
  }) => {
    if (!reachable) skip();
    const urls = await Promise.all(
      Array.from({ length: 8 }, () => photoLinkService.urlForJob(JOB_ID)),
    );
    expect(new Set(urls).size).toBe(1);
    expect(await JobPhotoLinkModel.countDocuments({})).toBe(1);
  });

  it('differs between jobs', async ({ skip }) => {
    if (!reachable) skip();
    const other = new mongoose.Types.ObjectId().toHexString();
    expect(await photoLinkService.urlForJob(JOB_ID)).not.toBe(
      await photoLinkService.urlForJob(other),
    );
  });
});

describe('the public page behind it', () => {
  async function seedPhotos() {
    const jobId = new mongoose.Types.ObjectId(JOB_ID);
    await JobPhotoModel.insertMany([
      {
        jobId,
        caption: 'Pile after',
        slot: 'pile-after',
        takenAt: new Date('2026-09-01T00:20:00Z'),
        takenBy: 'Dave Nguyen',
        latitude: -33.7,
        longitude: 150.9,
        storageKey: 'plastago/jobs/x/photos/2.jpg',
        uploadedAt: new Date(),
      },
      {
        jobId,
        caption: 'Front of site',
        slot: 'front-of-site',
        takenAt: new Date('2026-09-01T00:10:00Z'),
        takenBy: 'Dave Nguyen',
        latitude: -33.7,
        longitude: 150.9,
        storageKey: 'plastago/jobs/x/photos/1.jpg',
        uploadedAt: new Date(),
      },
      // Taken but never uploaded — nothing to show, so it is left out.
      {
        jobId,
        caption: 'Site closed',
        slot: 'site-closed',
        takenAt: new Date('2026-09-01T00:30:00Z'),
        storageKey: 'plastago/jobs/x/photos/3.jpg',
        uploadedAt: null,
      },
    ]);
  }

  it('opens with no sign-in and shows the uploaded photos, oldest first', async ({ skip }) => {
    if (!reachable) skip();
    await seedPhotos();
    const token = tokenOf(await photoLinkService.urlForJob(JOB_ID));

    const response = await request(createServer()).get(`/api/v1/public/job-photos/${token}`);

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toMatchObject({
      jobNumber: 61_338,
      siteAddress: 'Sample Estate, Lot 42, 42 Example Road, Rouse Hill',
      collectedOn: '2026-09-01',
      brand: {
        name: 'PlastaGo',
        logoUrl: 'https://storage.test/plastago/brands/x/logo/1.png?signed',
      },
    });
    expect(response.body.photos.map((photo: { caption: string }) => photo.caption)).toEqual([
      'Front of site',
      'Pile after',
    ]);
  });

  it('never carries the driver’s name or the GPS position', async ({ skip }) => {
    if (!reachable) skip();
    await seedPhotos();
    const token = tokenOf(await photoLinkService.urlForJob(JOB_ID));

    const response = await request(createServer()).get(`/api/v1/public/job-photos/${token}`);
    const body = JSON.stringify(response.body);

    expect(body).not.toContain('Dave Nguyen');
    expect(body).not.toContain('latitude');
    expect(body).not.toContain('-33.7');
  });

  it('answers an unknown link with a plain 404', async ({ skip }) => {
    if (!reachable) skip();
    const response = await request(createServer()).get(
      `/api/v1/public/job-photos/${'A'.repeat(43)}`,
    );
    expect(response.status).toBe(404);
    expect(response.body.error.message).toContain('not valid');
  });

  it('answers a malformed link with the same plain 404, before any lookup', async ({ skip }) => {
    if (!reachable) skip();
    const response = await request(createServer()).get('/api/v1/public/job-photos/short');
    // The validator turns a malformed path into the project's "nothing at that address" 404.
    expect(response.status).toBe(404);
  });
});
