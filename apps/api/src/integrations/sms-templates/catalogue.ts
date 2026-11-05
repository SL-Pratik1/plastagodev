import type { SmsTemplateGroup, SmsTemplateKey, Surface } from '@plastago/shared';

/**
 * Every outgoing text message, as a template (Matt, 5 Nov: "edit/customize
 * outgoing SMS Templates too").
 *
 * ── What lives here ────────────────────────────────────────────────────────
 * The built-in wording — what each text says until somebody edits it, and
 * what "Reset to default" goes back to — and the tags each one can use. The
 * builders in `notice-messages.ts` and `otp-messages.ts` work out the values;
 * `render.ts` puts them in.
 *
 * ⚠️ Each default is the builder's own first wording, word for word — a test
 * holds them together. The builders still send THEIR text while nothing is
 * edited, shortening it when a long site name would make it two SMS.
 *
 * ── Writing a default ──────────────────────────────────────────────────────
 * Lines are joined with a space, and a line whose tag is empty this time is
 * left out — so an optional detail gets a line of its own. A blank line is a
 * real line break in the text.
 */

export interface SmsTagDefinition {
  name: string;
  label: string;
  /** What the preview shows. For a link, the path after the surface's address. */
  sample: string;
  /** Sometimes empty — its line is then left out. */
  optional?: boolean;
  /** A link: the sample is `sample` on this surface's own address, as the real one is. */
  linkOn?: Surface;
}

export interface SmsTemplateDefinition {
  key: SmsTemplateKey;
  group: SmsTemplateGroup;
  label: string;
  sentWhen: string;
  tags: readonly SmsTagDefinition[];
  /** Tags the text must keep. */
  required: readonly string[];
  /**
   * No web address may be typed in. The sign-in code: a code message with a
   * link in it is what a phishing text looks like (`otp-messages.ts`, rule 1).
   */
  noLinks?: boolean;
  /**
   * The BUILT-IN text shortens itself to stay one SMS when the details are
   * long (it drops the site name first). An edited text never does — it is
   * sent as written — so Settings says which is which.
   */
  autoShortens?: boolean;
  body: string;
}

/** On every text. */
export const SMS_BRAND_TAG: SmsTagDefinition = {
  name: 'brandName',
  label: 'The business name',
  sample: 'PlastaGo',
};

const SITE: SmsTagDefinition = {
  name: 'siteName',
  label: 'The site',
  sample: 'Lot 214, 46 Allambie Circuit',
};
const JOB: SmsTagDefinition = { name: 'jobNumber', label: 'The job number', sample: '61309' };
const ACCOUNT: SmsTagDefinition = {
  name: 'accountName',
  label: 'The customer',
  sample: 'Clarendon Homes',
};
const WINDOW: SmsTagDefinition = {
  name: 'collectionWindow',
  label: 'When it is collected — “Ready from Thu 20 Nov, collected by Thu 27 Nov”',
  sample: 'Ready from Thu 20 Nov, collected by Thu 27 Nov',
};
const RUN_DAY: SmsTagDefinition = { name: 'runDay', label: 'The run’s day', sample: 'Fri 21 Nov' };

export const SMS_TEMPLATE_DEFINITIONS: readonly SmsTemplateDefinition[] = [
  /* ── Customers ─────────────────────────────────────────────────────────── */
  {
    key: 'job-booked',
    group: 'customers',
    autoShortens: true,
    label: 'Pickup booked',
    sentWhen: 'To the site contacts when a pickup is booked.',
    tags: [SITE, JOB, ACCOUNT, WINDOW],
    required: [],
    body: '{{brandName}}: pickup booked at {{siteName}}. {{collectionWindow}}. Job #{{jobNumber}}. Please keep the pile clear and the gate open.',
  },
  {
    key: 'job-en-route',
    group: 'customers',
    label: 'Driver on the way',
    sentWhen: 'When the driver sets off for the site.',
    tags: [SITE, JOB, ACCOUNT],
    required: [],
    body: '{{brandName}}: our driver is on the way to {{siteName}} (job #{{jobNumber}}). Access changed? Call 1300 395 438.',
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
      { name: 'areaM2', label: 'The m² collected', sample: '120', optional: true },
      { name: 'photoCount', label: 'How many site photos', sample: '6', optional: true },
    ],
    required: [],
    body: [
      '{{brandName}}: pickup at {{siteName}} is complete.',
      '{{areaM2}} m² collected.',
      'Photos and details are in your portal.',
    ].join('\n'),
  },
  {
    key: 'pickup-reminder',
    group: 'customers',
    autoShortens: true,
    label: 'Ready for tomorrow?',
    sentWhen: 'The day before a pickup, asking whether the site is ready.',
    tags: [
      SITE,
      JOB,
      { name: 'when', label: 'The pickup day', sample: 'Thu 20 Nov' },
      {
        name: 'link',
        label: 'The link to move the date if the site is not ready',
        sample: '/portal/jobs/6ab4ef7856946b205c661029',
        linkOn: 'portal',
      },
    ],
    required: ['link'],
    body: "{{brandName}}: is {{siteName}} ready for tomorrow's pickup? If not, move it here: {{link}}",
  },
  {
    key: 'job-futile',
    group: 'customers',
    autoShortens: true,
    label: 'Could not collect',
    sentWhen: 'When the driver could not collect (a futile pickup).',
    tags: [SITE, JOB, ACCOUNT, { name: 'reason', label: 'Why', sample: 'Site not ready' }],
    required: [],
    body: '{{brandName}}: we could not collect at {{siteName}} today ({{reason}}). The office will call you to rebook. Ph 1300 395 438',
  },
  {
    key: 'job-cancelled',
    group: 'customers',
    autoShortens: true,
    label: 'Pickup cancelled',
    sentWhen: 'When a pickup is cancelled.',
    tags: [SITE, JOB, ACCOUNT],
    required: [],
    body: '{{brandName}}: the pickup at {{siteName}} (job #{{jobNumber}}) has been cancelled. If this is wrong, call 1300 395 438.',
  },
  {
    key: 'job-moved',
    group: 'customers',
    autoShortens: true,
    label: 'Pickup date changed',
    sentWhen: 'When a pickup is moved to a new date.',
    tags: [SITE, JOB, ACCOUNT, WINDOW],
    required: [],
    body: '{{brandName}}: new date for the pickup at {{siteName}}. {{collectionWindow}}. Job #{{jobNumber}}.',
  },

  /* ── Drivers ───────────────────────────────────────────────────────────── */
  {
    key: 'driver-job-cancelled',
    group: 'drivers',
    autoShortens: true,
    label: 'Job cancelled — do not collect',
    sentWhen: 'To the driver, when a job on their run is cancelled.',
    tags: [JOB, SITE, RUN_DAY],
    required: [],
    body: '{{brandName}}: job #{{jobNumber}} at {{siteName}} on your {{runDay}} run is CANCELLED. Do not collect it.',
  },
  {
    key: 'driver-job-moved',
    group: 'drivers',
    autoShortens: true,
    label: 'Job taken off the run',
    sentWhen: 'To the driver, when a job moves off their run.',
    tags: [
      JOB,
      SITE,
      RUN_DAY,
      { name: 'newDate', label: 'Its new date', sample: 'Tue 25 Nov', optional: true },
    ],
    required: [],
    body: [
      '{{brandName}}: job #{{jobNumber}} at {{siteName}}',
      'has moved to {{newDate}} and',
      'is off your {{runDay}} run. Do not collect it.',
    ].join('\n'),
  },

  /* ── Sign-in and access ────────────────────────────────────────────────── */
  {
    key: 'user-invite',
    group: 'security',
    label: 'Access set up (by mobile)',
    sentWhen: 'When a driver or site supervisor with no email is given access.',
    tags: [
      { name: 'name', label: 'Their name', sample: 'Dave' },
      { name: 'invitedBy', label: 'Who set it up', sample: 'Renee Alvarez' },
      { name: 'role', label: 'Their role', sample: 'Driver' },
      {
        name: 'signInLink',
        label: 'The sign-in page, as a link',
        sample: '/auth/sign-in',
        linkOn: 'driver',
      },
    ],
    required: ['signInLink'],
    body: '{{brandName}}: {{invitedBy}} has set up your access. Sign in at {{signInLink}} with this mobile — we text you a code. No password.',
  },
  {
    key: 'sign-in-code',
    group: 'security',
    label: 'Sign-in code',
    sentWhen: 'Every time somebody asks for a sign-in code by text.',
    tags: [
      { name: 'code', label: 'The 6-digit code', sample: '482913' },
      { name: 'minutes', label: 'How long it lasts, in minutes', sample: '5' },
    ],
    required: ['code'],
    noLinks: true,
    body: '{{brandName}}: your sign-in code is {{code}}. Expires in {{minutes}} min. Never share it.',
  },
];

const BY_KEY = new Map(SMS_TEMPLATE_DEFINITIONS.map((definition) => [definition.key, definition]));

export function smsTemplateDefinition(key: SmsTemplateKey): SmsTemplateDefinition {
  const definition = BY_KEY.get(key);
  if (!definition) throw new Error(`no SMS template "${key}"`);
  return definition;
}

/** Every tag a text may use — its own, and the brand. */
export function smsTagsOf(definition: SmsTemplateDefinition): readonly SmsTagDefinition[] {
  return [...definition.tags, SMS_BRAND_TAG];
}
