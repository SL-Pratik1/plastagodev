import type { AuthChannel, AuthenticatedUser, BrandId, Role, UserStatus } from '@plastago/shared';
import mongoose, { Types } from 'mongoose';
import { getMongoDb } from '../../db/mongo.js';
import { logger } from '../../lib/logger.js';
import { BrandModel } from '../brands/brand.model.js';
import { FreightItemModel } from '../freight-items/freight-item.model.js';
import {
  EmailSendSettingModel,
  EmailTemplateModel,
} from '../email-templates/email-template.model.js';
import { SmsSendSettingModel, SmsTemplateModel } from '../sms-templates/sms-template.model.js';
import {
  FreightItemPriceModel,
  FreightItemRateModel,
  RateCardServicePriceModel,
} from '../settings/settings.model.js';
import { InvoiceChangeModel } from '../invoices/invoice.model.js';
import { JobModel } from '../jobs/job.model.js';
import {
  PickupReportSendModel,
  PickupReportSettingModel,
} from '../reports/pickup-report-email.model.js';
import { DriverLocationModel } from '../tracking/tracking.model.js';
import { XeroContactLinkModel } from '../xero/xero.model.js';
import {
  AuthChallengeModel,
  COLLECTION_VALIDATORS,
  UserModel,
  type AuthChallengeDocument,
} from './auth.model.js';
import { PasswordLinkModel, StaffCredentialModel, TrustedDeviceModel } from './password.model.js';

const log = logger.child({ module: 'auth-repository' });

/**
 * A user as the service consumes it: the session's `AuthenticatedUser` plus the
 * one field the service needs but the browser must not be handed on the sign-in
 * path — `status`, which decides whether they get in at all.
 */
export interface UserRecord extends AuthenticatedUser {
  status: UserStatus;
}

/**
 * Better Auth's own session collection — its default model name, which this
 * app does not override (only `user.modelName` is set, in `better-auth.ts`).
 */
const SESSIONS_COLLECTION = 'session';

/** The challenge state the service reasons about. No Mongo types escape. */
export interface ChallengeRecord {
  challengeId: string;
  channel: AuthChannel;
  identifier: string;
  userId: string | null;
  sentTo: string;
  expiresAt: Date;
  resendAvailableAt: Date;
  attemptsRemaining: number;
  consumedAt: Date | null;
  decoy: boolean;
  /** `second-factor` after a correct staff password — see `auth.model.ts`. */
  purpose: ChallengePurpose;
}

export type ChallengePurpose = 'sign-in' | 'second-factor';

export interface CreateChallengeInput {
  channel: AuthChannel;
  identifier: string;
  userId: string | null;
  sentTo: string;
  expiresAt: Date;
  resendAvailableAt: Date;
  attemptsRemaining: number;
  decoy: boolean;
  requestIp: string | null;
  purgeAt: Date;
  /** Defaults to `sign-in`. */
  purpose?: ChallengePurpose;
}

/** Shape of a `.lean()` user document. `strict: false` means there may be more. */
interface RawUser {
  _id: mongoose.Types.ObjectId;
  name: string;
  email: string | null;
  phoneNumber: string | null;
  role: Role;
  roles: Role[];
  status: UserStatus;
  jobTitle: string | null;
  brandIds: mongoose.Types.ObjectId[];
  accountId: mongoose.Types.ObjectId | null;
  lastSignedInAt: Date | null;
}

/**
 * Repository layer — the ONLY file in this domain that touches Mongoose
 * (§6A.3 #5).
 *
 * It also owns the translation between storage names and contract names, so the
 * service never sees a Mongo document: `_id` becomes `id`, `phoneNumber`
 * becomes `mobile`, and `Date` becomes an ISO string. A service that had to
 * know about `phoneNumber` would be a service coupled to a plugin's schema.
 */
export const authRepository = {
  // ── Identity resolution ───────────────────────────────────────────────────

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const raw = await UserModel.findOne({ email: email.toLowerCase() }).lean<RawUser>().exec();
    return raw ? toUserRecord(raw) : null;
  },

  async findUserByMobile(mobile: string): Promise<UserRecord | null> {
    const raw = await UserModel.findOne({ phoneNumber: mobile }).lean<RawUser>().exec();
    return raw ? toUserRecord(raw) : null;
  },

  async findUserById(id: string): Promise<UserRecord | null> {
    if (!mongoose.isValidObjectId(id)) return null;
    const raw = await UserModel.findById(id).lean<RawUser>().exec();
    return raw ? toUserRecord(raw) : null;
  },

  /**
   * The role this SESSION is working as, or `null` for the person's usual one.
   *
   * ── Why the session and not the user ──────────────────────────────────────
   * Matt, 27:01 — the driver manager covers a sick driver's shift, so he moves
   * between the console and the run sheet. The choice has to survive a reload
   * and the jump to the driver app's origin (§6A.5), a full page load that
   * discards anything held in a tab — so it lives on the server. It was stored
   * on the USER, and that was wrong twice over: a switch on his phone sent the
   * console on his office PC to the driver app too, and a session that simply
   * expired on Friday left Monday's fresh sign-in landing on an empty run
   * sheet. On the session, each device keeps its own choice, and a new sign-in
   * starts clean because it is a new session.
   *
   * All three surfaces talk to one API, so one browser holds one session
   * across the console and the driver app — which is what the jump needs.
   *
   * ⚠️ NOT a permission. Every server-side gate reads `roles`; this only
   * decides where they land and what the shell shows. No validation here —
   * whether the role is one they hold is a rule, and rules live in the service.
   */
  async findSessionState(
    sessionId: string,
  ): Promise<{ activeRole: Role | null; passwordVerified: boolean }> {
    if (!mongoose.isValidObjectId(sessionId)) return { activeRole: null, passwordVerified: false };

    /*
     * ONE read for both facts — this runs on every authenticated request.
     *
     * `passwordVerifiedAt` (2 Nov) says the session was opened with a staff
     * PASSWORD; only such a session carries an office role — see
     * `auth/staff-login-policy.ts`. Like `activeRole` it is a field of ours on
     * Better Auth's row, written by a targeted `$set`.
     */
    const row = await getMongoDb()
      .collection(SESSIONS_COLLECTION)
      .findOne(
        { _id: new mongoose.Types.ObjectId(sessionId) },
        { projection: { activeRole: 1, passwordVerifiedAt: 1 } },
      );

    return {
      activeRole: (row?.activeRole as Role | null | undefined) ?? null,
      passwordVerified: row?.passwordVerifiedAt instanceof Date,
    };
  },

  /**
   * Marks the session Better Auth just minted as password-verified. Found by
   * its TOKEN — the one thing the sign-in call hands back — and stamped once.
   */
  async markSessionPasswordVerified(token: string, at: Date): Promise<boolean> {
    const result = await getMongoDb()
      .collection(SESSIONS_COLLECTION)
      .updateOne({ token }, { $set: { passwordVerifiedAt: at } });
    return result.matchedCount === 1;
  },

  /** Ends one session by its token — one a sign-in opened but must not keep. */
  async deleteSessionByToken(token: string): Promise<void> {
    await getMongoDb().collection(SESSIONS_COLLECTION).deleteOne({ token });
  },

  /**
   * Signs a person out everywhere — after a password change, so a session on
   * a lost laptop or an old browser ends with the old password. Better Auth
   * stores `userId` as an ObjectId; it re-reads the row on every request, so a
   * deleted session is refused on its next use.
   */
  async deleteSessionsForUser(userId: string): Promise<number> {
    if (!mongoose.isValidObjectId(userId)) return 0;
    const result = await getMongoDb()
      .collection(SESSIONS_COLLECTION)
      .deleteMany({ userId: new mongoose.Types.ObjectId(userId) });
    return result.deletedCount;
  },

  /**
   * Hint emails ("office staff sign in with a password") sent to this address
   * lately. Decoy challenges, because no code was sent — counted so the
   * portal's code form cannot be used to flood a staff inbox with them.
   */
  async countRecentDecoys(identifier: string, since: Date): Promise<number> {
    return AuthChallengeModel.countDocuments({
      identifier,
      decoy: true,
      createdAt: { $gte: since },
    }).exec();
  },

  /** Records the role this session is working as, or clears it with `null`. */
  async setSessionActiveRole(sessionId: string, role: Role | null): Promise<void> {
    if (!mongoose.isValidObjectId(sessionId)) return;

    // A targeted `$set` on one field Better Auth does not know about. Its own
    // writes to the session (the rolling expiry) are `$set`s too, so neither
    // side overwrites the other.
    await getMongoDb()
      .collection(SESSIONS_COLLECTION)
      .updateOne({ _id: new mongoose.Types.ObjectId(sessionId) }, { $set: { activeRole: role } });
  },

  /**
   * Records a successful sign-in.
   *
   * A targeted `$set`, never a document save — see the warning in
   * `auth.model.ts`. `timestamps: false` because `updatedAt` should mean "this
   * person's record was edited", not "this person signed in"; otherwise the
   * users grid shows every driver as freshly modified each morning.
   */
  async markSignedIn(userId: string, at: Date): Promise<void> {
    await UserModel.updateOne(
      { _id: new mongoose.Types.ObjectId(userId) },
      { $set: { lastSignedInAt: at } },
      { timestamps: false },
    ).exec();

    /*
     * First sign-in ends the invitation (M1.5).
     *
     * ── Why this is a second, filtered update ──────────────────────────────
     * `invited` means "we have sent them access and do not yet know it reached
     * them". Signing in is the proof, so leaving the status alone made the grid
     * read "Never — invitation pending" for people who had been working in the
     * product for weeks, and made the Resend button offer to chase them.
     *
     * The filter carries `status: 'invited'` so this can only ever close an
     * invitation. An unconditional `$set` would quietly reactivate a suspended
     * account — a privilege change performed by a sign-in, which is exactly the
     * kind of thing that must never be a side effect.
     */
    await UserModel.updateOne(
      { _id: new mongoose.Types.ObjectId(userId), status: 'invited' },
      { $set: { status: 'active' } },
      { timestamps: false },
    ).exec();
  },

  // ── Challenges ────────────────────────────────────────────────────────────

  async createChallenge(input: CreateChallengeInput): Promise<ChallengeRecord> {
    const created = await AuthChallengeModel.create({
      channel: input.channel,
      identifier: input.identifier,
      userId: input.userId ? new mongoose.Types.ObjectId(input.userId) : null,
      sentTo: input.sentTo,
      expiresAt: input.expiresAt,
      resendAvailableAt: input.resendAvailableAt,
      attemptsRemaining: input.attemptsRemaining,
      decoy: input.decoy,
      purpose: input.purpose ?? 'sign-in',
      requestIp: input.requestIp,
      purgeAt: input.purgeAt,
    });

    return toChallengeRecord(
      created.toObject<AuthChallengeDocument & { _id: mongoose.Types.ObjectId }>(),
    );
  },

  async findChallenge(challengeId: string): Promise<ChallengeRecord | null> {
    // An id from an untrusted body. Without this guard Mongoose raises a
    // CastError, which would surface as a 500 for what is really "not found".
    if (!mongoose.isValidObjectId(challengeId)) return null;

    const raw = await AuthChallengeModel.findById(challengeId)
      .lean<AuthChallengeDocument & { _id: mongoose.Types.ObjectId }>()
      .exec();

    return raw ? toChallengeRecord(raw) : null;
  },

  /**
   * Spends one attempt and reports what is left.
   *
   * `findOneAndUpdate` with `$inc` so the decrement is atomic: two verify
   * requests racing on the same challenge must consume two attempts, not one.
   * `attemptsRemaining: { $gt: 0 }` in the filter means a burned challenge
   * cannot go negative and matches nothing instead.
   */
  async spendAttempt(challengeId: string): Promise<number | null> {
    if (!mongoose.isValidObjectId(challengeId)) return null;

    const updated = await AuthChallengeModel.findOneAndUpdate(
      { _id: new mongoose.Types.ObjectId(challengeId), attemptsRemaining: { $gt: 0 } },
      { $inc: { attemptsRemaining: -1 } },
      { new: true, projection: { attemptsRemaining: 1 } },
    )
      .lean<{ attemptsRemaining: number }>()
      .exec();

    return updated ? updated.attemptsRemaining : null;
  },

  /**
   * Marks a challenge as spent, atomically.
   *
   * Returns false when it was ALREADY consumed, which is the guard against one
   * code being redeemed twice — two requests arriving together, or a replayed
   * one. Only the caller that flips it from null gets a session.
   */
  async consumeChallenge(challengeId: string, at: Date): Promise<boolean> {
    if (!mongoose.isValidObjectId(challengeId)) return false;

    const result = await AuthChallengeModel.updateOne(
      { _id: new mongoose.Types.ObjectId(challengeId), consumedAt: null },
      { $set: { consumedAt: at } },
    ).exec();

    return result.modifiedCount === 1;
  },

  /**
   * Extends a challenge after a resend, and refills its attempts.
   *
   * `requestIp` is overwritten rather than appended: the useful fact for the
   * sign-in audit (§9) is where the code was last sent from, and a full history
   * of resend addresses belongs in the audit collection (M1.6), not here.
   */
  async refreshChallenge(
    challengeId: string,
    values: {
      expiresAt: Date;
      resendAvailableAt: Date;
      attemptsRemaining: number;
      purgeAt: Date;
      requestIp: string | null;
    },
  ): Promise<void> {
    await AuthChallengeModel.updateOne(
      { _id: new mongoose.Types.ObjectId(challengeId) },
      { $set: values },
    ).exec();
  },

  /**
   * How many codes this identifier has been sent recently.
   *
   * Throttling per identifier as well as per IP is the point: an IP limit alone
   * is defeated by a handful of proxies, and the cost being protected against
   * is a real one — an SMS to a driver's phone is billed, and a flood of them
   * is both an expense and harassment of whoever owns that number.
   */
  async countRecentSends(identifier: string, since: Date): Promise<number> {
    return AuthChallengeModel.countDocuments({
      identifier,
      decoy: false,
      createdAt: { $gte: since },
    }).exec();
  },

  // ── Schema and seed ───────────────────────────────────────────────────────

  /**
   * Applies the `$jsonSchema` validators (§6A.3 #4).
   *
   * `collMod` on an existing collection, `create` when it does not exist yet.
   * Idempotent, so it runs on every boot: a validator that has to be applied by
   * hand is a validator that is missing in one environment.
   */
  async ensureSchemaValidators(): Promise<void> {
    const db = getMongoDb();
    const existing = new Set(
      await db
        .listCollections({}, { nameOnly: true })
        .toArray()
        .then((all) => all.map((c) => c.name)),
    );

    for (const { collection, schema } of COLLECTION_VALIDATORS) {
      const options = {
        validator: { $jsonSchema: schema },
        // `warn` would let bad documents in and only mention it. If a write
        // breaks the shape, the write is the bug.
        validationLevel: 'strict',
        validationAction: 'error',
      };

      try {
        if (existing.has(collection)) {
          await db.command({ collMod: collection, ...options });
        } else {
          try {
            await db.createCollection(collection, options);
          } catch (error) {
            /*
             * ⚠️ `NamespaceExists` (48): Mongoose created the collection between
             * the listing above and this call — its models auto-create on
             * connect. Seen on a fresh database once validators began running
             * before the indexes (2 Nov). Apply the validator to what is there
             * instead of skipping it with a warning.
             */
            if ((error as { code?: unknown }).code !== 48) throw error;
            await db.command({ collMod: collection, ...options });
          }
        }
        log.debug({ collection }, 'jsonSchema validator applied');
      } catch (error) {
        // Never fatal: an Atlas user without `collMod` rights should not stop
        // the API from serving. Mongoose still validates our own writes.
        log.warn({ err: error, collection }, 'could not apply jsonSchema validator');
      }
    }
  },

  /*
   * There is no `seedBrands` any more. Brands are records the office creates
   * (2 Nov); the boot-time migration makes sure there is always at least one.
   */

  /**
   * True when every id points at a brand that exists and is not archived.
   *
   * The guard to call before writing a `brandIds` reference: Mongo will not
   * check a foreign key for us (§6A.3), so "this user belongs to a brand that
   * was never created" is a state only application code can prevent. An
   * archived brand is refused too — nobody new is put on a retired letterhead.
   */
  async brandsExist(brandIds: readonly BrandId[]): Promise<boolean> {
    if (brandIds.length === 0) return true;
    const unique = [...new Set(brandIds)];
    if (!unique.every((id) => Types.ObjectId.isValid(id))) return false;
    const found = await BrandModel.countDocuments({
      _id: { $in: unique.map((id) => new Types.ObjectId(id)) },
      active: true,
    }).exec();
    return found === unique.length;
  },

  /**
   * Creates any missing indexes (§6A.3 #6).
   *
   * Additive only. An index whose OPTIONS have changed — `sparse` becoming
   * partial, say — cannot be modified in place: Mongo answers
   * `IndexOptionsConflict`, and the existing index stays as it was. Dropping and
   * rebuilding one is a migration with a real cost on a populated collection, so
   * this reports the conflict loudly rather than doing it silently at boot.
   */
  async createIndexes(): Promise<void> {
    const models = [
      { name: 'users', model: UserModel },
      { name: 'authchallenges', model: AuthChallengeModel },
      { name: 'brands', model: BrandModel },
      // Staff passwords (2 Nov): the unique and expiry indexes are load-bearing.
      { name: 'staffcredentials', model: StaffCredentialModel },
      { name: 'passwordlinks', model: PasswordLinkModel },
      { name: 'trusteddevices', model: TrustedDeviceModel },
      // Freight items (2 Nov): one name, one item per role, one price per item per rate row.
      { name: 'freightitems', model: FreightItemModel },
      { name: 'freightitemprices', model: FreightItemPriceModel },
      // One edit per email (2 Nov).
      { name: 'emailtemplates', model: EmailTemplateModel },
      // One "Keep a copy" choice per email (16 Nov).
      { name: 'emailsendsettings', model: EmailSendSettingModel },
      // One edit per text (5 Nov).
      { name: 'smstemplates', model: SmsTemplateModel },
      // One On/Off switch per text (16 Nov).
      { name: 'smssendsettings', model: SmsSendSettingModel },
      // One price per additional charge per rate card (16 Nov).
      { name: 'ratecardserviceprices', model: RateCardServicePriceModel },
      // A Multi Rate item's own figures per zone-rate row (16 Nov).
      { name: 'freightitemrates', model: FreightItemRateModel },
      // An invoice's changes, read newest first (16 Nov).
      { name: 'invoicechanges', model: InvoiceChangeModel },
      // The monthly pickup report email (16 Nov): one setting per customer,
      // and the once-a-month guarantee on the automatic send.
      { name: 'pickupreportsettings', model: PickupReportSettingModel },
      { name: 'pickupreportsends', model: PickupReportSendModel },
      // The live driver map (25 Nov) — including the 7-day expiry.
      { name: 'driverlocations', model: DriverLocationModel },
      // One Xero contact link per customer (27 Nov) — the unique index is load-bearing.
      { name: 'xerocontactlinks', model: XeroContactLinkModel },
      // The PO index the jobs search's `$or` needs before any word search works (Dec).
      { name: 'jobs', model: JobModel },
    ] as const;

    for (const { name, model } of models) {
      try {
        await model.createIndexes();
      } catch (error) {
        if (isIndexConflict(error)) {
          log.error(
            { collection: name, err: error },
            'an existing index conflicts with the schema and was NOT changed — ' +
              'drop it and re-create it as a migration',
          );
          continue;
        }
        throw error;
      }
    }
  },
};

/** `IndexOptionsConflict` (85) and `IndexKeySpecsConflict` (86). */
function isIndexConflict(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return code === 85 || code === 86;
}

function toUserRecord(raw: RawUser): UserRecord {
  return {
    id: raw._id.toHexString(),
    name: raw.name,
    email: raw.email ?? null,
    // The rename happens here and nowhere else.
    mobile: raw.phoneNumber ?? null,
    role: raw.role,
    roles: raw.roles,
    status: raw.status,
    jobTitle: raw.jobTitle ?? null,
    brandIds: (raw.brandIds ?? []).map((id) => id.toString()),
    accountId: raw.accountId ? raw.accountId.toHexString() : null,
    lastSignedInAt: raw.lastSignedInAt ? raw.lastSignedInAt.toISOString() : null,
  };
}

function toChallengeRecord(
  raw: AuthChallengeDocument & { _id: mongoose.Types.ObjectId },
): ChallengeRecord {
  return {
    challengeId: raw._id.toHexString(),
    channel: raw.channel,
    identifier: raw.identifier,
    userId: raw.userId ? raw.userId.toHexString() : null,
    sentTo: raw.sentTo,
    expiresAt: raw.expiresAt,
    resendAvailableAt: raw.resendAvailableAt,
    attemptsRemaining: raw.attemptsRemaining,
    consumedAt: raw.consumedAt ?? null,
    decoy: raw.decoy,
    // Rows from before staff passwords carry none — they were all plain sign-ins.
    purpose: raw.purpose ?? 'sign-in',
  };
}
