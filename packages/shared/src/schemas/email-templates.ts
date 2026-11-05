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
  'job-cancelled',
  'job-moved',
  'job-message-to-customer',
  'invoice',
  'certificate',
  'po-request',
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

/** An email as it would be sent, filled in with sample details. */
export const EmailPreviewSchema = z
  .object({ subject: z.string(), html: z.string(), text: z.string() })
  .meta({ id: 'EmailPreview' });

export type EmailPreview = z.infer<typeof EmailPreviewSchema>;

export const EmailTestResultSchema = z
  .object({ sentTo: z.string() })
  .meta({ id: 'EmailTestResult' });

export type EmailTestResult = z.infer<typeof EmailTestResultSchema>;
