import * as z from 'zod';

/**
 * Email templates (Matt, 2 Nov: "Ability to edit all outgoing email
 * templates").
 *
 * ── How a template is written ──────────────────────────────────────────────
 * A subject and a body of plain text. A blank line starts a new paragraph,
 * `**bold**` is bold, and `{{tag}}` drops in a detail — the site, the job
 * number. `{{button}}` is the email's one action, with its own wording.
 *
 * If a tag has nothing to show this time (no purchase order, no photos), the
 * paragraph it sits in is left out — that is how an email says "Your purchase
 * order: PO-88213" only when there is one.
 *
 * ── What is stored ─────────────────────────────────────────────────────────
 * Only the templates somebody has edited. Every email's built-in wording stays
 * in the code as its default, and "Reset to default" deletes the edit.
 */
export const EMAIL_TEMPLATE_KEYS = [
  // Every email
  'footer',
  // Customers
  'lead-acknowledged',
  'account-welcome',
  'job-booked',
  'job-en-route',
  'job-completed',
  'pickup-reminder',
  'job-futile',
  'contamination-charge',
  'extra-bags-charge',
  'job-cancelled',
  'job-moved',
  'job-message-to-customer',
  'invoice',
  'certificate',
  'po-request',
  'monthly-pickup-report',
  // The office
  'job-message-to-office',
  'support-ticket',
  // Drivers
  'driver-job-cancelled',
  'driver-job-moved',
  // Sign-in and access
  'user-invite',
  'sign-in-code',
  'staff-invite',
  'password-link',
  'password-changed',
  'account-locked',
  'use-password',
] as const;

export const EmailTemplateKeySchema = z.enum(EMAIL_TEMPLATE_KEYS).meta({ id: 'EmailTemplateKey' });
export type EmailTemplateKey = z.infer<typeof EmailTemplateKeySchema>;

export const EMAIL_TEMPLATE_GROUPS = ['all', 'customers', 'office', 'drivers', 'security'] as const;
export type EmailTemplateGroup = (typeof EMAIL_TEMPLATE_GROUPS)[number];

export const EMAIL_TEMPLATE_GROUP_LABELS: Record<EmailTemplateGroup, string> = {
  all: 'Every email',
  customers: 'To customers',
  office: 'To the office',
  drivers: 'To drivers',
  security: 'Sign-in and access',
};

/** One detail an email can drop in. */
export const EmailTemplateTagSchema = z
  .object({
    name: z.string(),
    /** What it is, in words — "The site's name". */
    label: z.string(),
    /** What the preview shows for it. */
    sample: z.string(),
    /** It is sometimes empty, so its paragraph is sometimes left out. */
    optional: z.boolean(),
    /** Allowed in the subject line. */
    inSubject: z.boolean(),
  })
  .meta({ id: 'EmailTemplateTag' });

export type EmailTemplateTag = z.infer<typeof EmailTemplateTagSchema>;

const TemplateTextSchema = z.object({
  subject: z.string(),
  body: z.string(),
  /** The button's wording. Null on an email with no button. */
  buttonLabel: z.string().nullable(),
});

export const EmailTemplateSchema = z
  .object({
    key: EmailTemplateKeySchema,
    group: z.enum(EMAIL_TEMPLATE_GROUPS),
    label: z.string(),
    /** When it goes out, and to whom. */
    sentWhen: z.string(),
    tags: z.array(EmailTemplateTagSchema),
    /** Tags the body must keep — without them the email cannot do its job. */
    required: z.array(z.string()),
    /** Whether the email has an action button (`{{button}}`). */
    hasButton: z.boolean(),
    /** Whether it has a subject line — the footer does not. */
    hasSubject: z.boolean(),
    /** What it says now: the edit, or the built-in wording. */
    current: TemplateTextSchema,
    /** The built-in wording, for "Reset to default". */
    defaults: TemplateTextSchema,
    edited: z.boolean(),
    updatedAt: z.string().nullable(),
    updatedBy: z.string().nullable(),
    /**
     * Whether a copy of each one sent is kept in the Sent Items of the
     * mailbox it goes out from (Matt, 16 Nov: "a toggle switch for each email
     * notification as to whether to keep a copy of the sent email").
     */
    keepCopy: z.boolean(),
    /** What it is when nobody has switched it — the invoice and PO request keep one. */
    keepCopyDefault: z.boolean(),
    /**
     * Cannot be switched on: the email carries a one-time sign-in code or link,
     * and a copy in a shared mailbox would let anybody who reads it use it.
     * Also true for the footer, which is not an email of its own.
     */
    keepCopyLocked: z.boolean(),
    /**
     * Sent at all (Matt, 16 Nov: "turn notifications on and off"). Off: nothing
     * goes out, and each one is logged as skipped.
     */
    enabled: z.boolean(),
    /** Cannot be switched off: the sign-in and access emails, and the footer. */
    enabledLocked: z.boolean(),
  })
  .meta({ id: 'EmailTemplate' });

export type EmailTemplate = z.infer<typeof EmailTemplateSchema>;

export const EmailTemplateWriteSchema = z
  .object({
    subject: z.string().trim().max(200, 'Keep the subject under 200 characters'),
    body: z
      .string()
      .trim()
      .min(1, 'Write the email')
      .max(5000, 'Keep the email under 5,000 characters'),
    buttonLabel: z.string().trim().max(60, 'Keep the button under 60 characters').nullable(),
  })
  .meta({ id: 'EmailTemplateWrite' });

export type EmailTemplateWrite = z.infer<typeof EmailTemplateWriteSchema>;

/** The "Keep a copy" switch on one email (Matt, 16 Nov). */
export const EmailKeepCopyWriteSchema = z
  .object({ keepCopy: z.boolean({ error: 'Say whether to keep a copy' }) })
  .meta({ id: 'EmailKeepCopyWrite' });

export type EmailKeepCopyWrite = z.infer<typeof EmailKeepCopyWriteSchema>;

/** The On/Off switch on one email (Matt, 16 Nov). */
export const EmailEnabledWriteSchema = z
  .object({ enabled: z.boolean({ error: 'Say whether to send this email' }) })
  .meta({ id: 'EmailEnabledWrite' });

export type EmailEnabledWrite = z.infer<typeof EmailEnabledWriteSchema>;

/** An email as it would be sent, filled in with sample details. */
export const EmailPreviewSchema = z
  .object({ subject: z.string(), html: z.string(), text: z.string() })
  .meta({ id: 'EmailPreview' });

export type EmailPreview = z.infer<typeof EmailPreviewSchema>;

export const EmailTestResultSchema = z
  .object({ sentTo: z.string() })
  .meta({ id: 'EmailTestResult' });

export type EmailTestResult = z.infer<typeof EmailTestResultSchema>;
