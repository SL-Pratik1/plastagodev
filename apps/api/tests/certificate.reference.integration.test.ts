import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CertificateModel } from '../src/domains/reports/certificate.model.js';
import { reportRepository } from '../src/domains/reports/report.repository.js';

/**
 * Certificate numbers after "PG" was dropped (30 Nov), on a real Mongo —
 * skips where there is none. A fake cannot show that the count really carries
 * on from the old `PG-CERT-` numbers, that the highest is found as a NUMBER
 * (text sorting puts every "PG-…" after every "CERT-…"), or that the unique
 * indexes are what turn a same-moment clash into a retry.
 */

const MONGO_URL = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const TEST_DB = 'plastago_certificate_reference_test';

let reachable = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URL, { dbName: TEST_DB, serverSelectionTimeoutMS: 2000 });
    reachable = true;
    await CertificateModel.createIndexes();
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
  await CertificateModel.deleteMany({});
});

/** A certificate already on file, under whichever number it was given. */
async function onFile(reference: string, jobId: mongoose.Types.ObjectId | null = null) {
  await CertificateModel.collection.insertOne({
    reference,
    scope: jobId ? 'job' : 'account',
    state: 'issued',
    accountId: new mongoose.Types.ObjectId(),
    accountName: 'PDemo Plastering Co Pty Ltd',
    brandId: new mongoose.Types.ObjectId(),
    jobId,
    periodFrom: '2026-09-01',
    periodTo: '2026-09-30',
    jobs: 1,
    kgDiverted: 400,
  });
}

function input(reference: string, jobId: string | null = null) {
  return {
    reference,
    scope: jobId ? ('job' as const) : ('account' as const),
    accountId: new mongoose.Types.ObjectId().toHexString(),
    accountName: 'PDemo Plastering Co Pty Ltd',
    accountAddress: null,
    brandId: new mongoose.Types.ObjectId().toHexString(),
    siteName: null,
    siteAddress: null,
    jobId,
    jobNumber: null,
    poNumber: null,
    collectedOn: null,
    collectedAt: null,
    periodFrom: '2026-09-01',
    periodTo: '2026-09-30',
    jobs: 1,
    areaM2: null,
    kgDiverted: 400,
    certificateType: 'kg-only' as const,
    weightBasis: 'weighed' as const,
    weighingMethod: 'crane-scale' as const,
    docketNumber: null,
    tippedOffAt: null,
  };
}

describe('certificate numbers carry on from PG-CERT (30 Nov)', () => {
  it('starts a year at 1 when nothing has been numbered in it', async () => {
    if (!reachable) return;
    await onFile('PG-CERT-2025-0310');

    expect(await reportRepository.nextReferenceNumber(2026)).toBe(1);
  });

  it('continues the old PG-CERT count — 0041 is followed by 0042, not a second 0001', async () => {
    if (!reachable) return;
    await onFile('PG-CERT-2026-0009');
    await onFile('PG-CERT-2026-0041');

    expect(await reportRepository.nextReferenceNumber(2026)).toBe(42);
  });

  it('counts the new CERT numbers and the old ones together, by number', async () => {
    if (!reachable) return;
    await onFile('PG-CERT-2026-0041');
    await onFile('CERT-2026-0042');
    await onFile('CERT-2026-0043');

    expect(await reportRepository.nextReferenceNumber(2026)).toBe(44);
  });

  it('keeps counting past 9999, where sorting the text would go backwards', async () => {
    if (!reachable) return;
    await onFile('CERT-2026-9999');
    await onFile('CERT-2026-10000');

    expect(await reportRepository.nextReferenceNumber(2026)).toBe(10_001);
  });

  it('ignores a reference that is not a certificate number of that year', async () => {
    if (!reachable) return;
    await onFile('CERT-2026-0005');
    await onFile('CERT-2027-0900');
    await onFile('XCERT-2026-0800');
    await onFile('CERT-2026-SAMPLE');

    expect(await reportRepository.nextReferenceNumber(2026)).toBe(6);
  });

  it('writes a certificate under a free number', async () => {
    if (!reachable) return;

    const outcome = await reportRepository.createCertificate(input('CERT-2026-0042'));

    expect(outcome).toHaveProperty('id');
    expect(await CertificateModel.countDocuments({ reference: 'CERT-2026-0042' })).toBe(1);
  });

  it('reports a number taken at the same moment, instead of throwing', async () => {
    if (!reachable) return;
    await onFile('CERT-2026-0042');

    expect(await reportRepository.createCertificate(input('CERT-2026-0042'))).toEqual({
      taken: 'reference',
    });
    expect(await CertificateModel.countDocuments({})).toBe(1);
  });

  it('reports a job certified at the same moment — one certificate per job', async () => {
    if (!reachable) return;
    const job = new mongoose.Types.ObjectId();
    await onFile('CERT-2026-0042', job);

    expect(await reportRepository.createCertificate(input('CERT-2026-0043', job.toHexString()))).toEqual({
      taken: 'job',
    });
  });
});
