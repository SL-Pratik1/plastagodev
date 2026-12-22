import { randomBytes } from 'node:crypto';
import type {
  Role,
  XeroConnectionSummary,
  XeroContactSearchQuery,
  XeroContactSearchResult,
  XeroCustomerLink,
  XeroInvoiceStatus,
  XeroLinkSummary,
} from '@plastago/shared';
import { env } from '../../config/env.js';
import {
  isExpired,
  meansConnectionDead,
  xeroClient,
  type XeroContactRef,
  type XeroInvoiceLine,
  type XeroResult,
} from '../../integrations/xero.js';
import { AppError } from '../../lib/app-error.js';
import { logger } from '../../lib/logger.js';
import { open, seal } from '../../lib/secret-box.js';
import { brandRepository } from '../brands/brand.repository.js';
import { invoiceRepository } from '../invoices/invoice.repository.js';
import { serviceChargeDescription, xeroInvoiceNumber } from './xero-invoice-text.js';
import {
  linkStateOf,
  xeroRepository,
  type LinkableAccount,
  type XeroConnectionRow,
  type XeroContactLinkRow,
} from './xero.repository.js';

const log = logger.child({ module: 'xero-service' });

/**
 * The Xero connection and the invoice sync (I1 · M7.8).
 *
 * ── The one rule this file exists to enforce ──────────────────────────────
 * Xero rotates the refresh token on EVERY refresh and kills the one it
 * replaced. So the token in the database is not a credential that happens to
 * be stored — it is the only copy of a thing that is destroyed each time it is
 * used. Every path that refreshes goes through `withAccessToken` for that
 * reason, and that function persists the replacement before it does anything
 * else with the token it just received.
 *
 * Get this wrong and the failure is silent, delayed and total: the connection
 * works until the access token expires half an hour later, then never again,
 * and the token that could have repaired it is gone.
 */

/** Who may manage the accounting connection. */
const XERO_ADMIN_ROLES = new Set<Role>(['super-admin']);

/**
 * Who may link a customer to a Xero contact (27 Nov): the roles that hold
 * invoice finance rights — the same three as `FINANCE_ROLES` in the invoices
 * service. Which contact an invoice goes to is part of sending it.
 */
const LINK_ROLES = new Set<Role>(['super-admin', 'operations', 'office-staff']);

/** Contacts per page in the link picker. */
const CONTACT_PAGE_SIZE = 50;

/** How long somebody has to complete the Xero login. */
const STATE_TTL_MS = 10 * 60_000;

/**
 * Xero's refresh-token window. Sixty days without a refresh and the grant is
 * gone — the connection lapses and only a human can restore it.
 */
const REFRESH_TTL_MS = 60 * 24 * 60 * 60_000;

/**
 * How close to that ceiling the page starts warning.
 *
 * Seven days, because the failure it prevents is discovered at month-end
 * otherwise — the worst possible moment to find that a fortnight of invoices
 * never reached the books.
 */
const REFRESH_WARN_MS = 7 * 24 * 60 * 60_000;

/** Invoices read back per payment sweep. Bounded — Xero rate-limits per minute. */
const SWEEP_BATCH = 50;

export interface Caller {
  userId: string;
  name: string;
  roles: readonly Role[];
}

export interface XeroStatus {
  /** False when `XERO_PROVIDER=off` — the page explains rather than offering a dead button. */
  configured: boolean;
  connected: boolean;
  organisationName: string | null;
  connectedByName: string | null;
  connectedAt: string | null;
  lastRefreshAt: string | null;
  /** `connected` · `needs-reconnect` · `expiring` · `disconnected`. */
  state: 'connected' | 'needs-reconnect' | 'expiring' | 'disconnected';
  message: string | null;
  /** ISO. When the grant lapses if nothing refreshes it. */
  refreshExpiresAt: string | null;
  /** What an invoice becomes in Xero — the "Send invoices as" setting (25 Nov). */
  invoiceStatus: XeroInvoiceStatus;
  /** Who last changed that setting, and when. Null until somebody has. */
  invoiceStatusChangedBy: string | null;
  invoiceStatusChangedAt: string | null;
}

/**
 * What one invoice goes into Xero as, and why (25 Nov).
 *
 * - Already Approved in Xero → stays Approved. Xero will not take an approved
 *   invoice back to Draft, so a re-send must not ask it to.
 * - Setting is Draft → Draft.
 * - Setting is Approved, but a line has no Xero account code → Draft, with
 *   the reason. An approved invoice goes straight into the books, and a line
 *   with no account has nowhere in them to go; the accountant codes it in
 *   Xero, or the office adds the code and sends it again.
 * - Otherwise → Approved.
 */
export function chooseInvoiceStatus(input: {
  setting: XeroInvoiceStatus;
  previouslySentAs: XeroInvoiceStatus | null;
  lines: ReadonlyArray<{ description: string; accountCode: string | null }>;
}): { status: XeroInvoiceStatus; reason: string | null } {
  if (input.previouslySentAs === 'AUTHORISED') return { status: 'AUTHORISED', reason: null };
  if (input.setting === 'DRAFT') return { status: 'DRAFT', reason: null };

  const uncoded = input.lines.filter((line) => !line.accountCode?.trim());
  if (uncoded.length === 0) return { status: 'AUTHORISED', reason: null };

  const shown = uncoded.slice(0, 3).map((line) => `“${shorten(line.description)}”`);
  const more =
    uncoded.length > shown.length ? ` and ${String(uncoded.length - shown.length)} more` : '';
  const total = input.lines.length;
  const count =
    total === 1
      ? 'This invoice’s only line has'
      : uncoded.length === total
        ? total === 2
          ? 'Both of this invoice’s lines have'
          : `All ${String(total)} of this invoice’s lines have`
        : uncoded.length === 1
          ? `1 of this invoice’s ${String(total)} lines has`
          : `${String(uncoded.length)} of this invoice’s ${String(total)} lines have`;

  // The cause, not a heading: the invoice page titles it "Sent as Draft, not Approved".
  return {
    status: 'DRAFT',
    reason:
      `${count} no Xero account code — ${shown.join(', ')}${more}. ` +
      'Add the account code to the freight item or charge in Settings, then send it to Xero again.',
  };
}

/** A line description, short enough for a sentence. */
function shorten(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 60 ? `${flat.slice(0, 57)}…` : flat;
}

export const xeroService = {
  /**
   * What the Xero page renders.
   *
   * Never throws for an unconfigured or disconnected deployment: both are
   * ordinary states this screen exists to display, and a 503 would leave the
   * page unable to say why.
   */
  async status(caller: Caller): Promise<XeroStatus> {
    assertXeroAdmin(caller);

    const setting = await xeroRepository.findSetting();
    const base = {
      configured: xeroClient.enabled,
      invoiceStatus: setting?.invoiceStatus ?? env.XERO_INVOICE_STATUS,
      invoiceStatusChangedBy: setting?.updatedByName ?? null,
      invoiceStatusChangedAt: setting ? setting.updatedAt.toISOString() : null,
    };

    if (!xeroClient.enabled) {
      return {
        ...base,
        connected: false,
        organisationName: null,
        connectedByName: null,
        connectedAt: null,
        lastRefreshAt: null,
        state: 'disconnected',
        message:
          'Xero is not configured on this environment. Set XERO_PROVIDER=xero and the client credentials.',
        refreshExpiresAt: null,
      };
    }

    const connection = await xeroRepository.findConnection();

    if (!connection) {
      return {
        ...base,
        connected: false,
        organisationName: null,
        connectedByName: null,
        connectedAt: null,
        lastRefreshAt: null,
        state: 'disconnected',
        message: null,
        refreshExpiresAt: null,
      };
    }

    const expiring =
      connection.status === 'connected' &&
      connection.refreshExpiresAt.getTime() - Date.now() < REFRESH_WARN_MS;

    return {
      ...base,
      connected: connection.status === 'connected',
      organisationName: connection.tenantName,
      connectedByName: connection.connectedByName,
      connectedAt: connection.connectedAt.toISOString(),
      lastRefreshAt: connection.lastRefreshAt?.toISOString() ?? null,
      state:
        connection.status === 'needs-reconnect'
          ? 'needs-reconnect'
          : expiring
            ? 'expiring'
            : 'connected',
      message:
        connection.statusMessage ??
        (expiring
          ? 'This connection lapses soon. Reconnect to Xero to keep invoices syncing.'
          : null),
      refreshExpiresAt: connection.refreshExpiresAt.toISOString(),
    };
  },

  /**
   * "Send invoices as: Draft / Approved" (25 Nov). Super Admin only.
   *
   * Applies to every invoice sent to Xero from now on, and to a re-send of one
   * still in Draft. An invoice already Approved in Xero stays Approved.
   * Answers with the page's new status, so the page shows who changed it.
   */
  async setInvoiceStatus(
    input: { invoiceStatus: XeroInvoiceStatus },
    caller: Caller,
  ): Promise<XeroStatus> {
    assertXeroAdmin(caller);

    await xeroRepository.saveInvoiceStatus({
      invoiceStatus: input.invoiceStatus,
      userId: caller.userId,
      name: caller.name,
    });
    log.info(
      { invoiceStatus: input.invoiceStatus, by: caller.name },
      'xero invoice status changed',
    );

    return xeroService.status(caller);
  },

  /**
   * Starts the handshake and returns where to send the browser.
   *
   * ── Why the server generates `state` and stores it ────────────────────
   * It is the only thing that proves the callback answers a request this
   * server started. Without it `GET /xero/callback` will accept any code any
   * caller presents — and an attacker who gets one signed-in admin to load a
   * crafted URL connects PlastaGo's invoicing to an organisation they control.
   * Every invoice the business raises then flows into a stranger's books.
   */
  async beginConnect(caller: Caller): Promise<{ authorizeUrl: string }> {
    assertXeroAdmin(caller);
    assertConfigured();

    // 256 bits. It only has to be unguessable for ten minutes, but there is no
    // reason to be clever about the size of a random string.
    const state = randomBytes(32).toString('base64url');

    await xeroRepository.createState({
      state,
      startedByUserId: caller.userId,
      startedByName: caller.name,
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    });

    log.info({ by: caller.name }, 'xero authorisation started');

    return { authorizeUrl: xeroClient.authorizeUrl(state) };
  },

  /**
   * Handles Xero's redirect back.
   *
   * ── Why this returns a message instead of throwing ────────────────────
   * The caller is a browser mid-navigation, not an API client. Throwing would
   * render the API's JSON error envelope in the address bar — a dead end with
   * no way back to PlastaGo. Every outcome here is instead turned into a
   * redirect to the Xero page carrying a result the page can explain.
   */
  async completeCallback(input: {
    code: string | null;
    state: string | null;
    error: string | null;
  }): Promise<{ ok: boolean; message: string }> {
    if (input.error) {
      // The commonest value by far is `access_denied` — somebody pressed
      // Cancel on the consent screen, which is not a failure worth alarming
      // them about.
      const message =
        input.error === 'access_denied'
          ? 'Connection cancelled — nothing was changed.'
          : `Xero refused the authorisation (${input.error}).`;
      return { ok: false, message };
    }

    if (!input.code || !input.state) {
      return { ok: false, message: 'Xero sent an incomplete response. Try connecting again.' };
    }

    /*
     * Consumed atomically, so a replayed or double-submitted callback finds
     * nothing. This is also the CSRF check: a `state` we never issued has no
     * row, and the request dies here.
     */
    const pending = await xeroRepository.consumeState(input.state);

    if (!pending) {
      return {
        ok: false,
        message: 'That connection attempt has expired or was already used. Try connecting again.',
      };
    }

    // Belt and braces over the TTL index: Mongo's expiry monitor runs about
    // once a minute, so a row can briefly outlive its own stamp.
    if (pending.expiresAt.getTime() <= Date.now()) {
      return { ok: false, message: 'That connection attempt expired. Try connecting again.' };
    }

    const tokens = await xeroClient.exchangeCode(input.code);

    if (!tokens.ok) {
      log.error({ status: tokens.status, detail: tokens.detail }, 'xero code exchange failed');
      return { ok: false, message: tokens.detail };
    }

    const tenants = await xeroClient.connections(tokens.value.accessToken);

    if (!tenants.ok) {
      log.error({ status: tenants.status }, 'could not read the Xero connections');
      return { ok: false, message: tenants.detail };
    }

    const chosen = tenants.value[0];

    if (!chosen) {
      /*
       * Xero authorised us against no organisation at all. The realistic cause
       * is an account that only holds a PRACTICE — an accountant's own
       * workspace, which has no ledger to invoice into and is filtered out by
       * the client.
       */
      return {
        ok: false,
        message:
          'No Xero organisation was shared with PlastaGo. Choose an organisation on the Xero screen and try again.',
      };
    }

    if (tenants.value.length > 1) {
      /*
       * More than one organisation was approved and PlastaGo invoices from
       * exactly one set of books. Taking the first is a guess with a bad
       * failure mode — invoices silently landing in the wrong company — so the
       * first is used but the fact is logged loudly and named on the page.
       */
      log.warn(
        { count: tenants.value.length, chosen: chosen.tenantName },
        'more than one Xero organisation was authorised — using the first',
      );
    }

    await xeroRepository.saveConnection({
      tenantId: chosen.tenantId,
      connectionId: chosen.connectionId,
      tenantName: chosen.tenantName,
      accessTokenSealed: seal(tokens.value.accessToken),
      refreshTokenSealed: seal(tokens.value.refreshToken),
      accessExpiresAt: tokens.value.expiresAt,
      refreshExpiresAt: new Date(Date.now() + REFRESH_TTL_MS),
      connectedByUserId: pending.userId,
      connectedByName: pending.name,
    });

    log.info({ organisation: chosen.tenantName, by: pending.name }, 'xero connected');

    return { ok: true, message: `Connected to ${chosen.tenantName}.` };
  },

  /**
   * Drops the connection, at Xero as well as here.
   *
   * The revoke is attempted but never allowed to block: a connection Xero has
   * already invalidated cannot be revoked again, and refusing to disconnect
   * locally because the remote call failed would trap the user in exactly the
   * broken state they are trying to clear.
   */
  async disconnect(caller: Caller): Promise<void> {
    assertXeroAdmin(caller);

    const connection = await xeroRepository.findConnection();

    if (!connection) {
      throw AppError.notFound('There is no Xero connection to disconnect');
    }

    try {
      const token = await withAccessToken(connection);
      const revoked = await xeroClient.disconnect(token, connection.connectionId);

      if (!revoked.ok) {
        log.warn(
          { status: revoked.status, detail: revoked.detail },
          'Xero would not revoke the connection — removing it locally anyway',
        );
      }
    } catch (error) {
      log.warn({ err: error }, 'could not reach Xero to revoke — removing it locally anyway');
    }

    await xeroRepository.deleteConnection();
    log.info({ by: caller.name }, 'xero disconnected');
  },

  /* ── Customer ↔ Xero contact (27 Nov) ──────────────────────────────── */

  /**
   * One customer's link, for the customer card and the invoice page.
   *
   * Reads only PlastaGo: it never calls Xero, so the card renders the same with
   * Xero off, disconnected or lapsed, and says which of those it is.
   */
  async contactLink(accountId: string, caller: Caller): Promise<XeroCustomerLink> {
    assertMayLink(caller);
    const account = await requireAccount(accountId);
    const [link, connection] = await Promise.all([
      xeroRepository.findContactLink(account.id),
      xeroRepository.findConnection(),
    ]);
    return customerLinkView(account, link, connection);
  },

  /**
   * The link picker: the connected organisation's active contacts, searched
   * and paged by Xero, each with the customers already linked to it — two
   * trading names may share one legal entity, and the office should see that.
   */
  async searchContacts(
    query: XeroContactSearchQuery,
    caller: Caller,
  ): Promise<XeroContactSearchResult> {
    assertMayLink(caller);
    const { connection, token } = await readyConnection();

    const found = await xeroClient.searchContacts(token, connection.tenantId, {
      search: query.search,
      page: query.page,
      pageSize: CONTACT_PAGE_SIZE,
    });
    if (!found.ok) throw await xeroCallError(found, 'search the Xero contacts');

    const linked = await xeroRepository.customersLinkedTo(
      connection.tenantId,
      found.value.contacts.map((contact) => contact.contactId),
    );

    return {
      organisationName: connection.tenantName,
      contacts: found.value.contacts.map((contact) => ({
        ...contact,
        linkedTo: linked.get(contact.contactId) ?? [],
      })),
      page: query.page,
      hasMore: found.value.hasMore,
    };
  },

  /**
   * Link or change — the office picked the contact.
   *
   * The contact is read back from Xero first, and Xero's name is stored rather
   * than anything the browser sent: an id from a stale list, or one typed by
   * hand, must not become the place a customer's invoices go. An archived or
   * erased contact is refused, because no invoice could go to it.
   */
  async linkContact(
    accountId: string,
    input: { contactId: string },
    caller: Caller,
  ): Promise<XeroCustomerLink> {
    assertMayLink(caller);
    const account = await requireAccount(accountId);
    const { connection, token } = await readyConnection();

    const contact = await xeroClient.getContact(token, connection.tenantId, input.contactId);
    if (!contact.ok) throw await xeroCallError(contact, 'check that contact in Xero');
    if (!contact.value) {
      throw AppError.validation(
        `That contact no longer exists in ${connection.tenantName}. Search again and pick another.`,
      );
    }
    const problem = contactProblem(contact.value.name, contact.value);
    if (problem) {
      throw AppError.conflict(`${problem} Invoices can’t go to it — pick an active contact.`);
    }

    const before = await xeroRepository.findContactLink(account.id);
    await xeroRepository.saveContactLink({
      accountId: account.id,
      contactId: contact.value.contactId,
      contactName: contact.value.name,
      tenantId: connection.tenantId,
      tenantName: connection.tenantName,
      userId: caller.userId,
      name: caller.name,
    });

    log.info(
      {
        account: account.code,
        contact: contact.value.name,
        previous: before?.contactName ?? null,
        by: caller.name,
      },
      before ? 'xero contact link changed' : 'customer linked to a xero contact',
    );

    return xeroService.contactLink(account.id, caller);
  },

  /**
   * Unlink. Local only, so it works with Xero off, disconnected or lapsed —
   * the one action that must never be blocked by the thing it is undoing.
   */
  async unlinkContact(accountId: string, caller: Caller): Promise<XeroCustomerLink> {
    assertMayLink(caller);
    const account = await requireAccount(accountId);

    const before = await xeroRepository.findContactLink(account.id);
    const removed = await xeroRepository.deleteContactLink(account.id);
    if (!removed) {
      throw AppError.conflict(
        `${account.name} isn’t linked to a Xero contact, so there’s nothing to unlink.`,
      );
    }

    log.info(
      { account: account.code, contact: before?.contactName ?? null, by: caller.name },
      'customer unlinked from its xero contact',
    );

    return xeroService.contactLink(account.id, caller);
  },

  /** The Customers page banner: active customers still to link before go-live. */
  async linkSummary(caller: Caller): Promise<XeroLinkSummary> {
    assertMayLink(caller);
    const [counts, connection] = await Promise.all([
      xeroRepository.linkSummary(),
      xeroRepository.findConnection(),
    ]);
    return {
      xero: connectionSummary(connection),
      activeCustomers: counts.active,
      notLinked: counts.notLinked,
      needsRelink: counts.needsRelink,
    };
  },

  /**
   * Pushes one invoice to Xero and records the outcome on it.
   *
   * ── Why this never throws ─────────────────────────────────────────────
   * Its callers are "send these forty invoices" and a background sweep.
   * Throwing would abandon the remaining thirty-nine because the fourth had a
   * bad account code. The outcome is written to the invoice instead, which is
   * where the office looks for it, and the badge on the row says what happened.
   */
  async pushInvoice(invoiceId: string): Promise<{ pushed: boolean; message: string | null }> {
    if (!xeroClient.enabled) return { pushed: false, message: null };

    const connection = await xeroRepository.findConnection();

    if (!connection || connection.status !== 'connected') {
      await invoiceRepository.recordXeroResult({
        id: invoiceId,
        state: 'failed',
        message: 'PlastaGo is not connected to Xero. Connect it on the Xero page.',
      });
      return { pushed: false, message: 'Not connected to Xero' };
    }

    const invoice = await xeroRepository.findPushable(invoiceId);

    if (!invoice) return { pushed: false, message: 'No such invoice' };

    /*
     * Only invoices that have actually been issued. A draft has no invoice
     * date, no due date and may still change — pushing it would put a document
     * in the accountant's ledger that PlastaGo still considers editable.
     */
    if (invoice.status === 'draft' || invoice.status === 'awaiting-po') {
      return { pushed: false, message: 'Not sent yet' };
    }

    let token: string;

    try {
      token = await withAccessToken(connection);
    } catch (error) {
      const message =
        error instanceof AppError ? error.message : 'Could not authenticate with Xero';
      await invoiceRepository.recordXeroResult({ id: invoiceId, state: 'failed', message });
      return { pushed: false, message };
    }

    const full = await invoiceRepository.findById(invoiceId, { accountId: null });

    if (!full) return { pushed: false, message: 'No such invoice' };

    /* ── The contact ──────────────────────────────────────────────────── */

    const contact = await resolveContact(token, connection, {
      accountId: invoice.accountId,
      accountName: full.accountName,
    });

    if (!contact.ok) {
      await recordFailure(invoiceId, contact, connection);
      return { pushed: false, message: contact.detail };
    }

    /* ── The invoice ──────────────────────────────────────────────────── */

    /*
     * Each line's Xero account and item code (Matt, 16 Nov), found through the
     * charge it came from — read NOW, not frozen on the line, so a code fixed
     * after a failed send is the one the retry carries. A line with no code
     * goes without one, as before.
     */
    const [codes, setting, serviceFeeSites, letterhead] = await Promise.all([
      invoiceRepository.xeroCodesForLines(invoiceId),
      xeroRepository.findSetting(),
      invoiceRepository.serviceFeeSitesForLines(invoiceId),
      invoice.brandId ? brandRepository.findLetterhead(invoice.brandId) : Promise.resolve(null),
    ]);
    const lines: XeroInvoiceLine[] = full.lines.map((line) => {
      const { accountCode, itemCode } = codes.get(line.id) ?? { accountCode: null, itemCode: null };
      return {
        /*
         * The service-fee line names the job's site in Xero (Matt's Sortd
         * ticket, Dec): "Service Charge - Sydney - Lot 111, 1 Dulwich Place,
         * Camberwell". Xero only — the stored line and the PDF keep
         * "Service fee — Sydney".
         */
        description: serviceFeeSites.has(line.id)
          ? serviceChargeDescription(line.description, serviceFeeSites.get(line.id) ?? null)
          : line.description,
        quantity: line.quantity,
        // Already a decimal STRING (§6A.10 #1). Never converted to a float —
        // that is how a cent goes missing on a hundred-line invoice.
        unitAmount: line.unitRate,
        ...(accountCode ? { accountCode } : {}),
        ...(itemCode ? { itemCode } : {}),
      };
    });

    if (lines.length === 0) {
      const message = 'This invoice has no lines, so there is nothing to send to Xero.';
      await invoiceRepository.recordXeroResult({ id: invoiceId, state: 'failed', message });
      return { pushed: false, message };
    }

    /*
     * Draft or Approved (25 Nov) — the setting, unless a line has no account
     * code, in which case Draft and the invoice records why.
     */
    const decision = chooseInvoiceStatus({
      setting: setting?.invoiceStatus ?? env.XERO_INVOICE_STATUS,
      previouslySentAs: invoice.xeroSentAs,
      // Named as the office sees the line in PlastaGo, not as Xero will show it.
      lines: lines.map((line, index) => ({
        description: full.lines[index]?.description ?? line.description,
        accountCode: line.accountCode ?? null,
      })),
    });

    const pushed = await xeroClient.upsertInvoice(token, connection.tenantId, {
      status: decision.status,
      ...(invoice.xeroInvoiceId ? { xeroInvoiceId: invoice.xeroInvoiceId } : {}),
      contactId: contact.value.contactId,
      /*
       * As the PDF prints it — "PGE-104123", or the bare number for a brand
       * with no prefix — so the accountant finds the number on the customer's
       * copy. A re-send updates by InvoiceID, so an invoice sent before this
       * takes the prefixed number too.
       */
      invoiceNumber: xeroInvoiceNumber(letterhead?.invoicePrefix, invoice.invoiceNumber),
      // Already `YYYY-MM-DD`. Falling back to today rather than sending null:
      // Xero requires a date, and the invoice was issued whether or not the
      // field was stamped.
      date: invoice.issuedOn ?? today(),
      dueDate: invoice.dueOn ?? invoice.issuedOn ?? today(),
      reference: invoice.poNumber,
      lines,
    });

    if (!pushed.ok) {
      await recordFailure(invoiceId, pushed, connection);
      return { pushed: false, message: pushed.detail };
    }

    /*
     * Recorded as what XERO says it now is, where that is one of the two — the
     * honest answer to "what was it sent as" if Xero ever kept something other
     * than what was asked. The reason only stands if it went as Draft.
     */
    const sentAs: XeroInvoiceStatus =
      pushed.value.status === 'DRAFT' || pushed.value.status === 'AUTHORISED'
        ? pushed.value.status
        : decision.status;

    await invoiceRepository.recordXeroResult({
      id: invoiceId,
      state: 'synced',
      message: null,
      xeroInvoiceId: pushed.value.invoiceId,
      sentAs: { status: sentAs, reason: sentAs === 'DRAFT' ? decision.reason : null },
    });

    log.info(
      {
        invoiceId,
        invoiceNumber: invoice.invoiceNumber,
        xeroInvoiceId: pushed.value.invoiceId,
        sentAs,
        downgraded: decision.reason !== null,
      },
      'invoice pushed to Xero',
    );

    return { pushed: true, message: null };
  },

  /**
   * Reads invoices back from Xero and marks the paid ones paid.
   *
   * ── Why polling and not a Xero webhook ────────────────────────────────
   * A webhook needs a publicly reachable HTTPS endpoint, an intent-to-receive
   * handshake and payload signature verification — and PlastaGo has no public
   * URL yet (the same thing blocking the PO extractor's callback). Polling
   * works today, costs one batched call per fifty invoices, and the switch to
   * webhooks later changes only what triggers this function.
   */
  async syncPayments(): Promise<{ checked: number; paid: number }> {
    if (!xeroClient.enabled) return { checked: 0, paid: 0 };

    const connection = await xeroRepository.findConnection();
    if (!connection || connection.status !== 'connected') return { checked: 0, paid: 0 };

    const candidates = await xeroRepository.findAwaitingPayment(SWEEP_BATCH);
    if (candidates.length === 0) return { checked: 0, paid: 0 };

    let token: string;

    try {
      token = await withAccessToken(connection);
    } catch (error) {
      log.warn({ err: error }, 'payment sweep could not authenticate with Xero');
      return { checked: 0, paid: 0 };
    }

    const byXeroId = new Map(
      candidates
        .filter((row): row is typeof row & { xeroInvoiceId: string } => row.xeroInvoiceId !== null)
        .map((row) => [row.xeroInvoiceId, row.id]),
    );

    const result = await xeroClient.getInvoices(token, connection.tenantId, [...byXeroId.keys()]);

    if (!result.ok) {
      if (meansConnectionDead(result)) await markDead(result.detail);
      log.warn({ detail: result.detail }, 'payment sweep could not read invoices');
      return { checked: 0, paid: 0 };
    }

    let paid = 0;

    for (const remote of result.value) {
      const localId = byXeroId.get(remote.invoiceId);
      if (!localId) continue;

      // `PAID` is Xero's own terminal state. `amountDue === 0` is checked too
      // because an invoice settled by a credit note reaches zero without ever
      // being stamped PAID, and the office would otherwise chase it forever.
      const settled =
        remote.status === 'PAID' || (remote.amountDue !== null && remote.amountDue <= 0);

      if (settled) {
        await xeroRepository.markPaid(
          localId,
          remote.fullyPaidOnDate ? new Date(remote.fullyPaidOnDate) : new Date(),
        );
        paid += 1;
      }
    }

    // Everything looked at gets its sweep stamp moved, paid or not — otherwise
    // the oldest-first sort never advances past the same fifty rows.
    await xeroRepository.touchSynced(candidates.map((row) => row.id));

    if (paid > 0) log.info({ checked: candidates.length, paid }, 'xero payment sweep');

    return { checked: candidates.length, paid };
  },
};

/* ── Tokens ──────────────────────────────────────────────────────────────── */

/**
 * In-flight refresh, shared by every caller that arrives during one.
 *
 * ── The race this closes ──────────────────────────────────────────────────
 * Sending forty invoices fires forty pushes at once. If the access token has
 * expired, all forty refresh — and because Xero invalidates the old refresh
 * token on first use, the first succeeds and the other thirty-nine present a
 * token that is already dead. The connection is then destroyed by the very act
 * of using it, and every one of those invoices reports "reconnect required".
 *
 * ⚠️ This guard is per PROCESS. Two API instances refreshing at the same
 * instant can still collide; the loser reports needs-reconnect and Matthew
 * reconnects once. Closing that properly needs a lock in Mongo or Redis, which
 * is worth doing when the API is actually scaled out — and is a much smaller
 * change than the one this comment would otherwise be hiding.
 */
let refreshInFlight: Promise<string> | null = null;

/**
 * A usable access token, refreshing first if the stored one has expired.
 *
 * Throws rather than returning a result: every caller treats "no token" as
 * fatal to its own work, and each already records that outcome its own way.
 */
async function withAccessToken(connection: XeroConnectionRow): Promise<string> {
  if (!isExpired(connection.accessExpiresAt)) return open(connection.accessTokenSealed);

  refreshInFlight ??= doRefresh(connection).finally(() => {
    refreshInFlight = null;
  });

  return refreshInFlight;
}

async function doRefresh(connection: XeroConnectionRow): Promise<string> {
  const refreshed = await xeroClient.refresh(open(connection.refreshTokenSealed));

  if (!refreshed.ok) {
    /*
     * A refusal here is terminal. The refresh token was spent or revoked, and
     * nothing this process can do will produce another one — only a human
     * re-authorising will. Marking it means the page stops offering a retry
     * that cannot work and offers Reconnect instead.
     */
    const message = refreshed.detail;
    await markDead(message);
    throw AppError.dependencyUnavailable(
      'The Xero connection has lapsed. Reconnect to Xero on the Xero page.',
    );
  }

  /*
   * ⚠️ Persisted BEFORE the token is returned to anyone.
   *
   * The refresh token in this response replaces one Xero has already killed.
   * If the caller used the access token first and the process died before this
   * write, the connection would be unrecoverable — we would hold a refresh
   * token Xero no longer honours and no copy of the one it issued.
   */
  await xeroRepository.updateTokens({
    accessTokenSealed: seal(refreshed.value.accessToken),
    refreshTokenSealed: seal(refreshed.value.refreshToken),
    accessExpiresAt: refreshed.value.expiresAt,
    refreshExpiresAt: new Date(Date.now() + REFRESH_TTL_MS),
  });

  log.info('xero access token refreshed');

  return refreshed.value.accessToken;
}

async function markDead(message: string): Promise<void> {
  await xeroRepository.markNeedsReconnect(message);
}

/* ── Contacts ────────────────────────────────────────────────────────────── */

/**
 * The Xero contact one invoice goes to (27 Nov).
 *
 * 1. **Linked** — the contact the office picked. Read from Xero by id every
 *    push, so an archived, merged or removed contact is caught here, recorded
 *    on the link for the customer card, and the invoice is held with a
 *    "relink" message. A link made in a different Xero organisation is held
 *    the same way: its ContactID means nothing in these books.
 * 2. **Not linked** — a Xero contact named EXACTLY as the customer is used and
 *    linked, so the card shows it and the office can change it. Xero contact
 *    names are unique, so an exact match is that one contact.
 * 3. **Neither** — held: "link this customer". PlastaGo never creates a Xero
 *    contact. A trading name ("Montana Homes") is not the legal name the
 *    contact carries in Xero ("Western Star Civil and Construction"), and the
 *    contact it used to create was a duplicate the accountant had to merge.
 *
 * Held means the invoice's Xero state says so, with the message; the customer
 * email is untouched, and "Retry Xero push" sends it once the link is fixed.
 */
async function resolveContact(
  token: string,
  connection: XeroConnectionRow,
  invoiceCustomer: { accountId: string; accountName: string },
): Promise<XeroResult<{ contactId: string }>> {
  /*
   * The customer's name NOW, not the one frozen on the invoice when it was
   * raised: the exact-name match and every message must agree with the
   * customer card, and a customer renamed to match Xero must match on the new
   * name. The invoice's copy is only the fallback for a customer since removed.
   */
  const current = await xeroRepository.findLinkableAccount(invoiceCustomer.accountId);
  const account = {
    accountId: invoiceCustomer.accountId,
    accountName: current?.name ?? invoiceCustomer.accountName,
  };

  const link = await xeroRepository.findContactLink(account.accountId);
  if (link) return useLinkedContact(token, connection, account, link);

  const found = await xeroClient.findContact(token, connection.tenantId, account.accountName);
  if (!found.ok) return found;

  if (!found.value || contactProblem(found.value.name, found.value) !== null) {
    return held(
      `${account.accountName} isn’t linked to a Xero contact, and ${connection.tenantName} has ` +
        `no active contact named exactly “${account.accountName}”. Link the customer to its ` +
        'Xero contact on the customer page, then send this invoice to Xero again.',
    );
  }

  await xeroRepository.autoLinkContact({
    accountId: account.accountId,
    contactId: found.value.contactId,
    contactName: found.value.name,
    tenantId: connection.tenantId,
    tenantName: connection.tenantName,
  });

  /*
   * Insert-only, so somebody may have picked a contact while this push was in
   * flight. Their choice is the one that stands, and this invoice follows it.
   */
  const stored = await xeroRepository.findContactLink(account.accountId);
  if (stored && stored.contactId !== found.value.contactId) {
    return useLinkedContact(token, connection, account, stored);
  }

  log.info(
    { account: account.accountName, contact: found.value.name },
    'linked a customer to the Xero contact with its exact name',
  );

  return { ok: true, value: { contactId: found.value.contactId } };
}

async function useLinkedContact(
  token: string,
  connection: XeroConnectionRow,
  account: { accountId: string; accountName: string },
  link: XeroContactLinkRow,
): Promise<XeroResult<{ contactId: string }>> {
  if (link.tenantId !== connection.tenantId) {
    return held(
      `${account.accountName} is linked to a contact in a different Xero organisation ` +
        `(${link.tenantName}), not ${connection.tenantName}. Relink the customer on the ` +
        'customer page, then send this invoice to Xero again.',
    );
  }

  const read = await xeroClient.getContact(token, connection.tenantId, link.contactId);
  if (!read.ok) return read;

  const problem = contactProblem(link.contactName, read.value);

  if (problem) {
    await xeroRepository.markLinkProblem(account.accountId, link.contactId, problem);
    log.warn(
      { account: account.accountName, contact: link.contactName, problem },
      'the linked Xero contact cannot take invoices',
    );
    return held(
      `${problem} Relink ${account.accountName} to its Xero contact on the customer page, ` +
        'then send this invoice to Xero again.',
    );
  }

  // Renamed in Xero, or back from archived: keep the card truthful.
  if (read.value && (read.value.name !== link.contactName || link.problem !== null)) {
    await xeroRepository.confirmContactLink(account.accountId, link.contactId, read.value.name);
  }

  return { ok: true, value: { contactId: link.contactId } };
}

/**
 * Why a contact cannot take an invoice, as a sentence naming it — or null when
 * it can. `name` is what PlastaGo calls it; a contact Xero no longer has has no
 * name of its own to report.
 */
function contactProblem(name: string, contact: XeroContactRef | null): string | null {
  if (!contact) return `“${name}” no longer exists in Xero.`;
  if (contact.status === 'ACTIVE') return null;
  if (contact.mergedToContactId) return `“${name}” was merged into another contact in Xero.`;
  if (contact.status === 'ARCHIVED') return `“${name}” is archived in Xero.`;
  if (contact.status === 'GDPRREQUEST') return `“${name}” was erased in Xero.`;
  return `“${name}” can’t take invoices in Xero (${contact.status}).`;
}

/** An invoice held back from Xero for a reason the office fixes in PlastaGo. */
function held(detail: string): { ok: false; status: number; detail: string } {
  return { ok: false, status: 409, detail };
}

/* ── Linking helpers ─────────────────────────────────────────────────────── */

function assertMayLink(caller: Caller): void {
  if (!caller.roles.some((role) => LINK_ROLES.has(role))) {
    throw AppError.forbidden(
      'Only Super Admin, Operations and Office Staff can link customers to Xero contacts',
    );
  }
}

async function requireAccount(accountId: string): Promise<LinkableAccount> {
  const account = await xeroRepository.findLinkableAccount(accountId);
  if (!account) throw AppError.notFound('That customer could not be found');
  return account;
}

/** Where the Xero connection stands, in words the link screens show as they are. */
function connectionSummary(connection: XeroConnectionRow | null): XeroConnectionSummary {
  if (!xeroClient.enabled) {
    return {
      state: 'not-configured',
      organisationName: null,
      message:
        'Xero isn’t set up on this environment, so customers can’t be linked to Xero contacts here.',
    };
  }
  if (!connection) {
    return {
      state: 'not-connected',
      organisationName: null,
      message:
        'PlastaGo isn’t connected to Xero. A Super Admin can connect it on the Xero page, then customers can be linked.',
    };
  }
  if (connection.status === 'needs-reconnect') {
    return {
      state: 'needs-reconnect',
      organisationName: connection.tenantName,
      message: `The connection to ${connection.tenantName} has lapsed. A Super Admin needs to reconnect Xero on the Xero page.`,
    };
  }
  return { state: 'connected', organisationName: connection.tenantName, message: null };
}

function customerLinkView(
  account: LinkableAccount,
  link: XeroContactLinkRow | null,
  connection: XeroConnectionRow | null,
): XeroCustomerLink {
  const tenantId = connection?.tenantId ?? null;
  return {
    accountId: account.id,
    accountName: account.name,
    state: linkStateOf(link, tenantId),
    link: link
      ? {
          contactId: link.contactId,
          contactName: link.contactName,
          linkedByName: link.linkedByName,
          linkedAt: link.linkedAt.toISOString(),
          source: link.source,
          problem: link.problem,
          otherOrganisationName:
            tenantId !== null && link.tenantId !== tenantId ? link.tenantName : null,
        }
      : null,
    xero: connectionSummary(connection),
  };
}

/** A connection that can be used right now, with a token — or the reason it cannot. */
async function readyConnection(): Promise<{ connection: XeroConnectionRow; token: string }> {
  const connection = await xeroRepository.findConnection();
  const summary = connectionSummary(connection);

  if (summary.state === 'not-configured') {
    throw AppError.dependencyUnavailable(summary.message ?? 'Xero isn’t set up');
  }
  if (summary.state !== 'connected' || !connection) {
    throw AppError.conflict(summary.message ?? 'PlastaGo isn’t connected to Xero');
  }

  // Throws "the connection has lapsed — reconnect" itself when a refresh is refused.
  const token = await withAccessToken(connection);
  return { connection, token };
}

/** A failed Xero call on a screen somebody is waiting on, as an error they can act on. */
async function xeroCallError(
  result: { ok: false; status: number; detail: string },
  doing: string,
): Promise<AppError> {
  if (meansConnectionDead(result)) {
    await markDead(result.detail);
    return AppError.conflict(
      `Xero rejected the connection, so PlastaGo couldn’t ${doing}. A Super Admin needs to reconnect Xero on the Xero page.`,
    );
  }
  if (result.status === 429) {
    return new AppError(
      429,
      'RATE_LIMITED',
      'Xero is busy right now. Wait a minute and try again.',
    );
  }
  return AppError.dependencyUnavailable(`PlastaGo couldn’t ${doing}: ${result.detail}`);
}

/* ── Shared helpers ──────────────────────────────────────────────────────── */

async function recordFailure(
  invoiceId: string,
  result: { ok: false; status: number; detail: string },
  connection: XeroConnectionRow,
): Promise<void> {
  if (meansConnectionDead(result)) await markDead(result.detail);

  await invoiceRepository.recordXeroResult({
    id: invoiceId,
    state: 'failed',
    message: result.detail,
  });

  log.warn(
    { invoiceId, status: result.status, organisation: connection.tenantName },
    'xero push failed',
  );
}

/**
 * Today as `YYYY-MM-DD`.
 *
 * ⚠️ Sydney, not UTC. Between midnight and 10am AEST the UTC date is still
 * yesterday, so `toISOString().slice(0, 10)` would date a morning invoice to
 * the previous day — and in Xero that can land it in a closed period.
 */
function today(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Sydney',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function assertXeroAdmin(caller: Caller): void {
  if (!caller.roles.some((role) => XERO_ADMIN_ROLES.has(role))) {
    throw AppError.forbidden('Only a super administrator can manage the Xero connection');
  }
}

function assertConfigured(): void {
  if (!xeroClient.enabled) {
    throw AppError.dependencyUnavailable(
      'Xero is not configured on this environment. Set XERO_PROVIDER=xero and the client credentials.',
    );
  }
}
