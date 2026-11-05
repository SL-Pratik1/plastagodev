import { Schema, model, type InferSchemaType } from 'mongoose';

/**
 * Office staff passwords (Matt, 2 Nov) — three small collections, each
 * REFERENCING `users._id`, never embedded in the user document.
 *
 * ── Why not on the user ────────────────────────────────────────────────────
 * The user document is shared with Better Auth and read all over the product.
 * A password hash on it would be one careless projection away from a response
 * body. Kept apart, nothing that reads a user can ever carry one.
 *
 * ── Only digests are stored ────────────────────────────────────────────────
 * The password is an scrypt hash (Better Auth's own `hashPassword`). The link
 * and trusted-device secrets are SHA-256 digests of 32 random bytes: what is
 * emailed or put in a cookie is the only copy of the secret, so a read of
 * these collections yields nothing that signs anybody in.
 */

export const STAFF_CREDENTIALS_COLLECTION = 'staffcredentials';
export const PASSWORD_LINKS_COLLECTION = 'passwordlinks';
export const TRUSTED_DEVICES_COLLECTION = 'trusteddevices';

/** One office person's password, and the guess counter that locks it. */
const staffCredentialSchema = new Schema(
  {
    /** REFERENCE → `users._id`. One credential per person. */
    userId: { type: Schema.Types.ObjectId, required: true, ref: 'User' },
    passwordHash: { type: String, required: true },
    passwordSetAt: { type: Date, required: true },
    /** Wrong passwords since the last right one. Reset to 0 when it locks. */
    failedAttempts: { type: Number, required: true, default: 0, min: 0 },
    /** Set for 15 minutes after five wrong passwords in a row. */
    lockedUntil: { type: Date, default: null },
  },
  { collection: STAFF_CREDENTIALS_COLLECTION, timestamps: true, versionKey: false },
);
staffCredentialSchema.index({ userId: 1 }, { unique: true, name: 'user_unique' });

/**
 * A one-time link to set (an invitation, or a first password) or reset one.
 *
 * Single use and short-lived: 30 minutes for "Forgot password?", 72 hours for
 * an invitation, which may sit in an inbox over a weekend.
 */
const passwordLinkSchema = new Schema(
  {
    /** REFERENCE → `users._id`. */
    userId: { type: Schema.Types.ObjectId, required: true, ref: 'User' },
    tokenHash: { type: String, required: true },
    purpose: { type: String, required: true, enum: ['set', 'reset'] },
    expiresAt: { type: Date, required: true },
    /** Set the moment it is used — or retired because a newer one was sent. */
    usedAt: { type: Date, default: null },
    requestIp: { type: String, default: null },
    /** A day after it dies, so "expired" and "never existed" stay distinguishable meanwhile. */
    purgeAt: { type: Date, required: true },
  },
  { collection: PASSWORD_LINKS_COLLECTION, timestamps: true, versionKey: false },
);
passwordLinkSchema.index({ tokenHash: 1 }, { unique: true, name: 'token_unique' });
passwordLinkSchema.index({ userId: 1, createdAt: -1 }, { name: 'user_recent' });
passwordLinkSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0, name: 'purge_ttl' });

/**
 * "Trust this PC for 7 days" — the browser holds the secret in an httpOnly
 * cookie; this row says whose it is and until when. MongoDB deletes it once it
 * has expired.
 */
const trustedDeviceSchema = new Schema(
  {
    /** REFERENCE → `users._id`. */
    userId: { type: Schema.Types.ObjectId, required: true, ref: 'User' },
    tokenHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    /** What the person sees if a list of their trusted PCs is ever shown. */
    userAgent: { type: String, default: '' },
    ip: { type: String, default: null },
    lastUsedAt: { type: Date, default: null },
  },
  { collection: TRUSTED_DEVICES_COLLECTION, timestamps: true, versionKey: false },
);
trustedDeviceSchema.index({ tokenHash: 1 }, { unique: true, name: 'token_unique' });
trustedDeviceSchema.index({ userId: 1 }, { name: 'user' });
trustedDeviceSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'expiry_ttl' });

export type StaffCredentialDocument = InferSchemaType<typeof staffCredentialSchema>;
export const StaffCredentialModel = model('StaffCredential', staffCredentialSchema);
export const PasswordLinkModel = model('PasswordLink', passwordLinkSchema);
export const TrustedDeviceModel = model('TrustedDevice', trustedDeviceSchema);
