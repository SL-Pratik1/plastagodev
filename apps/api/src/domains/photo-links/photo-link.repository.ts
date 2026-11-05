import { randomBytes } from 'node:crypto';
import mongoose, { Types } from 'mongoose';
import { JobPhotoModel } from '../jobs/job.model.js';
import { JobPhotoLinkModel } from './photo-link.model.js';

/**
 * Repository layer — the only file in this domain that touches Mongoose
 * (§6A.3 #5).
 */

/** 32 random bytes, URL-safe — 43 characters, nothing to guess. */
function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export interface PhotoRow {
  caption: string;
  takenAt: Date;
  storageKey: string;
}

export const photoLinkRepository = {
  /**
   * The job's token, made on first use.
   *
   * ⚠️ One atomic upsert, not "find, then insert": two invoices on the same
   * job rendered at once must print the SAME link. `$setOnInsert` means a
   * second call never replaces a token already printed on a document — and the
   * unique index on `jobId` turns a lost race into a re-read, below.
   */
  async tokenFor(jobId: string): Promise<string> {
    const filter = { jobId: new Types.ObjectId(jobId) };
    try {
      const row = await JobPhotoLinkModel.findOneAndUpdate(
        filter,
        { $setOnInsert: { token: newToken() } },
        { upsert: true, new: true },
      ).lean<{ token: string }>();
      return row.token;
    } catch (error) {
      // Two upserts racing on a new job: the loser reads the winner's token.
      if ((error as { code?: number }).code !== 11000) throw error;
      const row = await JobPhotoLinkModel.findOne(filter).lean<{ token: string }>();
      if (!row) throw error;
      return row.token;
    }
  },

  /** The job a token opens, or null for one that names nothing. */
  async jobIdFor(token: string): Promise<string | null> {
    const row = await JobPhotoLinkModel.findOne({ token })
      .select({ jobId: 1 })
      .lean<{ jobId: Types.ObjectId }>();
    return row ? row.jobId.toHexString() : null;
  },

  /**
   * The job's UPLOADED photos, oldest first — the same set the portal shows.
   *
   * A photo whose bytes never reached storage has nothing to display, so it is
   * left out rather than shown as a broken image.
   */
  async uploadedPhotos(jobId: string): Promise<PhotoRow[]> {
    if (!mongoose.isValidObjectId(jobId)) return [];
    const rows = await JobPhotoModel.find({
      jobId: new Types.ObjectId(jobId),
      uploadedAt: { $ne: null },
      storageKey: { $nin: [null, ''] },
    })
      .select({ caption: 1, takenAt: 1, storageKey: 1 })
      .sort({ takenAt: 1 })
      .lean<Array<{ caption: string; takenAt: Date; storageKey: string }>>();
    return rows.map(({ caption, takenAt, storageKey }) => ({ caption, takenAt, storageKey }));
  },
};
