import {
  BOOKING_CONFIRMATION_FIELDS,
  BookingConfirmationWriteSchema,
  DEFAULT_BOOKING_CONFIRMATIONS,
  formatBookingFee,
  renderBookingConfirmations,
  type BookingConfirmationField,
  type BookingConfirmationSettings,
  type BookingConfirmationText,
  type BookingConfirmationWrite,
  type FieldIssue,
  type PortalBookingConfirmations,
  type Role,
} from '@plastago/shared';
import { AppError } from '../../lib/app-error.js';
import { logger } from '../../lib/logger.js';
import { settingsRepository } from '../settings/settings.repository.js';
import {
  bookingConfirmationRepository,
  type StoredBookingConfirmationText,
  type StoredBookingConfirmations,
} from './booking-confirmation.repository.js';

const log = logger.child({ module: 'booking-confirmations' });

/**
 * "Confirm before you book" (client, 7 Dec: the box on the booking form
 * "needs to be edited/editable").
 *
 * ── Who may do what ─────────────────────────────────────────────────────────
 * Changing the wording is a Super Admin's — it is a promise every customer
 * makes on every booking, and the futile fee is charged on the strength of it.
 * The route says so and this says it again (§6A double gate).
 *
 * Reading the box as a customer sees it is open to both customer roles, and
 * harmless for the office (who get the standard prices — they have no card).
 * Site supervisors see the amounts here, as they always have: the box is a
 * warning about a fee, not a price list, and a warning without its amount
 * protects nobody.
 *
 * ── Where the amounts come from ───────────────────────────────────────────
 * `futile-pickup` and `contamination` in Settings → Pricing → Additional
 * charges, priced for the CALLER's rate card: the card's own price where it
 * has one, the standard price otherwise — the same lookup that prices the
 * charge onto a job (`findAdditionalServiceForCard`), so the box quotes what
 * the invoice will say. Ex GST, as the box always quoted them.
 *
 * A charge that is missing, switched off or a percentage has no amount to
 * quote: its fee is null and the wording leaves the amount out ("a futile fee
 * applies") — see `renderBookingConfirmation` in `@plastago/shared`.
 */

export interface Caller {
  userId: string;
  name: string;
  roles: readonly Role[];
  /** From the SESSION — null for the office. */
  accountId: string | null;
}

const FUTILE_CODE = 'futile-pickup';
const CONTAMINATION_CODE = 'contamination';

export const bookingConfirmationService = {
  /** The editor's view: current wording, the defaults, and the standard fees for the preview. */
  async get(caller: Caller): Promise<BookingConfirmationSettings> {
    assertSuperAdmin(caller);
    return readSettings();
  },

  async save(
    input: BookingConfirmationWrite,
    caller: Caller,
  ): Promise<BookingConfirmationSettings> {
    assertSuperAdmin(caller);
    const valid = assertValid(input);
    await bookingConfirmationRepository.save(toStored(valid), {
      userId: caller.userId,
      name: caller.name,
    });
    log.info(
      { by: caller.name, customised: customisedFields(toStored(valid)) },
      'booking confirmations saved',
    );
    return readSettings();
  },

  /** Every piece back on the shipped wording. The row stays, so the byline says who. */
  async reset(caller: Caller): Promise<BookingConfirmationSettings> {
    assertSuperAdmin(caller);
    await bookingConfirmationRepository.save(allDefault(), {
      userId: caller.userId,
      name: caller.name,
    });
    log.info({ by: caller.name }, 'booking confirmations reset to the default wording');
    return readSettings();
  },

  /**
   * The box as THIS customer reads it — every placeholder filled in from their
   * own card. The account comes from the session and nowhere else.
   */
  async forPortal(caller: Caller): Promise<PortalBookingConfirmations> {
    const rateCardId = caller.accountId
      ? await bookingConfirmationRepository.accountRateCardId(caller.accountId)
      : null;

    const [stored, futileFee, contaminationFee] = await Promise.all([
      bookingConfirmationRepository.read(),
      feeOf(FUTILE_CODE, rateCardId),
      feeOf(CONTAMINATION_CODE, rateCardId),
    ]);

    return {
      ...renderBookingConfirmations(currentOf(stored), { futileFee, contaminationFee }),
      futileFee,
      contaminationFee,
      futileFeeDisplay: formatBookingFee(futileFee),
      contaminationFeeDisplay: formatBookingFee(contaminationFee),
    };
  },
};

/* ── Pieces ─────────────────────────────────────────────────────────────── */

function assertSuperAdmin(caller: Caller): void {
  if (!caller.roles.includes('super-admin')) {
    throw AppError.forbidden('Only a super admin can change the booking form’s confirmations');
  }
}

/**
 * The route validated the body already; this is the service's own check, so
 * a caller that skips the route cannot store a box with no title or a
 * placeholder nothing fills. Issues carry the bare field name — the form
 * marks that field.
 */
function assertValid(input: BookingConfirmationWrite): BookingConfirmationWrite {
  const parsed = BookingConfirmationWriteSchema.safeParse(input);
  if (parsed.success) return parsed.data;

  const issues: FieldIssue[] = parsed.error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
  throw AppError.validation(issues[0]?.message ?? 'Check the booking form’s wording', issues);
}

/** A piece the same as its default is stored as null — it then follows the default. */
function toStored(input: BookingConfirmationWrite): StoredBookingConfirmationText {
  return Object.fromEntries(
    BOOKING_CONFIRMATION_FIELDS.map((field) => [
      field,
      input[field] === DEFAULT_BOOKING_CONFIRMATIONS[field] ? null : input[field],
    ]),
  ) as StoredBookingConfirmationText;
}

function allDefault(): StoredBookingConfirmationText {
  return Object.fromEntries(
    BOOKING_CONFIRMATION_FIELDS.map((field) => [field, null]),
  ) as StoredBookingConfirmationText;
}

function customisedFields(stored: StoredBookingConfirmationText): BookingConfirmationField[] {
  return BOOKING_CONFIRMATION_FIELDS.filter((field) => stored[field] !== null);
}

/** Each piece: the Super Admin's text, else the default. */
function currentOf(stored: StoredBookingConfirmations | null): BookingConfirmationText {
  return Object.fromEntries(
    BOOKING_CONFIRMATION_FIELDS.map((field) => [
      field,
      stored?.text[field] ?? DEFAULT_BOOKING_CONFIRMATIONS[field],
    ]),
  ) as BookingConfirmationText;
}

/**
 * One charge's amount for one card, ex GST — or null when there is no amount
 * the box could honestly quote: the charge is missing from Settings, switched
 * off, or a percentage (a percentage of what, before the job exists?).
 */
async function feeOf(code: string, rateCardId: string | null): Promise<string | null> {
  const service = await settingsRepository.findAdditionalServiceForCard(code, rateCardId);
  if (!service || !service.active || service.kind !== 'fixed') return null;
  return service.value;
}

async function readSettings(): Promise<BookingConfirmationSettings> {
  const [stored, futileFee, contaminationFee] = await Promise.all([
    bookingConfirmationRepository.read(),
    feeOf(FUTILE_CODE, null),
    feeOf(CONTAMINATION_CODE, null),
  ]);
  const customised = Object.fromEntries(
    BOOKING_CONFIRMATION_FIELDS.map((field) => [field, (stored?.text[field] ?? null) !== null]),
  ) as Record<BookingConfirmationField, boolean>;

  return {
    current: currentOf(stored),
    defaults: { ...DEFAULT_BOOKING_CONFIRMATIONS },
    customised,
    isDefault: Object.values(customised).every((edited) => !edited),
    standardFees: { futileFee, contaminationFee },
    updatedBy: stored?.updatedBy ?? null,
    updatedAt: stored?.updatedAt ? stored.updatedAt.toISOString() : null,
  };
}
