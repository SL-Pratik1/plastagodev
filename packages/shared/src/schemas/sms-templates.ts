import * as z from 'zod';

/**
 * SMS templates (Matt, 5 Nov: "edit/customize outgoing SMS Templates too").
 *
 * The text-message twin of `email-templates.ts`: the same tags, the same
 * Super-Admin-only editing, and only the edited ones are stored.
 *
 * ── How a text is written ──────────────────────────────────────────────────
 * Plain text. `{{tag}}` drops in a detail. A line whose detail has nothing to
 * show this time is left out, and lines are joined with a space — so an
 * optional detail sits on a line of its own. A blank line starts a new line in
 * the text itself.
 *
 * ── Why it says how many SMS ───────────────────────────────────────────────
 * Every 160 characters is another SMS, billed again. Curly quotes, dashes and
 * the ² of m² are swapped for plain ones before sending, because one of them
 * would otherwise cut a single SMS to 70 characters.
 */
export const SMS_TEMPLATE_KEYS = [
  // Customers
  'job-booked',
  'job-en-route',
  'job-completed',
  'pickup-reminder',
  'job-futile',
  'job-cancelled',
  'job-moved',
  // Drivers
  'driver-job-cancelled',
  'driver-job-moved',
  // Sign-in and access
  'user-invite',
  'sign-in-code',
] as const;

export const SmsTemplateKeySchema = z.enum(SMS_TEMPLATE_KEYS).meta({ id: 'SmsTemplateKey' });
export type SmsTemplateKey = z.infer<typeof SmsTemplateKeySchema>;

export const SMS_TEMPLATE_GROUPS = ['customers', 'drivers', 'security'] as const;
export type SmsTemplateGroup = (typeof SMS_TEMPLATE_GROUPS)[number];

export const SMS_TEMPLATE_GROUP_LABELS: Record<SmsTemplateGroup, string> = {
  customers: 'To customers',
  drivers: 'To drivers',
  security: 'Sign-in and access',
};

/** How long an edited text may be, before its details go in. */
export const SMS_TEMPLATE_MAX_LENGTH = 480;

/** The most SMS one text may become, with sample details. */
export const SMS_TEMPLATE_MAX_SEGMENTS = 3;

/** One detail a text can drop in. */
export const SmsTemplateTagSchema = z
  .object({
    name: z.string(),
    /** What it is, in words — "The site". */
    label: z.string(),
    /** What the preview shows for it. */
    sample: z.string(),
    /** It is sometimes empty, so its line is sometimes left out. */
    optional: z.boolean(),
  })
  .meta({ id: 'SmsTemplateTag' });

export type SmsTemplateTag = z.infer<typeof SmsTemplateTagSchema>;

export const SmsTemplateSchema = z
  .object({
    key: SmsTemplateKeySchema,
    group: z.enum(SMS_TEMPLATE_GROUPS),
    label: z.string(),
    /** When it goes out, and to whom. */
    sentWhen: z.string(),
    tags: z.array(SmsTemplateTagSchema),
    /** Tags the text must keep — without them it cannot do its job. */
    required: z.array(z.string()),
    /**
     * The built-in wording shortens itself to one SMS when the details are
     * long. An edited text is sent as written.
     */
    autoShortens: z.boolean(),
    /** What it says now: the edit, or the built-in wording. */
    current: z.string(),
    /** The built-in wording, for "Reset to default". */
    defaults: z.string(),
    edited: z.boolean(),
    updatedAt: z.string().nullable(),
    updatedBy: z.string().nullable(),
    /**
     * Sent at all (Matt, 16 Nov: "turn notifications on and off"). Off: nothing
     * goes out, and each one is logged as skipped.
     */
    enabled: z.boolean(),
    /** Cannot be switched off: the sign-in code and the invitation. */
    enabledLocked: z.boolean(),
  })
  .meta({ id: 'SmsTemplate' });

/** The On/Off switch on one text (Matt, 16 Nov). */
export const SmsEnabledWriteSchema = z
  .object({ enabled: z.boolean({ error: 'Say whether to send this text' }) })
  .meta({ id: 'SmsEnabledWrite' });

export type SmsEnabledWrite = z.infer<typeof SmsEnabledWriteSchema>;

export type SmsTemplate = z.infer<typeof SmsTemplateSchema>;

export const SmsTemplateWriteSchema = z
  .object({
    body: z
      .string()
      .trim()
      .min(1, 'Write the text message')
      .max(
        SMS_TEMPLATE_MAX_LENGTH,
        `Keep the text under ${String(SMS_TEMPLATE_MAX_LENGTH)} characters`,
      ),
  })
  .meta({ id: 'SmsTemplateWrite' });

export type SmsTemplateWrite = z.infer<typeof SmsTemplateWriteSchema>;

/** A text as it would be sent, filled in with sample details. */
export const SmsPreviewSchema = z
  .object({
    body: z.string(),
    /** Characters as the phone network counts them — some count twice. */
    characters: z.number().int().nonnegative(),
    /** How many SMS it goes out as, each one billed. */
    segments: z.number().int().positive(),
  })
  .meta({ id: 'SmsPreview' });

export type SmsPreview = z.infer<typeof SmsPreviewSchema>;

export const SmsTestResultSchema = z.object({ sentTo: z.string() }).meta({ id: 'SmsTestResult' });

export type SmsTestResult = z.infer<typeof SmsTestResultSchema>;
