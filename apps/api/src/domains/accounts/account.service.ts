import {
  CONTACTS_PER_ACCOUNT_MAX,
  OPEN_JOB_STATUSES,
  normaliseMobile,
  type Account,
  type AccountCommercialTerms,
  type AccountDraft,
  type AccountListItem,
  type AccountType,
  type AccountUpdate,
  type BrandId,
  type CaptureMode,
  type CertificateDelivery,
  type CertificateType,
  type CommercialTermsImpact,
  type CommercialTermsResult,
  type Contact,
  type ContactDraft,
  type InvitationResult,
  type PageMeta,
  type PoPolicy,
  type Role,
  type Zone,
} from '@plastago/shared';
import { AppError } from '../../lib/app-error.js';
import { logger } from '../../lib/logger.js';
import { buildWelcomeEmail } from '../../integrations/notice-messages.js';
/*
 * The one send function (M8.1). Imported here rather than reimplemented so a
 * welcome email obeys the same once-only guard, the same contact preferences
 * and the same never-throw rule as every other message the platform sends.
 */
import { outboundService } from '../notifications/outbound.service.js';
/*
 * Supervisors live in the portal domain because that is where the customer
 * manages them. Read from here, not re-queried, so "who can still sign in" has
 * one definition — the same one the portal screen shows.
 */
import { supervisorRepository } from '../portal/supervisor.repository.js';
// Written by the account rules that have to reach open jobs: the
// risk-assessment and induction switches, and a re-priced rate card.
import {
  countRepriceableJobs,
  jobRepository,
  repriceableJobs,
} from '../jobs/job.repository.js';
import { jobService } from '../jobs/job.service.js';
// A PO requirement switched off releases what was waiting on it.
import { invoiceRepository } from '../invoices/invoice.repository.js';
import { invoiceService } from '../invoices/invoice.service.js';
// Read-only: "does this rate card exist?" is the settings domain's question.
import { settingsRepository } from '../settings/settings.repository.js';
import { brandRepository } from '../brands/brand.repository.js';
// The customer's own portal login, made alongside the welcome email.
import { userRepository } from '../users/user.repository.js';
import {
  accountRepository,
  type AccountScope,
  type ContactWrite,
  type ListAccountsQuery,
} from './account.repository.js';

/*
 * `TERMS_VERSION` used to live here. The terms feature was removed on the
 * client's instruction — see the note in `packages/shared/src/schemas/party.ts`.
 */

/** The roles whose view is narrowed to their own account. */
const CUSTOMER_ROLES = new Set<Role>(['customer-administrator', 'customer-site-supervisor']);

/** What the caller is, as the service needs it. */
export interface Caller {
  roles: readonly Role[];
  /** Set for the two customer roles; null for office and admin. */
  accountId: string | null;
  /** Who is acting, for the job trail. Optional: most account rules never write one. */
  name?: string;
}

/**
 * Everything an account needs, whichever door it came through.
 *
 * Deliberately the union of what the two callers hold: the direct-create draft
 * and a lead conversion. A field that belongs on one belongs on both — that is
 * the whole reason this type exists rather than two near-identical call sites.
 */
export interface AccountProvision {
  customerCode: string;
  legalName: string;
  abn: string;
  accountType: AccountType;
  brandId: BrandId;
  rateCardId: string;
  poPolicy: PoPolicy;
  captureMode: CaptureMode;
  paymentTermsDays: number;
  primaryZoneId: Zone;
  accountsContactName: string;
  accountsContactEmail: string;
  notes: string;
  /** Whether the caller will follow up with `sendWelcome`. Validated here. */
  sendInvitation: boolean;
  /** Matt, 21 Oct. Needs m² + kg, and an address if emailed — see `assertCertificateRule`. */
  receivesCertificates: boolean;
  /** Matt, 2 Nov — emailed as each is issued, or portal only. */
  certificateDelivery: CertificateDelivery;
  /** Already parsed into a clean list by `CertificateEmailsSchema`. */
  certificateEmails: string[];
  /** Matt, 16 Nov — what their certificates show: m² and kg, or kg only. */
  certificateType: CertificateType;
  /*
   * `termsAgreedOffSystem` used to be here, and was the ONE field the two doors
   * answered differently — the last thing standing between them. It went with
   * the terms feature, so the two paths are now identical by construction
   * rather than by agreement.
   */
}

/** The create response: the row for the grid, plus what actually reached them. */
export interface CreatedAccount {
  account: AccountListItem;
  /** `null` when no invitation was asked for. */
  welcome: InvitationResult | null;
}

const log = logger.child({ module: 'accounts' });

/**
 * Service layer — business rules. No Express, no Mongoose.
 *
 * The rules here are the ones that would otherwise be reimplemented slightly
 * differently in the browser and on the server: what makes a code valid, when
 * an account counts as onboarded, and who may see whose account.
 */
export const accountService = {
  async list(
    query: ListAccountsQuery,
    caller: Caller,
  ): Promise<{ data: AccountListItem[]; meta: PageMeta }> {
    return accountRepository.list(query, scopeFor(caller));
  },

  /**
   * One account.
   *
   * ⚠️ Out-of-scope reads return NOT_FOUND, not FORBIDDEN. A 403 confirms the
   * account exists, which tells a customer something about another customer —
   * "no such account" is both safer and true from where they are standing.
   */
  async get(id: string, caller: Caller): Promise<Account> {
    const account = await accountRepository.findById(id, scopeFor(caller));
    if (!account) throw AppError.notFound('That account could not be found');
    return account;
  },

  /**
   * Create an account — the shared core both doors run through.
   *
   * ── Why this is one function and not two ──────────────────────────────────
   * There are two ways an account comes into existence: typed in on the
   * Customers tab, or converted from a lead. They were separate implementations
   * that drifted, and the drift was invisible to anybody looking at only one of
   * them — a rate card silently defaulted on one screen and forced on the other,
   * a duplicate code that suggested a free one here and did not there, a contact
   * rule enforced in one place. Two doors into the same room have to leave the
   * room in the same state.
   *
   * ⚠️ It does NOT send the welcome email. `sendWelcome` is separate and the
   * caller runs it LAST, once everything that can still fail has succeeded —
   * conversion has a lead to mark converted in between, and an email sent before
   * that mark would go out for an account the next step might reject.
   */
  async provision(input: AccountProvision): Promise<AccountListItem> {
    const code = input.customerCode.trim().toUpperCase();

    /*
     * Checked before the insert so the message names the field.
     *
     * The unique index is still the real guard — two simultaneous creates would
     * both pass this check — but a raw duplicate-key error reaches the office as
     * "E11000 duplicate key", which tells them nothing about what to change.
     */
    if (await accountRepository.codeExists(code)) {
      /*
       * The suggestion is the point.
       *
       * Both screens propose "first three letters + 001", so every builder whose
       * name starts the same way collides on the same code — and a bare "that
       * code is taken" asks the office to guess against a list only the server
       * can see.
       */
      const suggestion = await accountRepository.nextFreeCode(code);

      // Constructed directly rather than via `AppError.conflict`, which takes no
      // issues — the field path is what lets the form highlight the right input.
      throw new AppError(409, 'CONFLICT', `${code} is already in use by another account`, {
        issues: [
          {
            path: 'customerCode',
            message: suggestion
              ? `${suggestion} is free — use that, or type another code.`
              : 'That customer code already belongs to another account',
          },
        ],
      });
    }

    /*
     * WARNING: the rate card must EXIST.
     *
     * It used to be an enum, so Mongo refused an unknown value and the check
     * was implicit. Cards are runtime data now — an administrator adds them —
     * so an id that names nothing would be accepted and the account would fail
     * to price its first booking, on a booking form, in front of a customer.
     * Failing here names the field instead.
     */
    await assertRateCardExists(input.rateCardId);

    /*
     * WARNING: the brand must exist and be trading (2 Nov). Brands became
     * records an administrator creates and archives, so Mongo no longer refuses
     * an id that names nothing — and a new customer on a retired letterhead
     * would get invoices nobody meant to send.
     */
    await assertBrandActive(input.brandId);

    /*
     * WARNING: the zone must EXIST — the same story as the rate card above, and
     * it became true on the same day.
     *
     * `enum: ZONES` on the model was the only thing rejecting an unknown zone.
     * Zones are runtime data now, so `primaryZoneId: '68f3…dead'` would save
     * cleanly and the account would carry a zone nothing can name — on the
     * customer detail screen, on the accounts grid, and in the financial report.
     */
    await assertZoneExists(input.primaryZoneId);

    const contactName = input.accountsContactName.trim();
    const contactEmail = input.accountsContactEmail.trim();

    /*
     * An email with nobody attached to it is a support call waiting to happen —
     * the office cannot tell later whose address it was.
     */
    if (contactEmail !== '' && contactName === '') {
      throw AppError.validation('Name the person that email belongs to', [
        { path: 'accountsContactName', message: 'Who handles their invoices?' },
      ]);
    }

    /*
     * ⚠️ Refused BEFORE the account exists, not reported as a failed send after.
     *
     * "Email them the onboarding link" with no address to email is a promise the
     * screen cannot keep: the account opens, the toast says an invitation is on
     * its way, and nothing was ever queued. Whoever ticked the box has no reason
     * to look again. Asking for the address now is the only moment this is still
     * cheap to fix.
     */
    if (input.sendInvitation && contactEmail === '') {
      throw AppError.validation('There is no address to send the invitation to', [
        {
          path: 'accountsContactEmail',
          message: 'Add an email address, or untick the invitation',
        },
      ]);
    }

    /*
     * ⚠️ The invitation now creates the customer's portal login (see
     * `sendWelcome`), and a login belongs to ONE person. An address that
     * already signs in — a member of staff, or somebody at another customer —
     * cannot be given a second one, and "sign in with this email" would open
     * THEIR login instead. Refused here, before the account exists, while it
     * is still a form to correct rather than a mess to untangle.
     */
    if (
      input.sendInvitation &&
      (await userRepository.identifierTaken({ email: contactEmail.toLowerCase(), mobile: null }))
    ) {
      throw AppError.validation('That email already signs in to PlastaGo', [
        {
          path: 'accountsContactEmail',
          message:
            'Use a different email for this account, or untick the invitation and add their login from Users',
        },
      ]);
    }

    assertCertificateRule({
      receivesCertificates: input.receivesCertificates,
      captureMode: input.captureMode,
      certificateDelivery: input.certificateDelivery,
      certificateEmails: input.certificateEmails,
      captureModePath: 'captureMode',
    });

    return accountRepository.create({
      code,
      name: input.legalName.trim(),
      accountType: input.accountType,
      brandId: input.brandId,
      rateCardId: input.rateCardId,
      poPolicy: input.poPolicy,
      captureMode: input.captureMode,
      abn: input.abn.trim(),
      paymentTermsDays: input.paymentTermsDays,
      primaryZoneId: input.primaryZoneId,
      notes: input.notes.trim(),
      contact: contactName === '' ? null : { name: contactName, email: contactEmail || null },
      receivesCertificates: input.receivesCertificates,
      certificateDelivery: input.certificateDelivery,
      certificateEmails: input.certificateEmails,
      certificateType: input.certificateType,
      /*
       * Matt, 21 Oct — the onboarding tick IS the terms question. Ticked: their
       * administrator signs the terms on first sign-in. Unticked: covered by a
       * signed contract. Both doors pass the same tick, so they cannot differ.
       */
      termsRequired: input.sendInvitation,
    });
  },

  /**
   * "Your account is open" — the last step, and the only one allowed to fail.
   *
   * ⚠️ Never throws, and must be called LAST. This is the worst possible place
   * to lose an account that already exists: the code is taken and, on a
   * conversion, the lead is marked converted — and neither can be undone by a
   * mail server being down. So the outcome is RETURNED rather than thrown, and
   * the screen tells the office which of the two happened while they can still
   * act on it.
   */
  async sendWelcome(
    account: AccountListItem,
    recipient: { contactName: string; email: string },
    /** Who set the account up — recorded on the login it creates. */
    invitedBy: string = 'PlastaGo',
  ): Promise<InvitationResult> {
    const email = recipient.email.trim().toLowerCase();

    /*
     * The login the email tells them to use.
     *
     * ⚠️ The email says "sign in here, enter this address and we will send you
     * a code" — and nothing ever created a login for that address. Sign-in only
     * finds people with a login, so the code never came: in production the
     * screen even says it was sent (the decoy, by design). Every new customer's
     * first experience of the portal was being unable to get into it.
     *
     * So the login is made first, as the account's portal administrator, and
     * the email only goes when it exists.
     */
    const login = await ensurePortalLogin(account, recipient.contactName, email, invitedBy);

    if (!login) {
      return {
        outcome: 'failed',
        channel: 'email',
        toMasked: null,
        detail: 'Their portal login could not be created — add them from Users, then send the invitation',
      };
    }

    const welcome = await outboundService.send({
      event: 'account-welcome',
      subjectKey: `account-welcome:${account.id}`,
      recipient: { email: email || null, mobile: null },
      email: (to) =>
        buildWelcomeEmail(to, {
          contactName: recipient.contactName,
          legalName: account.name,
          customerCode: account.code,
        }),
      accountId: account.id,
    });

    log.info({ accountId: account.id, outcome: welcome.outcome }, 'welcome email attempted');

    return welcome;
  },

  /**
   * Create an account directly, with no lead behind it.
   *
   * Matt, 6:10: *"we need the ability to create customer accounts manually
   * without going through the lead and invite process. For the larger builders
   * like Clarendon Homes… we'll just create the account for them."*
   */
  async create(draft: AccountDraft, caller?: Pick<Caller, 'name'>): Promise<CreatedAccount> {
    const account = await this.provision({
      customerCode: draft.customerCode,
      legalName: draft.legalName,
      abn: draft.abn,
      accountType: draft.accountType,
      brandId: draft.brandId,
      rateCardId: draft.rateCardId,
      poPolicy: draft.poPolicy,
      captureMode: draft.captureMode,
      paymentTermsDays: draft.paymentTermsDays,
      primaryZoneId: draft.primaryZoneId,
      accountsContactName: draft.accountsContactName,
      accountsContactEmail: draft.accountsContactEmail,
      notes: draft.notes,
      sendInvitation: draft.sendInvitation,
      receivesCertificates: draft.receivesCertificates,
      certificateDelivery: draft.certificateDelivery,
      certificateEmails: draft.certificateEmails,
      certificateType: draft.certificateType,
    });

    // Last, and unable to throw — see `sendWelcome`.
    const welcome = draft.sendInvitation
      ? await this.sendWelcome(
          account,
          {
            contactName: draft.accountsContactName.trim(),
            email: draft.accountsContactEmail.trim(),
          },
          caller?.name,
        )
      : null;

    return { account, welcome };
  },

  /**
   * Correct an existing account's details.
   *
   * ── Why this endpoint exists ──────────────────────────────────────────────
   * Because an account could be created and then never edited. The only two
   * things the API would change afterwards were the risk-assessment switch and
   * builder ↔ contractor — so a misspelt company name, a wrong ABN, a moved
   * registered address or a mistyped accounts email were permanent, and the
   * only workaround was a second account with the same ABN, which splits a
   * customer's invoices and their history.
   *
   * Worse, four of these fields could only ever be written by the CUSTOMER, on
   * a portal form, and were returned by no endpoint at all — so the people who
   * raise the invoices could neither see nor fix the details the invoice is
   * printed from.
   *
   * ⚠️ Not a customer's endpoint. A customer administrator changes their own
   * details through the portal, where the form is theirs and the wording says
   * so. Refused here independently of the route's role gate, because only the
   * service's refusal is a boundary.
   *
   * ⚠️ Nothing here re-prices anything. The rate card, the payment terms, the
   * PO policy and the capture mode are absent from `AccountUpdate` entirely.
   */
  async update(id: string, input: AccountUpdate, caller: Caller): Promise<Account> {
    if (isCustomer(caller)) {
      throw AppError.forbidden('Only the office can edit an account’s details');
    }

    // Left out by an older client: keep what is stored, and still check it.
    const before = await this.get(id, caller);
    assertCertificateRule({
      receivesCertificates: input.receivesCertificates ?? before.receivesCertificates,
      captureMode: before.captureMode,
      certificateDelivery: input.certificateDelivery ?? before.certificateDelivery,
      certificateEmails: input.certificateEmails,
      // The capture mode is not on this form, so the tick is what gets the message.
      captureModePath: 'receivesCertificates',
    });

    const updated = await accountRepository.update(id, {
      name: input.legalName.trim(),
      tradingName: input.tradingName.trim() || null,
      abn: input.abn.trim(),
      addressLine: input.addressLine.trim() || null,
      suburb: input.suburb.trim() || null,
      postcode: input.postcode.trim() || null,
      certificateEmails: input.certificateEmails,
      receivesCertificates: input.receivesCertificates,
      certificateDelivery: input.certificateDelivery,
      certificateType: input.certificateType,
      notes: input.notes.trim(),
    });

    if (!updated) throw AppError.notFound('That account could not be found');

    log.info({ accountId: id, by: caller.roles.join(',') }, 'account details corrected');

    // The server's answer, not the caller's optimistic guess — the detail page
    // renders what was actually stored, including the fields it normalised.
    return this.get(id, caller);
  },

  /* ── Contacts (Matt, 7 Dec: "editable recipients") ───────────────────────
   * Several people per customer, each ticked for Invoices, Pickup emails, or
   * both. The office only: a customer sees their contacts in the portal and
   * switches channels there, but cannot add or remove people (agreed 8 Dec).
   */

  /** Add a contact. Returns the customer's whole list, as the tab shows it. */
  async addContact(accountId: string, draft: ContactDraft, caller: Caller): Promise<Contact[]> {
    assertOfficeEditsContacts(caller);
    if (!(await accountRepository.exists(accountId))) {
      throw AppError.notFound('That customer could not be found');
    }

    const contacts = await accountRepository.contactsOf(accountId);
    if (contacts.length >= CONTACTS_PER_ACCOUNT_MAX) {
      throw AppError.conflict(
        `A customer can have up to ${String(CONTACTS_PER_ACCOUNT_MAX)} contacts — remove one first, or use a shared mailbox`,
      );
    }

    const write = contactWrite(draft);
    assertNoClash(contacts, write, null);

    const added = await accountRepository.addContact(accountId, write);
    log.info(
      { accountId, contactId: added.id, by: caller.roles.join(',') },
      'customer contact added',
    );
    return accountRepository.contactsOf(accountId);
  },

  /** Change a contact. Returns the customer's whole list. */
  async updateContact(
    accountId: string,
    contactId: string,
    draft: ContactDraft,
    caller: Caller,
  ): Promise<Contact[]> {
    assertOfficeEditsContacts(caller);

    const contacts = await accountRepository.contactsOf(accountId);
    if (!contacts.some((contact) => contact.id === contactId)) {
      throw AppError.notFound('That contact could not be found — it may have been removed');
    }

    const write = contactWrite(draft);
    assertNoClash(contacts, write, contactId);

    const updated = await accountRepository.updateContact(accountId, contactId, write);
    if (!updated) {
      throw AppError.notFound('That contact could not be found — it may have been removed');
    }

    log.info({ accountId, contactId, by: caller.roles.join(',') }, 'customer contact changed');
    return accountRepository.contactsOf(accountId);
  },

  /** Remove a contact. Returns the customer's whole list. */
  async removeContact(accountId: string, contactId: string, caller: Caller): Promise<Contact[]> {
    assertOfficeEditsContacts(caller);

    const removed = await accountRepository.removeContact(accountId, contactId);
    if (!removed) {
      throw AppError.notFound('That contact could not be found — it may have been removed');
    }

    log.info({ accountId, contactId, by: caller.roles.join(',') }, 'customer contact removed');
    return accountRepository.contactsOf(accountId);
  },

  /**
   * What changing this account's commercial terms would touch — shown in the
   * dialog BEFORE the office saves, so "update their price too" is a choice
   * made knowing how many jobs it moves.
   */
  async commercialTermsImpact(id: string, caller: Caller): Promise<CommercialTermsImpact> {
    if (isCustomer(caller)) {
      throw AppError.forbidden('Only the office can change an account’s commercial terms');
    }
    // Not found answers 404 here rather than a pair of zeros.
    await this.get(id, caller);

    const [openJobs, awaitingPoInvoices] = await Promise.all([
      countRepriceableJobs(id, OPEN_JOB_STATUSES),
      invoiceRepository.countAwaitingPo(id),
    ]);
    return { openJobs, awaitingPoInvoices };
  },

  /**
   * Change the rate card, payment terms, PO policy and capture mode.
   *
   * Matt, 21 Oct: *"there's currently no way to change the rate card that
   * they're on… commercial terms, the rate card, payment terms, all of that."*
   *
   * ── What else moves ───────────────────────────────────────────────────────
   *  • Open jobs keep the price they were booked at, unless the office opts
   *    them in with `repriceOpenJobs` — and then only when the CARD changed.
   *    Nothing on an invoice ever moves. A job the new card cannot price keeps
   *    its old price and is named in the answer.
   *  • Switching the PO requirement off releases their Awaiting-PO invoices,
   *    which would otherwise wait forever for a PO nobody will send.
   */
  async setCommercialTerms(
    id: string,
    input: AccountCommercialTerms,
    caller: Caller,
  ): Promise<CommercialTermsResult> {
    if (isCustomer(caller)) {
      throw AppError.forbidden('Only the office can change an account’s commercial terms');
    }

    const before = await this.get(id, caller);

    // Certificates are weighed, so a customer who receives them keeps their kg.
    if (before.receivesCertificates && input.captureMode !== 'area-and-weight') {
      throw AppError.validation('This customer receives certificates, which need kg', [
        {
          path: 'captureMode',
          message: 'Keep m² + kg, or untick Receives certificates on Edit details first',
        },
      ]);
    }

    const card = await settingsRepository.findRateCard(input.rateCardId);
    if (!card) {
      throw AppError.validation('That rate card does not exist', [
        { path: 'rateCardId', message: 'Pick one from the list — it may have been deleted' },
      ]);
    }

    const updated = await accountRepository.setCommercialTerms(id, {
      rateCardId: input.rateCardId,
      paymentTermsDays: input.paymentTermsDays,
      poPolicy: input.poPolicy,
      captureMode: input.captureMode,
    });
    if (!updated) throw AppError.notFound('That account could not be found');

    const actor = caller.name ?? 'The office';

    const releasedInvoices =
      before.poPolicy === 'required-before-invoice' &&
      input.poPolicy !== 'required-before-invoice'
        ? await invoiceService.releaseAwaitingPoForAccount(id)
        : 0;

    let repricedJobs = 0;
    const notRepriced: CommercialTermsResult['notRepriced'] = [];

    if (input.repriceOpenJobs && input.rateCardId !== before.rateCardId) {
      // One at a time: a handful of jobs, and each one stands or fails alone.
      for (const job of await repriceableJobs(id, OPEN_JOB_STATUSES)) {
        try {
          const result = await jobService.reprice(job.id, input.rateCardId, {
            actor,
            reason: `Rate card changed to ${card.label}`,
          });
          if (result) repricedJobs += 1;
        } catch (error) {
          notRepriced.push({
            jobNumber: job.jobNumber,
            reason: error instanceof AppError ? error.message : 'It could not be priced',
          });
        }
      }
    }

    log.info(
      {
        accountId: id,
        from: {
          rateCardId: before.rateCardId,
          paymentTermsDays: before.paymentTermsDays,
          poPolicy: before.poPolicy,
          captureMode: before.captureMode,
        },
        to: {
          rateCardId: input.rateCardId,
          paymentTermsDays: input.paymentTermsDays,
          poPolicy: input.poPolicy,
          captureMode: input.captureMode,
        },
        repricedJobs,
        notRepriced: notRepriced.length,
        releasedInvoices,
        by: actor,
      },
      'commercial terms changed',
    );

    return {
      account: await this.get(id, caller),
      repricedJobs,
      notRepriced,
      releasedInvoices,
    };
  },

  /**
   * M4.8b — turn the risk-assessment requirement on or off for an account.
   *
   * Returns the updated account so the screen renders the server's answer
   * rather than its own optimistic guess. It matters more here than usual: this
   * switch changes what a DRIVER is made to do at a fence, and a UI showing
   * "on" while the record says "off" is a compliance gap wearing a tick.
   */
  /**
   * M7.5 — choose the invoice template this account is billed on.
   *
   * ── Why the template is checked, and not defaulted on a miss ──────────────
   * ⚠️ Same reasoning as the rate card above. An account pointed at a template
   * that no longer exists falls back to its brand SILENTLY at render time, so
   * the invoice goes out on the wrong letterhead and looks entirely healthy
   * doing it. Refusing here is the only point at which anybody finds out.
   *
   * Null is not a miss — it is the explicit "follow the brand", and it is what
   * almost every account should carry.
   */
  async setInvoiceTemplate(
    id: string,
    invoiceTemplateId: string | null,
    caller: Caller,
  ): Promise<Account> {
    // Commercial, so the office decides it. Checked before the write.
    if (isCustomer(caller)) {
      throw AppError.forbidden('Only the office can change an account’s invoice template');
    }

    if (invoiceTemplateId !== null) {
      if (!(await settingsRepository.findInvoiceTemplate(invoiceTemplateId))) {
        throw AppError.validation('That invoice template does not exist', [
          {
            path: 'invoiceTemplateId',
            message: 'Pick one from the list — it may have been renamed or deleted',
          },
        ]);
      }
    }

    const updated = await accountRepository.setInvoiceTemplate(id, invoiceTemplateId);
    if (!updated) throw AppError.notFound('That account could not be found');

    return this.get(id, caller);
  },

  /**
   * M4.8b — switch the account's Site Risk Assessment rule on or off.
   *
   * ── Why open jobs change too ──────────────────────────────────────────────
   * A job copies the rule when it is booked. Changing only the account left
   * every job already booked on the old rule, so a driver standing on site
   * saw "Optional here" for a customer the office had just made it compulsory
   * for. Open jobs — including one a driver is on right now — take the new
   * rule; finished jobs keep the one they were done under, for audit.
   *
   * Each job that changes gets an entry on its timeline saying who changed the
   * rule, because the rule on that job no longer matches the one it was booked
   * under and an auditor has to be able to see why.
   *
   * Safe to repeat: jobs already on the new rule are skipped, so re-sending the
   * same value only fixes jobs a failed earlier attempt left behind.
   */
  async setRiskAssessmentRequired(id: string, required: boolean, caller: Caller): Promise<Account> {
    // Office decision, not a customer's. Checked before the write, not after.
    if (isCustomer(caller)) {
      throw AppError.forbidden('Only the office can change the risk assessment rule');
    }

    const updated = await accountRepository.setRiskAssessmentRequired(id, required);
    if (!updated) throw AppError.notFound('That account could not be found');

    const changedJobs = await jobRepository.setRiskAssessmentOnOpenJobs(
      id,
      required,
      OPEN_JOB_STATUSES,
    );

    await Promise.all(
      changedJobs.map((job) =>
        jobRepository.appendEvent({
          jobId: job.id,
          label: required
            ? 'Site risk assessment now required'
            : 'Site risk assessment no longer required',
          actor: caller.name ?? 'The office',
          status: null,
          detail: 'The customer’s rule changed after this job was booked.',
        }),
      ),
    );

    log.info(
      { accountId: id, required, openJobsUpdated: changedJobs.length },
      'risk assessment rule changed',
    );

    return this.get(id, caller);
  },

  /**
   * Matt, 7 Dec — switch the customer's induction rule on or off.
   *
   * ── Why it lives on the customer now ──────────────────────────────────────
   * *"Induction required option can be removed as this should be a customer
   * option, not a per-site option."* It was a tick on each booking, so whether
   * a driver was warned depended on who filled the form in that day. The
   * booking forms no longer ask; each new job copies this rule instead.
   *
   * ── Why open jobs change too ──────────────────────────────────────────────
   * The same reasoning as the risk assessment above, and the same boundary
   * (the user's decision, 7 Dec): a job booked before the change would
   * otherwise show the old rule to the driver on their way there. Open jobs —
   * including one a driver is on now — take the new rule; finished jobs keep
   * the one they were done under. Each job that changes gets a trail entry
   * naming who changed it, and re-sending the same value touches nothing.
   *
   * A badge, not a gate: nothing here stops a driver starting a job.
   */
  async setInductionRequired(id: string, required: boolean, caller: Caller): Promise<Account> {
    // Office decision, not a customer's. Checked before the write, not after.
    if (isCustomer(caller)) {
      throw AppError.forbidden('Only the office can change the induction rule');
    }

    const updated = await accountRepository.setInductionRequired(id, required);
    if (!updated) throw AppError.notFound('That account could not be found');

    const changedJobs = await jobRepository.setInductionOnOpenJobs(id, required, OPEN_JOB_STATUSES);

    await Promise.all(
      changedJobs.map((job) =>
        jobRepository.appendEvent({
          jobId: job.id,
          label: required ? 'Site induction now required' : 'Site induction no longer required',
          actor: caller.name ?? 'The office',
          status: null,
          detail: 'The customer’s rule changed after this job was booked.',
        }),
      ),
    );

    log.info(
      { accountId: id, required, openJobsUpdated: changedJobs.length },
      'induction rule changed',
    );

    return this.get(id, caller);
  },

  /**
   * Move an account between the two journeys — builder or contractor.
   *
   * ── Why this endpoint exists ──────────────────────────────────────────────
   * The type decides whether the customer gets site supervisors and whether
   * their booking form asks for the area and bag count (Matt, 21:55). It was
   * settable only at creation, so a wrong choice — or a customer whose business
   * changed — was permanent, and the workaround was a second account with the
   * same ABN, which splits their invoices and their history.
   *
   * ⚠️ Builder → contractor is refused while supervisors can still sign in.
   * The contractor journey has no supervisor screen, so their logins would keep
   * working with nobody able to see, suspend or replace them — an account whose
   * own administrator cannot answer "who can book on my account". Suspending
   * them first is a deliberate act by the customer's administrator, which is
   * whose decision it is.
   */
  async setAccountType(id: string, accountType: AccountType, caller: Caller): Promise<Account> {
    // Office decision, not a customer's. Checked before the write, not after.
    if (isCustomer(caller)) {
      throw AppError.forbidden('Only the office can change a customer’s type');
    }

    // Read through `get` so the same scoping and not-found rules apply, and so
    // the current type is the stored one rather than something the caller sent.
    const account = await this.get(id, caller);

    // Idempotent: a retried request must not fail on the supervisor check for a
    // change it is not making.
    if (account.accountType === accountType) return account;

    if (accountType === 'contractor') {
      const supervisors = await supervisorRepository.countLive(id);

      if (supervisors > 0) {
        throw AppError.conflict(
          `${account.name} has ${String(supervisors)} site ${
            supervisors === 1 ? 'supervisor' : 'supervisors'
          } who can still sign in. A contractor account has no supervisor screen, so suspend them in the portal first.`,
        );
      }
    }

    const updated = await accountRepository.setAccountType(id, accountType);
    if (!updated) throw AppError.notFound('That account could not be found');

    return this.get(id, caller);
  },
};

/**
 * Makes sure the person the welcome email is addressed to can sign in.
 *
 * Creates them as the account's portal administrator — the welcome describes
 * exactly what that login can do (book, follow pickups, certificates,
 * invoices). `invited`, like every login nobody has used yet; the first sign-in
 * makes it active.
 *
 * An address that already has a login is left alone: `provision` refuses one
 * that belongs to somebody else, so what is found here is this account's own —
 * a welcome sent a second time, or two sends racing.
 *
 * Returns false only when a login could not be made. Never throws, for the
 * reason `sendWelcome` gives: the account already exists.
 */
async function ensurePortalLogin(
  account: AccountListItem,
  contactName: string,
  email: string,
  invitedBy: string,
): Promise<boolean> {
  if (email === '') return false;

  try {
    if (await userRepository.identifierTaken({ email, mobile: null })) return true;

    await userRepository.create({
      name: contactName.trim() || account.name,
      email,
      mobile: null,
      role: 'customer-administrator',
      roles: ['customer-administrator'],
      jobTitle: null,
      brandIds: [account.brandId],
      accountId: account.id,
      notes: 'Created with the account’s welcome email.',
      invitedBy,
    });

    log.info({ accountId: account.id }, 'portal login created for the welcome email');
    return true;
  } catch (error) {
    log.error({ err: error, accountId: account.id }, 'could not create the portal login for a welcome');
    return false;
  }
}

function isCustomer(caller: Caller): boolean {
  return caller.roles.some((role) => CUSTOMER_ROLES.has(role));
}

/** The roles that may edit an account's details may edit its contacts. */
const CONTACT_EDITORS = new Set<Role>(['super-admin', 'operations', 'office-staff']);

/** Refused here as well as on the route: only the service's refusal is a boundary. */
function assertOfficeEditsContacts(caller: Caller): void {
  if (!caller.roles.some((role) => CONTACT_EDITORS.has(role))) {
    throw AppError.forbidden('Only the office can change a customer’s contacts');
  }
}

/** The form's blanks become null; the email is lowercased and the mobile normalised. */
function contactWrite(draft: ContactDraft): ContactWrite {
  return {
    name: draft.name.trim(),
    email: draft.email.trim() === '' ? null : draft.email.trim().toLowerCase(),
    mobile: draft.mobile.trim() === '' ? null : normaliseMobile(draft.mobile),
    receivesInvoices: draft.receivesInvoices,
    receivesPickupEmails: draft.receivesPickupEmails,
  };
}

/**
 * One person, one row. Two contacts with the same email would each be sent
 * the same invoice, and a mobile on two rows makes "whose SMS switch is this?"
 * unanswerable (`preferencesFor` in the job notices).
 */
function assertNoClash(contacts: readonly Contact[], write: ContactWrite, exceptId: string | null) {
  const others = contacts.filter((contact) => contact.id !== exceptId);

  if (write.email !== null) {
    const same = others.find((contact) => contact.email?.toLowerCase() === write.email);
    if (same) {
      throw new AppError(409, 'CONFLICT', `${same.name} already has that email — edit them instead`, {
        issues: [{ path: 'email', message: `Already on this customer, for ${same.name}` }],
      });
    }
  }

  if (write.mobile !== null) {
    const same = others.find(
      (contact) => contact.mobile !== null && normaliseMobile(contact.mobile) === write.mobile,
    );
    if (same) {
      throw new AppError(409, 'CONFLICT', `${same.name} already has that mobile — edit them instead`, {
        issues: [{ path: 'mobile', message: `Already on this customer, for ${same.name}` }],
      });
    }
  }
}

/**
 * Turn a caller into a query constraint.
 *
 * ⚠️ A customer role with no `accountId` is scoped to a value that matches
 * nothing rather than to `null` — `null` means "see everything" to the
 * repository, and a misconfigured user must fail closed.
 */
function scopeFor(caller: Caller): AccountScope {
  if (!isCustomer(caller)) return { accountId: null };
  return { accountId: caller.accountId ?? '000000000000000000000000' };
}

/**
 * Refuse a rate card that does not exist.
 *
 * ── Why this lives here rather than in the schema ─────────────────────────
 * `RateCardIdSchema` validates the SHAPE of an id, which is all a schema can
 * do: whether `metricon-homes` names a real card is a question about stored
 * data, and the set of cards changes while the process is running.
 *
 * ⚠️ Not defaulted to `default` on a miss, tempting as that is. An account
 * quietly repointed at the fallback card would invoice at the wrong rates and
 * look entirely healthy doing it — a pricing incident nobody notices until the
 * customer does (M6.1).
 */
/**
 * The zone exists, and is still offered.
 *
 * ⚠️ One of the guards that REPLACED `enum: ZONES` on the account model. Mongo
 * used to refuse an unknown zone; nothing does now except this.
 *
 * Archived is refused too: a retired zone is one the office has stopped
 * servicing, and putting a new customer's primary zone there would seed a
 * relationship into a market that is being wound down.
 */
/**
 * Matt, 21 Oct: certificates go *"only to certain customers"*, and a
 * certificate states a weighed figure. So ticking "Receives certificates"
 * needs m² + kg — and, when they are EMAILED (Matt, 2 Nov), at least one
 * address to send them to. A portal-only customer needs none: nothing is sent.
 * Refused here with the field to fix, rather than issuing a certificate that
 * can never go out.
 */
function assertCertificateRule(input: {
  receivesCertificates: boolean;
  captureMode: CaptureMode;
  certificateDelivery: CertificateDelivery;
  certificateEmails: readonly string[];
  captureModePath: 'captureMode' | 'receivesCertificates';
}): void {
  if (!input.receivesCertificates) return;

  const issues = [
    ...(input.captureMode === 'area-and-weight'
      ? []
      : [
          {
            path: input.captureModePath,
            message:
              input.captureModePath === 'captureMode'
                ? 'Certificates need m² and kg — choose m² and kg under What the customer sees, or untick Receives certificates'
                : 'Certificates need m² and kg — change What the customer sees in Commercial terms first',
          },
        ]),
    ...(input.certificateDelivery === 'email' && input.certificateEmails.length === 0
      ? [
          {
            path: 'certificateEmails',
            message: 'Add where certificates are emailed, or choose Portal only',
          },
        ]
      : []),
  ];

  if (issues.length > 0) {
    throw AppError.validation(
      'Receives certificates needs m² + kg, and an address when they are emailed',
      issues,
    );
  }
}

async function assertZoneExists(zoneId: string): Promise<void> {
  const zone = await settingsRepository.findZone(zoneId);

  if (!zone) {
    throw AppError.validation('That is not a zone', [
      { path: 'primaryZoneId', message: 'Choose one of the zones from the list' },
    ]);
  }

  if (zone.archived) {
    throw AppError.validation('That zone has been retired', [
      {
        path: 'primaryZoneId',
        message: `${zone.label} is no longer serviced — choose another zone`,
      },
    ]);
  }
}

async function assertBrandActive(brandId: string): Promise<void> {
  if ((await brandRepository.findLetterhead(brandId))?.active) return;

  throw AppError.validation('Choose a brand that is still trading', [
    { path: 'brandId', message: 'That brand does not exist or has been archived' },
  ]);
}

async function assertRateCardExists(rateCardId: string): Promise<void> {
  if (await settingsRepository.findRateCard(rateCardId)) return;

  throw AppError.validation('That rate card does not exist', [
    {
      path: 'rateCardId',
      message: 'Pick a card from the list — it may have been renamed or retired',
    },
  ]);
}
