import { Schema, model } from 'mongoose';

export const JOB_PHOTO_LINKS_COLLECTION = 'jobphotolinks';

/**
 * A job's public photo link (Matt, 2 Nov) — "Photos for this job are available
 * at: …", printed on every invoice raised against the job.
 *
 * ── Why its own collection ─────────────────────────────────────────────────
 * The link is a capability, not a property of the job: whoever holds the token
 * can see the photos without signing in. Keeping it in its own small
 * collection, pointing at the job by id, keeps that capability out of every job
 * read — a job list or an export must never carry a token that opens its
 * photos to the world.
 *
 * ── Why it never expires ──────────────────────────────────────────────────
 * The user's decision (2 Nov): invoices are kept for years, and an accounts
 * clerk checking a collection months later must still see it. What protects
 * the page is the token — 32 random bytes, which nobody can guess.
 */
const jobPhotoLinkSchema = new Schema(
  {
    /** REFERENCE → `jobs._id`. One link per job, made the first time it is needed. */
    jobId: { type: Schema.Types.ObjectId, required: true, ref: 'Job' },
    /** 43 URL-safe characters (32 random bytes). The whole of the access check. */
    token: { type: String, required: true },
  },
  { collection: JOB_PHOTO_LINKS_COLLECTION, timestamps: true, versionKey: false },
);

/** One link per job — so a reprint of the invoice prints the same link. */
jobPhotoLinkSchema.index({ jobId: 1 }, { unique: true, name: 'job_unique' });

/** The public page's only lookup. */
jobPhotoLinkSchema.index({ token: 1 }, { unique: true, name: 'token_unique' });

export const JobPhotoLinkModel = model('JobPhotoLink', jobPhotoLinkSchema);
