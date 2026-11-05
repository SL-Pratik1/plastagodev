import * as z from 'zod';
import { IsoDateTimeSchema, NonEmptyStringSchema, ObjectIdSchema } from './primitives.js';
import { RoleSchema } from './identity.js';
import { BrandIdSchema } from './party.js';

/**
 * User administration (M1.5 · W1, W2, W16).
 *
 * Extends the session's `AuthenticatedUser` with the fields only an
 * administrator needs: status, who invited them, when they last signed in, and
 * the scope their role is confined to.
 */
export const USER_STATUSES = ['active', 'invited', 'suspended'] as const;
export const UserStatusSchema = z.enum(USER_STATUSES).meta({ id: 'UserStatus' });
export type UserStatus = z.infer<typeof UserStatusSchema>;

export const USER_STATUS_LABELS: Record<UserStatus, string> = {
  active: 'Active',
  invited: 'Invited',
  suspended: 'Suspended',
};

export const UserListItemSchema = z
  .object({
    id: ObjectIdSchema,
    name: NonEmptyStringSchema,
    email: z.email().nullable(),
    mobile: z.string().nullable(),
    /**
     * The role this user is listed under — their main one.
     *
     * A user may hold more than one (see `roles`); this is the one the grid
     * groups and filters by, so a driver who also allocates still reads as a
     * driver in the list rather than appearing in two places.
     */
    role: RoleSchema,
    /**
     * Every role this user holds. Usually just `[role]`.
     *
     * Matt, 27:01: an allocator who covers a driver's shift when someone calls
     * in sick holds both, and switches between them.
     */
    roles: z.array(RoleSchema).min(1),
    status: UserStatusSchema,
    brandIds: z.array(BrandIdSchema),
    /** Set for the two customer roles — scopes the portal to one account. */
    accountId: ObjectIdSchema.nullable(),
    accountName: z.string().nullable(),
    lastSignedInAt: IsoDateTimeSchema.nullable(),
    createdAt: IsoDateTimeSchema,
  })
  .meta({ id: 'UserListItem' });

/** §9 — driver device registration, surfaced so a lost phone can be revoked. */
export const UserDeviceSchema = z
  .object({
    id: ObjectIdSchema,
    label: NonEmptyStringSchema,
    platform: z.enum(['ios', 'android', 'web']),
    lastSeenAt: IsoDateTimeSchema,
    /** §6A.8 — a stuck offline queue must be visible in the product. */
    pendingSyncActions: z.number().int().nonnegative(),
    lastSyncAt: IsoDateTimeSchema.nullable(),
  })
  .meta({ id: 'UserDevice' });

/** §9 — audit of all logins. */
export const UserSignInSchema = z
  .object({
    id: ObjectIdSchema,
    at: IsoDateTimeSchema,
    channel: z.enum(['email', 'sms']),
    // `failed-password` since staff passwords (2 Nov); `locked-out` covers both factors.
    outcome: z.enum(['success', 'failed-code', 'expired-code', 'locked-out', 'failed-password']),
    device: z.string(),
  })
  .meta({ id: 'UserSignIn' });

export const UserSchema = UserListItemSchema.extend({
  jobTitle: z.string().nullable(),
  invitedBy: z.string().nullable(),
  notes: z.string(),
  devices: z.array(UserDeviceSchema),
  recentSignIns: z.array(UserSignInSchema),
}).meta({ id: 'User' });

/**
 * Create/edit payload.
 *
 * One identifier field, matching the sign-in screen: office roles are reached by
 * email, site roles by mobile. Requiring both would block a supervisor who only
 * has a phone — which is most of them.
 */
export const UserDraftSchema = z
  .object({
    name: z.string().trim().min(2, 'Enter their full name').max(80),
    email: z.string().trim(),
    mobile: z.string().trim(),
    /** Their main role — what they are listed under. */
    role: RoleSchema,
    /**
     * Any extra roles beyond `role`. Almost always empty.
     *
     * The one case Matt confirmed is an allocator who also drives (27:01), and
     * he was explicit that no other pairing is needed (27:36) — so this is a
     * deliberate exception, not a general-purpose permission matrix.
     */
    additionalRoles: z.array(RoleSchema),
    jobTitle: z.string().trim().max(80),
    brandIds: z.array(BrandIdSchema).min(1, 'Choose at least one brand'),
    accountId: ObjectIdSchema.nullable(),
    notes: z.string().trim().max(500),
  })
  .meta({ id: 'UserDraft' });

/**
 * What happened to the message that was supposed to reach them (M1.5 · M8.4).
 *
 * ── Why the API reports this instead of staying silent ─────────────────────
 * Because "invitation sent" was a claim nobody could check. A user is created
 * whether or not the message got out — losing the account because a mail server
 * was down would be worse — so the office has to be told which of the two
 * happened, in the moment, while they still have the person on the phone.
 *
 * `skipped` is its own outcome and not a failure: a driver with no email and no
 * mobile is unreachable by design, and the honest answer is "nothing was sent",
 * not "sending failed".
 */
export const NOTICE_OUTCOMES = ['sent', 'failed', 'skipped', 'duplicate'] as const;
export const NoticeOutcomeSchema = z.enum(NOTICE_OUTCOMES).meta({ id: 'NoticeOutcome' });
export type NoticeOutcome = z.infer<typeof NoticeOutcomeSchema>;

export const InvitationResultSchema = z
  .object({
    outcome: NoticeOutcomeSchema,
    /** `null` when nothing was sent. */
    channel: z.enum(['email', 'sms']).nullable(),
    /** Redacted — `a•••••@example.com`. Safe to show and to log. */
    toMasked: z.string().nullable(),
    /** Why it did not go, in words the office can act on. */
    detail: z.string().nullable(),
  })
  .meta({ id: 'InvitationResult' });

/** The create response: the row for the grid, plus what reached the person. */
export const InvitedUserSchema = z
  .object({ user: UserListItemSchema, invitation: InvitationResultSchema })
  .meta({ id: 'InvitedUser' });

export type InvitationResult = z.infer<typeof InvitationResultSchema>;
export type InvitedUser = z.infer<typeof InvitedUserSchema>;

export type UserListItem = z.infer<typeof UserListItemSchema>;
export type UserDevice = z.infer<typeof UserDeviceSchema>;
export type UserSignIn = z.infer<typeof UserSignInSchema>;
export type User = z.infer<typeof UserSchema>;
export type UserDraft = z.infer<typeof UserDraftSchema>;
