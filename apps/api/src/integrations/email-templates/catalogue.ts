import type { EmailTemplateGroup, EmailTemplateKey } from '@plastago/shared';

/**
 * Every outgoing email, as a template (Matt, 2 Nov: "Ability to edit all
 * outgoing email templates").
 *
 * ── What lives here ────────────────────────────────────────────────────────
 * The built-in wording — what each email says until somebody edits it in
 * Settings, and what "Reset to default" goes back to — and the tags each email
 * can use. The builders in `notice-messages.ts`, `otp-messages.ts` and
 * `password-messages.ts` work out the tag values; `render.ts` puts them in.
 *
 * ── Writing a default ──────────────────────────────────────────────────────
 * A blank line is a new paragraph, `**bold**` is bold, `{{tag}}` is a detail
 * and `{{button}}` is the email's action. A paragraph whose tag is empty this
 * time is left out — so an optional detail gets a paragraph of its own.
 */

export type TagKind = 'text' | 'link' | 'message' | 'code';

export interface TagDefinition {
  name: string;
  label: string;
  sample: string;
  /** Sometimes empty — its paragraph is then left out. */
  optional?: boolean;
  /** How it is drawn. `text` unless said otherwise. */
  kind?: TagKind;
}

export interface TemplateDefinition {
  key: EmailTemplateKey;
  group: EmailTemplateGroup;
  label: string;
  sentWhen: string;
  tags: readonly TagDefinition[];
  /** Tags the body must keep. `button` counts. */
  required: readonly string[];
  /** The button's default wording, or null for an email with no button. */
  buttonLabel: string | null;
  /** Null for the footer, which has no subject. */
  subject: string | null;
  body: string;
}

/** On every email. */
export const BRAND_TAG: TagDefinition = {
  name: 'brandName',
  label: 'The business name',
  sample: 'PlastaGo',
};

const SITE: TagDefinition = {
  name: 'siteName',
  label: 'The site',
  sample: 'Lot 214, 46 Allambie Circuit',
};
const JOB: TagDefinition = { name: 'jobNumber', label: 'The job number', sample: '61309' };
const ACCOUNT: TagDefinition = {
  name: 'accountName',
  label: 'The customer',
  sample: 'Clarendon Homes',
};
const NAME: TagDefinition = { name: 'name', label: 'Their first name', sample: 'Danielle' };
const WINDOW: TagDefinition = {
  name: 'collectionWindow',
  label: 'When it is collected — “ready from Thu 24 Sept, collected by Thu 1 Oct”',
  sample: 'ready from Thu 20 Nov, collected by Thu 27 Nov',
};
const MESSAGE: TagDefinition = {
  name: 'message',
  label: 'The message, as written — shown in a box',
  sample: 'The gate code has changed to 4471. Please call Dave when you arrive.',
  kind: 'message',
};

export const TEMPLATE_DEFINITIONS: readonly TemplateDefinition[] = [
  /* ── Every email ───────────────────────────────────────────────────────── */
  {
    key: 'footer',
    group: 'all',
    label: 'Footer',
    sentWhen: 'The small line at the bottom of every email.',
    tags: [],
    required: [],
    buttonLabel: null,
    subject: null,
    body: '{{brandName}} — plasterboard recycling',
  },

  /* ── Customers ─────────────────────────────────────────────────────────── */
  {
    key: 'lead-acknowledged',
    group: 'customers',
    label: 'Enquiry received',
    sentWhen: 'To the person who filled in the website enquiry form.',
    tags: [
      { name: 'contactName', label: 'Who enquired', sample: 'Michelle' },
      { name: 'companyName', label: 'Their company', sample: 'Grandview Homes' },
    ],
    required: [],
    buttonLabel: null,
    subject: 'We have your enquiry, {{contactName}}',
    body: [
      'Hello {{contactName}},',
      'Thanks for your enquiry about plasterboard recycling for **{{companyName}}**.',
      'Someone from our team will call you within one business day to talk through volumes, sites and pricing.',
      'If it is urgent, call us on **1300 395 438**.',
    ].join('\n\n'),
  },
  {
    key: 'account-welcome',
    group: 'customers',
    label: 'Account open',
    sentWhen: 'When the office opens an account and sends the welcome email.',
    tags: [
      { name: 'contactName', label: 'Who it is for', sample: 'Marcus' },
      { name: 'legalName', label: 'The company', sample: 'Clarendon Homes Pty Ltd' },
      { name: 'customerCode', label: 'Their customer code', sample: 'CLA001' },
      { name: 'email', label: 'The address they sign in with', sample: 'ap@clarendon.com.au' },
    ],
    required: ['button'],
    buttonLabel: 'Open your portal',
    subject: '{{legalName}} is set up with {{brandName}}',
    body: [
      'Hello {{contactName}},',
      '**{{legalName}}** is now set up with {{brandName}}. Your customer code is **{{customerCode}}**.',
      '{{button}}',
      'Enter **{{email}}** and we will send you a 6-digit code — there is no password.',
      'From the portal you can book a pickup, follow its progress, download recycling certificates and see your invoices.',
    ].join('\n\n'),
  },
  {
    key: 'job-booked',
    group: 'customers',
    label: 'Pickup booked',
    sentWhen: 'To the site contacts when a pickup is booked.',
    tags: [
      SITE,
      JOB,
      ACCOUNT,
      WINDOW,
      {
        name: 'dateSummary',
        label: 'The date, short — “ready from Thu 20 Nov”',
        sample: 'ready from Thu 20 Nov',
      },
    ],
    required: [],
    buttonLabel: 'Track this pickup',
    subject: 'Pickup booked — {{siteName}}, {{dateSummary}}',
    body: [
      '**{{siteName}}** — plasterboard pickup **{{collectionWindow}}**.',
      'Job #{{jobNumber}} for {{accountName}}.',
      'Please have the pile stacked and clear of cars, and the gate accessible.',
      '{{button}}',
    ].join('\n\n'),
  },
  {
    key: 'job-en-route',
    group: 'customers',
    label: 'Driver on the way',
    sentWhen: 'When the driver sets off for the site.',
    tags: [SITE, JOB],
    required: [],
    buttonLabel: null,
    subject: 'Driver on the way — {{siteName}}',
    body: [
      'Our driver is on the way to **{{siteName}}**.',
      'Job #{{jobNumber}}. If access has changed since booking, call **1300 395 438** now rather than after they arrive.',
    ].join('\n\n'),
  },
  {
    key: 'job-completed',
    group: 'customers',
    label: 'Pickup complete',
    sentWhen: 'When the driver completes the pickup.',
    tags: [
      SITE,
      JOB,
      ACCOUNT,
      {
        name: 'recovered',
        label: 'What was collected — “120 m² · 1.8 tonnes · 3 bags”',
        sample: '120 m² · 1.8 tonnes',
        optional: true,
      },
      { name: 'photoCount', label: 'How many site photos', sample: '6', optional: true },
    ],
    required: [],
    buttonLabel: 'See the job and its photos',
    subject: 'Pickup complete — {{siteName}}',
    body: [
      '**{{siteName}}** — pickup complete.',
      'Job #{{jobNumber}} for {{accountName}}.',
      'Recovered: **{{recovered}}**.',
      '{{photoCount}} site photos are on the job in your portal.',
      '{{button}}',
      'Recycling certificates for this material are available in the portal under Certificates.',
    ].join('\n\n'),
  },
  {
    key: 'pickup-reminder',
    group: 'customers',
    label: 'Ready for tomorrow?',
    sentWhen: 'The day before a pickup, asking whether the site is ready.',
    tags: [SITE, JOB, { name: 'when', label: 'The pickup day', sample: 'Thu 20 Nov' }],
    required: ['button'],
    buttonLabel: 'Not ready — move the date',
    subject: 'Ready for tomorrow? {{siteName}}',
    body: [
      "Is **{{siteName}}** ready for tomorrow's pickup?",
      'We are booked for **{{when}}** — job #{{jobNumber}}.',
      'If the pile is stacked and accessible, there is nothing to do.',
      '{{button}}',
      'A truck that arrives to a site that is not ready still has to be charged for, so it is worth thirty seconds now.',
    ].join('\n\n'),
  },
  {
    key: 'job-futile',
    group: 'customers',
    label: 'Could not collect',
    sentWhen: 'When the driver could not collect (a futile pickup).',
    tags: [SITE, JOB, ACCOUNT, { name: 'reason', label: 'Why', sample: 'Site not ready' }],
    required: [],
    buttonLabel: 'See the job',
    subject: 'We could not collect today — {{siteName}}',
    body: [
      'We could not collect the plasterboard at **{{siteName}}** today.',
      'Reason: **{{reason}}**. Job #{{jobNumber}} for {{accountName}}.',
      'The office will be in touch to book a new day. If the site is ready now, call **1300 395 438**.',
      '{{button}}',
    ].join('\n\n'),
  },
  /*
   * Matt, 16 Nov: "Need more email templates (eg Contamination Charge Email,
   * Additional Bag email)". Sent when the office APPROVES the charge — the
   * driver raised it, but it is only a charge once somebody has agreed it is.
   */
  {
    key: 'contamination-charge',
    group: 'customers',
    label: 'Contamination charge',
    sentWhen:
      'When the office approves a contamination charge the driver raised. Can be sent again from the job’s charges.',
    tags: [
      SITE,
      JOB,
      ACCOUNT,
      /*
       * The charge's name in Settings → Pricing → Additional charges (27 Nov)
       * — the office renames charge types, and the subject follows. Same
       * words as before until somebody does.
       */
      {
        name: 'chargeName',
        label: 'The charge’s name, as in Settings',
        sample: 'Contamination charge',
      },
      { name: 'amount', label: 'The charge, excluding GST', sample: '90.00' },
      {
        name: 'note',
        label: 'What the driver found',
        sample: 'Timber offcuts mixed through the pile',
        optional: true,
      },
    ],
    required: [],
    buttonLabel: 'See the photos',
    subject: '{{chargeName}} — job #{{jobNumber}} — {{siteName}}',
    body: [
      'A contamination charge has been added to pickup **#{{jobNumber}}** at **{{siteName}}**: **${{amount}}** plus GST.',
      'What the driver found: {{note}}',
      'Only plasterboard can be recycled, so anything else in the pile has to be separated by hand. The driver’s photos are here:',
      '{{button}}',
      'It will be on the invoice for this pickup. Questions? Reply to this email or call **1300 395 438**.',
    ].join('\n\n'),
  },
  {
    key: 'extra-bags-charge',
    group: 'customers',
    label: 'Additional bags',
    sentWhen:
      'When the office approves a charge for more bags than the order allowed. Can be sent again from the job’s charges.',
    tags: [
      SITE,
      JOB,
      ACCOUNT,
      {
        name: 'chargeName',
        label: 'The charge’s name, as in Settings',
        sample: 'Extra bags (not on the original PO)',
      },
      { name: 'bags', label: 'How many extra bags', sample: '3 bags' },
      { name: 'unitRate', label: 'The price per bag, excluding GST', sample: '30.00' },
      { name: 'amount', label: 'The charge, excluding GST', sample: '90.00' },
    ],
    required: [],
    buttonLabel: 'See the photos',
    subject: 'Additional bags — job #{{jobNumber}} — {{siteName}}',
    body: [
      'We collected **{{bags}}** more than the order allowed at **{{siteName}}** (pickup **#{{jobNumber}}**).',
      'They are charged at ${{unitRate}} each: **${{amount}}** plus GST.',
      '{{button}}',
      'It will be on the invoice for this pickup. Questions? Reply to this email or call **1300 395 438**.',
    ].join('\n\n'),
  },
  {
    key: 'job-cancelled',
    group: 'customers',
    label: 'Pickup cancelled',
    sentWhen: 'When a pickup is cancelled.',
    tags: [SITE, JOB, ACCOUNT],
    required: [],
    buttonLabel: null,
    subject: 'Pickup cancelled — {{siteName}}',
    body: [
      'The plasterboard pickup at **{{siteName}}** has been **cancelled**.',
      'Job #{{jobNumber}} for {{accountName}}. Nobody will come to the site for it.',
      'If this is a mistake, call **1300 395 438**.',
    ].join('\n\n'),
  },
  {
    key: 'job-moved',
    group: 'customers',
    label: 'Pickup date changed',
    sentWhen: 'When a pickup is moved to a new date.',
    tags: [SITE, JOB, ACCOUNT, WINDOW],
    required: [],
    buttonLabel: 'Track this pickup',
    subject: 'Pickup date changed — {{siteName}}',
    body: [
      'The plasterboard pickup at **{{siteName}}** has a new date: **{{collectionWindow}}**.',
      'Job #{{jobNumber}} for {{accountName}}.',
      '{{button}}',
    ].join('\n\n'),
  },
  {
    key: 'job-message-to-customer',
    group: 'customers',
    label: 'Message from the office',
    sentWhen: 'When the office writes to the customer on a pickup.',
    tags: [{ name: 'author', label: 'Who wrote it', sample: 'Renee Alvarez' }, SITE, JOB, MESSAGE],
    required: ['message'],
    buttonLabel: 'Reply in the portal',
    subject: 'Message about {{siteName}} — job #{{jobNumber}}',
    body: [
      '**{{author}}** at {{brandName}} wrote about **{{siteName}}** (job #{{jobNumber}}):',
      '{{message}}',
      '{{button}}',
      'Please reply in the portal rather than to this email, so your answer stays with the pickup.',
    ].join('\n\n'),
  },
  {
    key: 'invoice',
    group: 'customers',
    label: 'Invoice',
    sentWhen: 'When an invoice is sent. Goes from the accounts mailbox.',
    tags: [
      ACCOUNT,
      { name: 'invoiceNumber', label: 'The invoice number', sample: 'PGE-104312' },
      { name: 'totalIncGst', label: 'The total including GST', sample: '382.80' },
      {
        name: 'paymentTerms',
        label: 'When it is due — “Due Thu 4 Dec” or “Payment terms 30 days”',
        sample: 'Due Thu 4 Dec',
      },
      { name: 'purchaseOrder', label: 'Their purchase order', sample: 'PO-88213', optional: true },
      { ...JOB, optional: true },
    ],
    required: [],
    buttonLabel: 'View the invoice',
    subject: 'Invoice {{invoiceNumber}} — {{accountName}} — ${{totalIncGst}}',
    body: [
      '**Invoice {{invoiceNumber}}** for {{accountName}} is ready — **${{totalIncGst}}** including GST.',
      '{{paymentTerms}}.',
      'Your purchase order: **{{purchaseOrder}}**',
      'Pickup: job #{{jobNumber}}',
      '{{button}}',
      'Questions about this invoice? Reply to this email or call **1300 395 438**.',
    ].join('\n\n'),
  },
  {
    key: 'certificate',
    group: 'customers',
    label: 'Recycling certificate',
    sentWhen: 'When a certificate is issued to a customer whose certificates are emailed.',
    tags: [
      ACCOUNT,
      { name: 'reference', label: 'The certificate number', sample: 'CERT-2026-0003' },
      { name: 'weight', label: 'What was diverted', sample: '1,840 kg' },
      {
        name: 'where',
        label: 'Where from — the site and pickup, or “your sites”',
        sample: 'Lot 214, 46 Allambie Circuit, pickup #61309',
      },
      { name: 'areaM2', label: 'The m² collected', sample: '120', optional: true },
      {
        name: 'attachment',
        label: 'The attached PDF’s name — empty if it could not be made',
        sample: 'Waste Diversion and Recycling Certificate CERT-2026-0003.pdf',
        optional: true,
      },
    ],
    required: [],
    buttonLabel: 'Download the certificate',
    subject: 'Waste Diversion and Recycling Certificate {{reference}} — {{weight}} diverted',
    body: [
      'Certificate **{{reference}}** for {{accountName}} has been issued.',
      '{{weight}} of plasterboard waste from {{where}} has been diverted from landfill.',
      'Plasterboard collected: **{{areaM2}} m²**.',
      'The certificate is attached to this email: {{attachment}}',
      '{{button}}',
      'This certificate can be included in Green Star and NABERS submissions and council waste management plans. Its figures are fixed and will not change.',
    ].join('\n\n'),
  },
  {
    key: 'po-request',
    group: 'customers',
    label: 'Purchase order needed',
    sentWhen: 'From the awaiting-PO queue’s “Send reminder”. Goes from the accounts mailbox.',
    tags: [
      ACCOUNT,
      { name: 'invoiceNumber', label: 'The invoice number', sample: 'PGE-104234' },
      { name: 'totalIncGst', label: 'The amount including GST', sample: '99.00' },
      { name: 'chargeSummary', label: 'What it is for', sample: 'Contamination — timber offcuts' },
      {
        name: 'where',
        label: 'The job and site',
        sample: 'job #61309, Lot 214, 46 Allambie Circuit',
        optional: true,
      },
    ],
    required: [],
    buttonLabel: null,
    subject: 'Purchase order needed — invoice {{invoiceNumber}} — {{accountName}}',
    body: [
      'We need a purchase order for invoice **{{invoiceNumber}}** before we can send it.',
      '{{chargeSummary}} — **${{totalIncGst}}** including GST.',
      'For {{where}}.',
      'Please reply to this email with the PO number, or call **1300 395 438**.',
    ].join('\n\n'),
  },
  {
    key: 'monthly-pickup-report',
    group: 'customers',
    label: 'Monthly pickup report',
    sentWhen:
      'On the 1st of each month, with last month’s pickup volumes attached, to customers who have it turned on (Customer → Preferences).',
    tags: [
      ACCOUNT,
      { name: 'month', label: 'The month it covers', sample: 'October 2026' },
      { name: 'pickups', label: 'How many pickups', sample: '14 pickups' },
      { name: 'weight', label: 'What was collected, in kg', sample: '18,240 kg', optional: true },
      { name: 'areaM2', label: 'The m² collected', sample: '1,964.5', optional: true },
      {
        name: 'items',
        label: 'The freight items it covers — empty when it covers every item',
        sample: 'Plasterboard — bagged, Plasterboard — hand load',
        optional: true,
      },
      {
        name: 'attachment',
        label: 'The attached spreadsheet’s name',
        sample: 'Pickup volumes 2026-10-01 to 2026-10-31.xlsx',
        optional: true,
      },
    ],
    required: [],
    buttonLabel: 'See your reports',
    subject: 'Monthly pickup report — {{month}} — {{accountName}}',
    body: [
      'Here is the pickup report for **{{accountName}}** for **{{month}}**: **{{pickups}}**.',
      'Weight collected: **{{weight}}**.',
      'Plasterboard collected: **{{areaM2}} m²**.',
      'Freight items: {{items}}',
      'The full list of pickups is attached: {{attachment}}',
      '{{button}}',
      'Questions about this report? Reply to this email or call **1300 395 438**.',
    ].join('\n\n'),
  },

  /* ── The office ────────────────────────────────────────────────────────── */
  {
    key: 'job-message-to-office',
    group: 'office',
    label: 'Message from a customer',
    sentWhen: 'To the office when a customer writes on a pickup.',
    tags: [
      { name: 'author', label: 'Who wrote it', sample: 'Danielle Fitzgerald' },
      ACCOUNT,
      SITE,
      JOB,
      MESSAGE,
    ],
    required: ['message'],
    buttonLabel: 'Answer on the job',
    subject: 'Message from {{accountName}} — job #{{jobNumber}}',
    body: [
      '**{{author}}** at {{accountName}} wrote about **{{siteName}}** (job #{{jobNumber}}):',
      '{{message}}',
      '{{button}}',
    ].join('\n\n'),
  },
  {
    key: 'support-ticket',
    group: 'office',
    label: 'Support ticket',
    sentWhen: 'When the support assistant could not answer and needs a person.',
    tags: [
      {
        name: 'ticket',
        label: '“Support ticket PLA-0042”, or “A new support ticket”',
        sample: 'Support ticket PLA-0042',
      },
      { name: 'from', label: 'Where it came from', sample: 'the customer portal' },
      {
        name: 'summary',
        label: 'What it is about',
        sample: 'Cannot find last month’s invoice.',
        optional: true,
      },
      {
        name: 'reason',
        label: 'Why it was passed on',
        sample: 'Asked for a person',
        optional: true,
      },
      {
        name: 'reportedFrom',
        label: 'The screen it was raised from',
        sample: 'Invoices',
        optional: true,
      },
    ],
    required: [],
    buttonLabel: 'Answer it in Sortd',
    subject: '{{ticket}} — {{from}}',
    body: [
      '{{ticket}} from {{from}} needs a person.',
      '{{summary}}',
      '**Escalated because:** {{reason}}',
      '**Raised from:** {{reportedFrom}}',
      '{{button}}',
    ].join('\n\n'),
  },

  /* ── Drivers ───────────────────────────────────────────────────────────── */
  {
    key: 'driver-job-cancelled',
    group: 'drivers',
    label: 'Job cancelled — do not collect',
    sentWhen: 'To a driver with no mobile, when a job on their run is cancelled.',
    tags: [JOB, SITE, { name: 'runDay', label: 'The run’s day', sample: 'Fri 21 Nov' }],
    required: [],
    buttonLabel: null,
    subject: 'Job #{{jobNumber}} cancelled — do not collect',
    body: '{{brandName}}: job #{{jobNumber}} at {{siteName}} on your {{runDay}} run is CANCELLED. Do not collect it.',
  },
  {
    key: 'driver-job-moved',
    group: 'drivers',
    label: 'Job taken off the run',
    sentWhen: 'To a driver with no mobile, when a job moves off their run.',
    tags: [
      JOB,
      SITE,
      { name: 'runDay', label: 'The run’s day', sample: 'Fri 21 Nov' },
      { name: 'newDate', label: 'Its new date', sample: 'Tue 25 Nov', optional: true },
    ],
    required: [],
    buttonLabel: null,
    subject: 'Job #{{jobNumber}} taken off your run — do not collect',
    body: [
      '{{brandName}}: job #{{jobNumber}} at {{siteName}} is off your {{runDay}} run. Do not collect it.',
      'It has moved to {{newDate}}.',
    ].join('\n\n'),
  },

  /* ── Sign-in and access ────────────────────────────────────────────────── */
  {
    key: 'user-invite',
    group: 'security',
    label: 'Access set up (customers and drivers)',
    sentWhen: 'When a customer user or a driver is given access by email.',
    tags: [
      NAME,
      { name: 'invitedBy', label: 'Who set it up', sample: 'Renee Alvarez' },
      { name: 'role', label: 'Their role', sample: 'Site supervisor' },
      { name: 'identifier', label: 'What they sign in with', sample: 'dave@westbrook.com.au' },
    ],
    required: ['button'],
    buttonLabel: 'Sign in to {{brandName}}',
    subject: 'Your {{brandName}} access is ready',
    body: [
      'Hello {{name}},',
      '{{invitedBy}} has set up your {{brandName}} access as **{{role}}**.',
      '{{button}}',
      'Enter **{{identifier}}** and we will send you a 6-digit code. There is no password to remember, and nothing to install.',
      'If you were not expecting this, tell the {{brandName}} office — it means an account was created against your address by mistake.',
    ].join('\n\n'),
  },
  {
    key: 'sign-in-code',
    group: 'security',
    label: 'Sign-in code',
    sentWhen: 'Every time somebody asks for a sign-in code by email.',
    tags: [
      { name: 'code', label: 'The 6-digit code — shown large', sample: '482913', kind: 'code' },
      { name: 'minutes', label: 'How long it lasts, in minutes', sample: '5' },
    ],
    required: ['code'],
    buttonLabel: null,
    subject: 'Your {{brandName}} sign-in code',
    body: [
      'Your {{brandName}} sign-in code is:',
      '{{code}}',
      'Enter it on the sign-in screen. It expires in {{minutes}} minutes.',
      "If you didn't try to sign in, you can ignore this email — but if it keeps happening, tell the office.",
    ].join('\n\n'),
  },
  {
    key: 'staff-invite',
    group: 'security',
    label: 'Office access set up',
    sentWhen: 'When a new office user is added — they set their own password.',
    tags: [
      NAME,
      { name: 'invitedBy', label: 'Who set it up', sample: 'Matthew Browne' },
      { name: 'role', label: 'Their role', sample: 'Operations' },
      { name: 'email', label: 'The address they sign in with', sample: 'renee@plastago.com.au' },
      { name: 'hours', label: 'How long the link lasts, in hours', sample: '72' },
    ],
    required: ['button'],
    buttonLabel: 'Set my password',
    subject: 'Your {{brandName}} console access is ready',
    body: [
      'Hello {{name}},',
      '{{invitedBy}} has set up your {{brandName}} console access as **{{role}}**.',
      '{{button}}',
      'The link works once, for {{hours}} hours. After that you sign in with **{{email}}**, your password, and a 6-digit code we email you.',
      'If you were not expecting this, tell the {{brandName}} office — it means an account was created against your address by mistake.',
    ].join('\n\n'),
  },
  {
    key: 'password-link',
    group: 'security',
    label: 'Set or reset a password',
    sentWhen: 'When office staff use “Forgot password?” or are sent a password link.',
    tags: [
      NAME,
      {
        name: 'action',
        label: '“set your password” or “reset your password”',
        sample: 'reset your password',
      },
      { name: 'actionTitle', label: '“Set” or “Reset”', sample: 'Reset' },
      { name: 'minutes', label: 'How long the link lasts, in minutes', sample: '30' },
    ],
    required: ['button'],
    buttonLabel: '{{actionTitle}} my password',
    subject: '{{actionTitle}} your {{brandName}} password',
    body: [
      'Hello {{name}},',
      'Use the button below to {{action}} for the {{brandName}} console.',
      '{{button}}',
      'The link works once, for {{minutes}} minutes.',
      "If you didn't ask for this, ignore this email — your password has not changed.",
    ].join('\n\n'),
  },
  {
    key: 'password-changed',
    group: 'security',
    label: 'Password changed',
    sentWhen: 'After an office user’s password changes.',
    tags: [NAME],
    required: [],
    buttonLabel: null,
    subject: 'Your {{brandName}} password was changed',
    body: [
      'Hello {{name}},',
      'Your {{brandName}} console password was just changed, and every other device was signed out.',
      "**If this wasn't you**, tell the {{brandName}} office straight away.",
    ].join('\n\n'),
  },
  {
    key: 'account-locked',
    group: 'security',
    label: 'Account locked',
    sentWhen: 'After five wrong passwords in a row.',
    tags: [NAME, { name: 'minutes', label: 'How long it is locked, in minutes', sample: '15' }],
    required: ['button'],
    buttonLabel: 'Reset my password',
    subject: 'Your {{brandName}} account is locked for a few minutes',
    body: [
      'Hello {{name}},',
      'Someone entered the wrong password for your {{brandName}} console account five times, so it is locked for {{minutes}} minutes.',
      'If that was you, wait and try again, or reset your password.',
      '{{button}}',
      "If it wasn't, tell the {{brandName}} office.",
    ].join('\n\n'),
  },
  {
    key: 'use-password',
    group: 'security',
    label: 'Office accounts use a password',
    sentWhen: 'When an office account asks for a code-only sign-in.',
    tags: [
      NAME,
      {
        name: 'forgotPasswordLink',
        label: 'The “Forgot password?” page, as a link',
        sample: 'https://erp.plastago.com.au/auth/forgot-password',
        kind: 'link',
      },
    ],
    required: ['button'],
    buttonLabel: 'Sign in to the console',
    subject: 'Sign in to {{brandName}} with your password',
    body: [
      'Hello {{name}},',
      'Someone asked for a {{brandName}} sign-in code for this address. Office accounts sign in with a password instead.',
      '{{button}}',
      'No password yet, or forgotten it? Set one here: {{forgotPasswordLink}}',
      "If this wasn't you, you can ignore this email.",
    ].join('\n\n'),
  },
];

const BY_KEY = new Map(TEMPLATE_DEFINITIONS.map((definition) => [definition.key, definition]));

export function templateDefinition(key: EmailTemplateKey): TemplateDefinition {
  const definition = BY_KEY.get(key);
  if (!definition) throw new Error(`no email template "${key}"`);
  return definition;
}

/** Every tag an email may use — its own, the brand, and `button` when it has one. */
export function tagsOf(definition: TemplateDefinition): readonly TagDefinition[] {
  return definition.key === 'footer' ? [BRAND_TAG] : [...definition.tags, BRAND_TAG];
}
