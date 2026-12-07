import * as z from 'zod';
import { IsoDateTimeSchema, MoneySchema } from './primitives.js';

/**
 * "Confirm before you book" — the three ticks on the customer's booking form,
 * and the words around them (client, 7 Dec: the box "needs to be
 * edited/editable").
 *
 * ── What is editable and what is not ──────────────────────────────────────
 * The WORDING: the title, the line under it, and each tick's label and hint.
 * Not the ticks themselves. There are always exactly three, and each answer is
 * stored against the same name it always was (`jobReady`, `truckAccessible`,
 * `freeOfContaminants` on `readinesscertifications`). Editing a label changes
 * what the customer reads, never what is recorded — so the readiness reports
 * and the futile review keep meaning the same thing.
 *
 * ── Why the fees are placeholders, not typed-in amounts ──────────────────
 * The box quoted "$120" and "$90" as text. Those are the futile and
 * contamination charges from Settings → Pricing → Additional charges, and a
 * rate card can give one customer its own price. Typed in, the box went on
 * promising $120 the day the charge became $135, and promised it to the one
 * customer on $100. `{futileFee}` and `{contaminationFee}` are filled in from
 * the CALLER's own card when the box is drawn, so the wording and the invoice
 * cannot disagree.
 *
 * ── Why the render lives here ──────────────────────────────────────────────
 * The API draws the box for the portal and the Settings screen draws the
 * preview. One function both import means the preview is exactly what a
 * customer will read — not a second implementation that drifts.
 */

/** The eight pieces of wording, in the order the box shows them. */
export const BOOKING_CONFIRMATION_FIELDS = [
  'title',
  'intro',
  'readyLabel',
  'readyHint',
  'accessLabel',
  'accessHint',
  'cleanLabel',
  'cleanHint',
] as const;

export type BookingConfirmationField = (typeof BOOKING_CONFIRMATION_FIELDS)[number];

/** The details the wording can drop in. Anything else in `{braces}` is refused. */
export const BOOKING_CONFIRMATION_PLACEHOLDERS = ['futileFee', 'contaminationFee'] as const;

export type BookingConfirmationPlaceholder = (typeof BOOKING_CONFIRMATION_PLACEHOLDERS)[number];

/** What each placeholder is, in the office's words — shown beside the insert buttons. */
export const BOOKING_CONFIRMATION_PLACEHOLDER_LABELS: Record<
  BookingConfirmationPlaceholder,
  string
> = {
  futileFee: 'The customer’s futile pickup fee',
  contaminationFee: 'The customer’s contamination charge',
};

/**
 * How long each piece may be. A label is one line beside a tick box on a
 * phone; the intro is a short paragraph. Generous enough for real wording,
 * short enough that nobody pastes the terms and conditions in.
 */
export const BOOKING_CONFIRMATION_MAX_LENGTH: Record<BookingConfirmationField, number> = {
  title: 80,
  intro: 400,
  readyLabel: 160,
  readyHint: 240,
  accessLabel: 160,
  accessHint: 240,
  cleanLabel: 160,
  cleanHint: 240,
};

/**
 * The wording the box shipped with — word for word what the booking form said
 * before 7 Dec, with the two amounts turned into placeholders. A field nobody
 * has edited reads from here, so changing a default in code reaches every
 * field still on it.
 */
export const DEFAULT_BOOKING_CONFIRMATIONS: Readonly<Record<BookingConfirmationField, string>> = {
  title: 'Confirm before you book',
  intro:
    'These three confirmations are recorded against your name and the time you made them. If the truck arrives and one of them is not true, a {futileFee} futile fee applies.',
  readyLabel: 'The plasterboard will be stacked and ready on this date',
  readyHint: "Not still on the walls, not behind other trades' materials.",
  accessLabel: 'A truck can get to the pile',
  accessHint: 'This is the single most common reason a pickup fails.',
  cleanLabel: 'The plasterboard is free of timber, insulation and other waste',
  cleanHint: 'Contaminated loads carry a {contaminationFee} charge and are photographed on site.',
};

/* ── Placeholders: finding the bad ones ─────────────────────────────────── */

/**
 * Anything in braces — `{futileFee}`, `{{futileFee}}`, `{ fee }`, `{}` — so a
 * near miss is reported rather than shown to a customer as literal braces.
 */
const BRACED = /\{+[^{}]*\}+/g;

const ALLOWED_LIST = BOOKING_CONFIRMATION_PLACEHOLDERS.map((name) => `{${name}}`).join(' or ');

function isPlaceholder(name: string): name is BookingConfirmationPlaceholder {
  return (BOOKING_CONFIRMATION_PLACEHOLDERS as readonly string[]).includes(name);
}

/**
 * What is wrong with the placeholders in one piece of wording, as sentences
 * fit for a toast — empty when nothing is. Each names the bad placeholder and
 * the ones that work.
 *
 * Double braces get their own message: the SMS and email templates use
 * `{{tag}}`, and somebody who edits both will type them here.
 */
export function bookingConfirmationPlaceholderProblems(text: string): string[] {
  const problems: string[] = [];
  for (const match of text.matchAll(BRACED)) {
    const token = match[0];
    const inner = token.replace(/^\{+/, '').replace(/\}+$/, '');
    if (token.startsWith('{{') || token.endsWith('}}')) {
      problems.push(
        isPlaceholder(inner.trim())
          ? `Use single braces: {${inner.trim()}}, not ${token}`
          : `${token} is not something this box can fill in — use ${ALLOWED_LIST}`,
      );
      continue;
    }
    if (!isPlaceholder(inner)) {
      problems.push(`${token} is not something this box can fill in — use ${ALLOWED_LIST}`);
    }
  }
  /*
   * A brace on its own — `{futileFee.` or `futileFee}` — is not a pair, so the
   * search above never sees it, and the customer would read it as typed
   * (final QA, 7 Dec). Whatever is left once every pair is taken out must
   * hold no brace at all.
   */
  if (/[{}]/.test(text.replace(BRACED, ''))) {
    problems.push(`A brace is not closed — write ${ALLOWED_LIST} in full`);
  }
  return [...new Set(problems)];
}

/** Every placeholder problem in a whole set of wording, against its field. */
export function bookingConfirmationIssues(
  values: Readonly<Record<BookingConfirmationField, string>>,
): Array<{ path: BookingConfirmationField; message: string }> {
  return BOOKING_CONFIRMATION_FIELDS.flatMap((field) =>
    bookingConfirmationPlaceholderProblems(values[field]).map((message) => ({
      path: field,
      message,
    })),
  );
}

/* ── Rendering ──────────────────────────────────────────────────────────── */

/** The two amounts the wording is filled in with — ex GST decimal strings, or null. */
export interface BookingConfirmationFees {
  futileFee: string | null;
  contaminationFee: string | null;
}

/**
 * An amount the way the box says it: "$120" when it is whole dollars, "$97.50"
 * when it is not, "$1,200" past a thousand. Ex GST, as the box has always
 * quoted it.
 *
 * Null for nothing to show — no amount, one that is not a number, or zero. A
 * "$0 futile fee" warns the customer about a cost that does not exist; the
 * wording reads better with no amount at all (see `renderBookingConfirmation`).
 */
export function formatBookingFee(amount: string | null | undefined): string | null {
  if (amount === null || amount === undefined) return null;
  if (!/^\d+(\.\d+)?$/.test(amount.trim())) return null;
  const cents = Math.round(Number(amount) * 100);
  if (cents <= 0) return null;
  const dollars = Math.floor(cents / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const rest = cents % 100;
  return rest === 0 ? `$${dollars}` : `$${dollars}.${String(rest).padStart(2, '0')}`;
}

/**
 * One piece of wording with its placeholders filled in.
 *
 * ── A fee with nothing to show ─────────────────────────────────────────────
 * Where a charge is missing from Settings, switched off, a percentage, or zero
 * on this customer's card, its placeholder is LEFT OUT and the spacing around
 * it tidied — never "$0", never "{futileFee}". The shipped wording was written
 * so that still reads: "…a {futileFee} futile fee applies" becomes "…a futile
 * fee applies", and "carry a {contaminationFee} charge" becomes "carry a
 * charge". The Settings screen says so beside the preview, so whoever edits
 * the wording can keep it reading that way.
 *
 * A placeholder this box does not know is left as it was — the API refuses to
 * save one, so only old or hand-made data could carry it.
 */
export function renderBookingConfirmation(text: string, fees: BookingConfirmationFees): string {
  let leftOut = false;
  const filled = text.replace(/\{(futileFee|contaminationFee)\}/g, (_token, name: string) => {
    const shown = formatBookingFee(name === 'futileFee' ? fees.futileFee : fees.contaminationFee);
    if (shown === null) leftOut = true;
    return shown ?? '';
  });
  if (!leftOut) return filled;
  return filled
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([.,;:!?)])/g, '$1')
    .replace(/\([ \t]+/g, '(')
    .trim();
}

/** All eight pieces at once. */
export function renderBookingConfirmations(
  text: Readonly<Record<BookingConfirmationField, string>>,
  fees: BookingConfirmationFees,
): Record<BookingConfirmationField, string> {
  return Object.fromEntries(
    BOOKING_CONFIRMATION_FIELDS.map((field) => [
      field,
      renderBookingConfirmation(text[field], fees),
    ]),
  ) as Record<BookingConfirmationField, string>;
}

/* ── Schemas ────────────────────────────────────────────────────────────── */

/**
 * One piece of wording as the Super Admin sends it: trimmed, within its
 * length, and with no placeholder this box cannot fill. `required` is for the
 * title and the three labels — a tick box with no words beside it asks the
 * customer to promise nothing. The intro and the hints may be blank.
 */
function wording(field: BookingConfirmationField, required: string | null) {
  const max = BOOKING_CONFIRMATION_MAX_LENGTH[field];
  const base = z
    .string({ error: required ?? 'Send this as text — it may be empty' })
    .trim()
    .max(max, `Keep this to ${String(max)} characters or fewer`);
  return (required === null ? base : base.min(1, required)).superRefine((text, ctx) => {
    for (const message of bookingConfirmationPlaceholderProblems(text)) {
      ctx.addIssue({ code: 'custom', message });
    }
  });
}

/** PUT /settings/booking-confirmations — all eight pieces, every time. */
export const BookingConfirmationWriteSchema = z
  .object({
    title: wording('title', 'Give the box a title'),
    intro: wording('intro', null),
    readyLabel: wording('readyLabel', 'Write what the first tick confirms'),
    readyHint: wording('readyHint', null),
    accessLabel: wording('accessLabel', 'Write what the second tick confirms'),
    accessHint: wording('accessHint', null),
    cleanLabel: wording('cleanLabel', 'Write what the third tick confirms'),
    cleanHint: wording('cleanHint', null),
  })
  .meta({ id: 'BookingConfirmationWrite' });

export type BookingConfirmationWrite = z.infer<typeof BookingConfirmationWriteSchema>;

/** The eight pieces as stored or shown — plain strings, placeholders and all. */
export const BookingConfirmationTextSchema = z
  .object({
    title: z.string(),
    intro: z.string(),
    readyLabel: z.string(),
    readyHint: z.string(),
    accessLabel: z.string(),
    accessHint: z.string(),
    cleanLabel: z.string(),
    cleanHint: z.string(),
  })
  .meta({ id: 'BookingConfirmationText' });

export type BookingConfirmationText = z.infer<typeof BookingConfirmationTextSchema>;

/**
 * GET /settings/booking-confirmations — what the Super Admin's editor needs.
 *
 * `standardFees` are the Settings prices, for the preview. Each customer's
 * own card may differ; the screen says so.
 */
export const BookingConfirmationSettingsSchema = z
  .object({
    /** What the box says now: each edited piece, else its default. */
    current: BookingConfirmationTextSchema,
    /** The shipped wording, for "Reset to default" and to compare against. */
    defaults: BookingConfirmationTextSchema,
    /** Which pieces differ from their default. */
    customised: z.object({
      title: z.boolean(),
      intro: z.boolean(),
      readyLabel: z.boolean(),
      readyHint: z.boolean(),
      accessLabel: z.boolean(),
      accessHint: z.boolean(),
      cleanLabel: z.boolean(),
      cleanHint: z.boolean(),
    }),
    /** No piece edited — the box reads exactly as shipped. */
    isDefault: z.boolean(),
    /** The Settings prices, ex GST. Null where the charge is missing, off, or a percentage. */
    standardFees: z.object({
      futileFee: MoneySchema.nullable(),
      contaminationFee: MoneySchema.nullable(),
    }),
    /** Who last saved or reset it, and when. Null until somebody has. */
    updatedBy: z.string().nullable(),
    updatedAt: IsoDateTimeSchema.nullable(),
  })
  .meta({ id: 'BookingConfirmationSettings' });

export type BookingConfirmationSettings = z.infer<typeof BookingConfirmationSettingsSchema>;

/**
 * GET /portal/booking-confirmations — the box as THIS customer reads it:
 * every placeholder already filled in from their own rate card.
 *
 * The two fees travel with it so other portal screens ("a $120 futile fee
 * applies") quote the same amounts without a second call.
 */
export const PortalBookingConfirmationsSchema = z
  .object({
    title: z.string(),
    intro: z.string(),
    readyLabel: z.string(),
    readyHint: z.string(),
    accessLabel: z.string(),
    accessHint: z.string(),
    cleanLabel: z.string(),
    cleanHint: z.string(),
    /** Ex GST — their card's price, else the standard one. Null: missing, off, or a percentage. */
    futileFee: MoneySchema.nullable(),
    contaminationFee: MoneySchema.nullable(),
    /** "$120" / "$97.50" — null when there is no amount to show (zero included). */
    futileFeeDisplay: z.string().nullable(),
    contaminationFeeDisplay: z.string().nullable(),
  })
  .meta({ id: 'PortalBookingConfirmations' });

export type PortalBookingConfirmations = z.infer<typeof PortalBookingConfirmationsSchema>;
