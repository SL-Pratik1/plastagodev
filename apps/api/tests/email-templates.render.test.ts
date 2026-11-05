import { EMAIL_TEMPLATE_KEYS } from '@plastago/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { TEMPLATE_DEFINITIONS, tagsOf } from '../src/integrations/email-templates/catalogue.js';
import { setTemplateOverrides } from '../src/integrations/email-templates/overrides.js';
import {
  defaultTextOf,
  renderTemplate,
  sampleFill,
  templateIssues,
} from '../src/integrations/email-templates/render.js';
import { buildOtpEmail } from '../src/integrations/otp-messages.js';
import {
  buildCertificateEmail,
  buildInvoiceEmail,
  buildJobBookedEmail,
  buildSupportTicketEmail,
} from '../src/integrations/notice-messages.js';

/**
 * Email templates (Matt, 2 Nov) — the rules a template follows, and that the
 * built-in wording of every email obeys them.
 */

afterEach(() => {
  setTemplateOverrides(new Map());
});

const URL = 'https://customer.plastago.com.au/portal/jobs';

describe('the built-in wording', () => {
  it('covers every email, once', () => {
    expect(TEMPLATE_DEFINITIONS.map((definition) => definition.key).sort()).toEqual(
      [...EMAIL_TEMPLATE_KEYS].sort(),
    );
  });

  it.each(TEMPLATE_DEFINITIONS.map((definition) => [definition.key, definition] as const))(
    '%s passes its own checks and fills every tag it uses',
    (key, definition) => {
      expect(templateIssues(key, defaultTextOf(definition))).toEqual([]);

      const email = renderTemplate(key, sampleFill(key, URL));
      expect(email.html).not.toMatch(/\{\{/);
      expect(email.text).not.toMatch(/\{\{/);
      if (definition.subject !== null) expect(email.subject).not.toBe('');
      // Every tag it declares is something its default can show.
      for (const tag of tagsOf(definition)) expect(tag.sample).not.toBe('');
    },
  );
});

describe('rendering', () => {
  it('escapes every detail — a site name can never become HTML', () => {
    const email = buildJobBookedEmail('a@b.com', {
      jobNumber: 1,
      siteName: '<script>alert(1)</script> **bold**',
      when: 'Thu 27 Nov',
      accountName: 'Acme',
    });

    expect(email.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; **bold**');
    expect(email.html).not.toContain('<script>');
  });

  it('turns the template’s own **bold** into bold, and keeps it out of the plain text', () => {
    const email = buildJobBookedEmail('a@b.com', {
      jobNumber: 1,
      siteName: '12 Smith St',
      when: 'Thu 27 Nov',
      accountName: 'Acme',
    });

    expect(email.html).toContain('<strong>12 Smith St</strong>');
    expect(email.text).toContain('12 Smith St — plasterboard pickup booked for Thu 27 Nov.');
    expect(email.text).not.toContain('**');
  });

  it('draws {{button}} as the button, and writes the link out in the plain text', () => {
    const email = buildJobBookedEmail('a@b.com', {
      jobNumber: 1,
      siteName: 'S',
      when: 'W',
      accountName: 'A',
    });

    expect(email.html).toMatch(
      /<a href="[^"]+\/portal\/jobs" style="display:inline-block[^>]+>Track this pickup<\/a>/,
    );
    expect(email.text).toMatch(/Track this pickup: \S+\/portal\/jobs/);
  });

  it('leaves out a paragraph whose detail is empty — no PO, no PO line', () => {
    const context = {
      accountName: 'Acme',
      invoiceNumber: 'PGE-1',
      totalIncGst: '10.00',
      dueOn: null,
      paymentTermsDays: 7,
      jobNumber: null,
    };

    const without = buildInvoiceEmail('a@b.com', { ...context, poNumber: null });
    const withPo = buildInvoiceEmail('a@b.com', { ...context, poNumber: 'PO-88213' });

    expect(without.text).not.toContain('purchase order');
    expect(without.text).not.toContain('Pickup: job');
    expect(withPo.html).toContain('Your purchase order: <strong>PO-88213</strong>');
    expect(withPo.mailbox).toBe('accounts');
  });

  it('leaves the button out when there is no link this time', () => {
    const email = buildSupportTicketEmail('a@b.com', {
      reference: 'A new ticket',
      from: 'the portal',
      summary: null,
      reason: null,
      reportedFrom: null,
      sortdUrl: null,
    });

    expect(email.html).not.toContain('Answer it in Sortd');
    expect(email.subject).toBe('A new support ticket — the portal');
  });

  it('says a PDF is attached only when one is', () => {
    const context = {
      accountName: 'Acme',
      reference: 'PG-CERT-1',
      kgDiverted: 1840,
      areaM2: null,
      siteName: null,
      jobNumber: null,
    };

    const attached = buildCertificateEmail('a@b.com', context, Buffer.from('%PDF'));
    const missing = buildCertificateEmail('a@b.com', context, null);

    expect(attached.text).toContain('The certificate is attached to this email');
    expect(attached.attachments).toHaveLength(1);
    expect(missing.text).not.toContain('attached');
    expect(missing.html).toContain('1,840 kg of plasterboard waste from your sites');
  });

  it('shows the sign-in code large, and never in the subject', () => {
    const email = buildOtpEmail('a@b.com', '482913');

    expect(email.html).toContain('font-size:34px');
    expect(email.html).toContain('482913');
    expect(email.subject).not.toContain('482913');
  });
});

describe('an edit', () => {
  it('is what the email says, once loaded', () => {
    setTemplateOverrides(
      new Map([
        [
          'job-booked',
          {
            subject: 'Booked: {{siteName}}',
            body: 'G’day! **{{siteName}}** is booked.\n\n{{button}}',
            buttonLabel: 'Have a look',
          },
        ],
      ]),
    );

    const email = buildJobBookedEmail('a@b.com', {
      jobNumber: 1,
      siteName: 'S',
      when: 'W',
      accountName: 'A',
    });

    expect(email.subject).toBe('Booked: S');
    expect(email.html).toContain('G’day! <strong>S</strong> is booked.');
    expect(email.html).toContain('>Have a look</a>');
  });

  it('changes the footer on every email', () => {
    setTemplateOverrides(
      new Map([['footer', { subject: '', body: 'PlastaGo · ABN 12 345', buttonLabel: null }]]),
    );

    const email = buildJobBookedEmail('a@b.com', {
      jobNumber: 1,
      siteName: 'S',
      when: 'W',
      accountName: 'A',
    });

    expect(email.html).toContain('PlastaGo · ABN 12 345');
    expect(email.text.endsWith('PlastaGo · ABN 12 345')).toBe(true);
  });
});

describe('checking an edit', () => {
  const base = { subject: 'Hi', body: 'Your code is {{code}}', buttonLabel: null };

  it('names a tag the email does not have, and lists the ones it does', () => {
    const issues = templateIssues('sign-in-code', { ...base, body: '{{code}} for {{siteName}}' });
    expect(issues).toEqual([
      expect.objectContaining({
        path: 'body',
        message: expect.stringContaining('{{siteName}} is not a tag this email has'),
      }),
    ]);
    expect(issues[0]?.message).toContain('{{code}}');
  });

  it('refuses to drop a tag the email cannot work without', () => {
    expect(templateIssues('sign-in-code', { ...base, body: 'Welcome back' })).toEqual([
      expect.objectContaining({ path: 'body', message: expect.stringContaining('Keep {{code}}') }),
    ]);
  });

  it('keeps the code out of the subject — it shows on a locked phone', () => {
    expect(templateIssues('sign-in-code', { ...base, subject: 'Code {{code}}' })).toEqual([
      expect.objectContaining({
        path: 'subject',
        message: expect.stringContaining('locked phone'),
      }),
    ]);
  });

  it('needs the button worded when the email shows it', () => {
    const issues = templateIssues('password-link', {
      subject: 'Reset',
      body: '{{button}}',
      buttonLabel: '',
    });
    expect(issues).toEqual([expect.objectContaining({ path: 'buttonLabel' })]);
  });

  it('needs a subject on an email, and none on the footer', () => {
    expect(
      templateIssues('job-cancelled', { subject: ' ', body: 'Cancelled', buttonLabel: null }),
    ).toEqual([expect.objectContaining({ path: 'subject' })]);
    expect(
      templateIssues('footer', { subject: '', body: '{{brandName}}', buttonLabel: null }),
    ).toEqual([]);
  });

  it('knows {{button}} only on an email that has one', () => {
    expect(
      templateIssues('job-cancelled', {
        subject: 'Cancelled',
        body: '{{button}}',
        buttonLabel: null,
      }),
    ).toEqual([
      expect.objectContaining({ message: expect.stringContaining('{{button}} is not a tag') }),
    ]);
  });
});
