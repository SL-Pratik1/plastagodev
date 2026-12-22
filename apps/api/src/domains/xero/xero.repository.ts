import mongoose from 'mongoose';
import { AccountModel } from '../accounts/account.model.js';
import { InvoiceModel } from '../invoices/invoice.model.js';
import type { XeroInvoiceStatus, XeroLinkSource, XeroLinkState } from '@plastago/shared';
import {
  XeroConnectionModel,
  XeroContactLinkModel,
  XeroOAuthStateModel,
  XeroSettingModel,
} from './xero.model.js';

/**
 * Repository layer — the ONLY file in this domain that touches Mongoose
 * (§6A.3 #5).
 *
 * ⚠️ Nothing here decrypts. The sealed token strings pass through untouched
 * and `xero.service.ts` opens them, so the set of places a plaintext refresh
 * token can exist stays as small as it can be — and so a `.lean()` row logged
 * during debugging cannot contain one.
 */

/** The singleton's fixed key. Mirrors `settings`. */
const SINGLETON = 'singleton';

export interface XeroConnectionRow {
  tenantId: string;
  connectionId: string;
  tenantName: string;
  accessTokenSealed: string;
  refreshTokenSealed: string;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
  status: 'connected' | 'needs-reconnect';
  statusMessage: string | null;
  connectedByName: string;
  connectedAt: Date;
  lastRefreshAt: Date | null;
}

export interface SaveConnectionInput {
  tenantId: string;
  connectionId: string;
  tenantName: string;
  accessTokenSealed: string;
  refreshTokenSealed: string;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
  connectedByUserId: string;
  connectedByName: string;
}

/** One invoice, flattened to exactly what a Xero push needs. */
export interface PushableInvoice {
  id: string;
  invoiceNumber: number;
  /**
   * Whose prefix goes in front of the number in Xero, as on the PDF. Null only
   * on a row written without one (the schema requires it) — the bare number.
   */
  brandId: string | null;
  accountId: string;
  status: string;
  poNumber: string | null;
  /**
   * Plain `YYYY-MM-DD`, carried through as a string on purpose.
   *
   * An invoice date is a calendar day, and Xero wants exactly this format.
   * Parsing it into a `Date` here and formatting it back would round-trip a
   * Sydney calendar day through UTC — which lands an invoice raised after 10am
   * AEST on the previous day in Xero. See `lib/business-day.ts`.
   */
  issuedOn: string | null;
  dueOn: string | null;
  xeroInvoiceId: string | null;
  /** What it went into Xero as last time, or null. Xero will not take Approved back to Draft. */
  xeroSentAs: XeroInvoiceStatus | null;
}

/** The Super Admin's "Send invoices as" choice (25 Nov), once somebody has saved one. */
export interface XeroSettingRow {
  invoiceStatus: XeroInvoiceStatus;
  updatedByName: string | null;
  updatedAt: Date;
}

/** One customer's Xero contact link (27 Nov). */
export interface XeroContactLinkRow {
  accountId: string;
  contactId: string;
  contactName: string;
  tenantId: string;
  tenantName: string;
  source: XeroLinkSource;
  linkedByName: string | null;
  linkedAt: Date;
  problem: string | null;
}

/** A customer as the link screens name it. */
export interface LinkableAccount {
  id: string;
  code: string;
  name: string;
  status: string;
}

/**
 * The ONE rule for where a customer stands with Xero (27 Nov).
 *
 * Shared by the customer card, the Customers grid, its filter and the banner,
 * so none of them can disagree. `connectedTenantId` is the organisation
 * connected now, or null with nothing connected — in which case a link cannot
 * be judged against one and counts as linked.
 */
export function linkStateOf(
  link: { tenantId: string; problem: string | null } | null,
  connectedTenantId: string | null,
): XeroLinkState {
  if (!link) return 'not-linked';
  if (link.problem) return 'needs-relink';
  if (connectedTenantId !== null && link.tenantId !== connectedTenantId) return 'needs-relink';
  return 'linked';
}

export const xeroRepository = {
  /* ── Customer ↔ Xero contact links (27 Nov) ────────────────────────── */

  async findContactLink(accountId: string): Promise<XeroContactLinkRow | null> {
    if (!mongoose.isValidObjectId(accountId)) return null;
    const row = await XeroContactLinkModel.findOne({
      accountId: new mongoose.Types.ObjectId(accountId),
    }).lean<RawContactLink>();
    return row ? toContactLink(row) : null;
  },

  /**
   * Link or change — somebody picked the contact. Replaces whatever was there
   * and clears any problem: a fresh pick is the repair for every one of them.
   */
  async saveContactLink(input: {
    accountId: string;
    contactId: string;
    contactName: string;
    tenantId: string;
    tenantName: string;
    userId: string;
    name: string;
  }): Promise<void> {
    await XeroContactLinkModel.updateOne(
      { accountId: new mongoose.Types.ObjectId(input.accountId) },
      {
        $set: {
          contactId: input.contactId,
          contactName: input.contactName,
          tenantId: input.tenantId,
          tenantName: input.tenantName,
          source: 'manual',
          linkedByUserId: mongoose.isValidObjectId(input.userId)
            ? new mongoose.Types.ObjectId(input.userId)
            : null,
          linkedByName: input.name,
          linkedAt: new Date(),
          problem: null,
          problemAt: null,
        },
      },
      { upsert: true },
    );
  },

  /**
   * The exact-name match a push found for a customer nobody had linked.
   *
   * Insert-only: a link somebody picked while the push was in flight wins and
   * is never overwritten by a guess. Two pushes for the same customer racing
   * here both try to insert; the unique index lets one through, and the
   * loser's duplicate-key error is the expected outcome, not a failure.
   */
  async autoLinkContact(input: {
    accountId: string;
    contactId: string;
    contactName: string;
    tenantId: string;
    tenantName: string;
  }): Promise<void> {
    try {
      await XeroContactLinkModel.updateOne(
        { accountId: new mongoose.Types.ObjectId(input.accountId) },
        {
          $setOnInsert: {
            contactId: input.contactId,
            contactName: input.contactName,
            tenantId: input.tenantId,
            tenantName: input.tenantName,
            source: 'auto-name',
            linkedByUserId: null,
            linkedByName: null,
            linkedAt: new Date(),
            problem: null,
            problemAt: null,
          },
        },
        { upsert: true },
      );
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
  },

  /** True when there was a link to remove. */
  async deleteContactLink(accountId: string): Promise<boolean> {
    if (!mongoose.isValidObjectId(accountId)) return false;
    const result = await XeroContactLinkModel.deleteOne({
      accountId: new mongoose.Types.ObjectId(accountId),
    });
    return result.deletedCount === 1;
  },

  /**
   * A push found the linked contact unusable. Stamped only onto the contact it
   * read — a relink that landed meanwhile is a different contact and stays clean.
   */
  async markLinkProblem(accountId: string, contactId: string, problem: string): Promise<void> {
    await XeroContactLinkModel.updateOne(
      { accountId: new mongoose.Types.ObjectId(accountId), contactId },
      { $set: { problem, problemAt: new Date() } },
    );
  },

  /** A push found the linked contact active: keep Xero's current name, clear any problem. */
  async confirmContactLink(
    accountId: string,
    contactId: string,
    contactName: string,
  ): Promise<void> {
    await XeroContactLinkModel.updateOne(
      { accountId: new mongoose.Types.ObjectId(accountId), contactId },
      { $set: { contactName, problem: null, problemAt: null } },
    );
  },

  /** The customer a link screen is about. Null when there is no such customer. */
  async findLinkableAccount(accountId: string): Promise<LinkableAccount | null> {
    if (!mongoose.isValidObjectId(accountId)) return null;
    const row = await AccountModel.findById(new mongoose.Types.ObjectId(accountId), {
      code: 1,
      name: 1,
      status: 1,
    }).lean<{ _id: mongoose.Types.ObjectId; code: string; name: string; status: string }>();
    return row
      ? { id: row._id.toHexString(), code: row.code, name: row.name, status: row.status }
      : null;
  },

  /** The organisation connected now (whatever its health), or null. */
  async connectedTenantId(): Promise<string | null> {
    const row = await XeroConnectionModel.findById(SINGLETON, { tenantId: 1 }).lean<{
      tenantId: string;
    }>();
    return row?.tenantId ?? null;
  },

  /** Each customer's link state, for the Customers grid. */
  async linkStatesFor(accountIds: readonly string[]): Promise<Map<string, XeroLinkState>> {
    const ids = accountIds.filter((id) => mongoose.isValidObjectId(id));
    if (ids.length === 0) return new Map();

    const [links, tenantId] = await Promise.all([
      XeroContactLinkModel.find(
        { accountId: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) } },
        { accountId: 1, tenantId: 1, problem: 1 },
      ).lean<RawContactLink[]>(),
      xeroRepository.connectedTenantId(),
    ]);

    const byAccount = new Map(links.map((link) => [link.accountId.toHexString(), link]));
    return new Map(ids.map((id) => [id, stateOfRow(byAccount.get(id) ?? null, tenantId)]));
  },

  /**
   * The Customers grid's "Xero" filter, as an id constraint on accounts.
   *
   * `not-linked` is "no link row" — `$nin` every linked customer. The other two
   * are the linked customers in that state — `$in`. One link per customer, so
   * this reads at most one small row per customer.
   */
  async accountIdsInLinkState(
    state: XeroLinkState,
  ): Promise<{ op: '$in' | '$nin'; ids: mongoose.Types.ObjectId[] }> {
    const [links, tenantId] = await Promise.all([
      XeroContactLinkModel.find({}, { accountId: 1, tenantId: 1, problem: 1 }).lean<
        RawContactLink[]
      >(),
      xeroRepository.connectedTenantId(),
    ]);

    if (state === 'not-linked') return { op: '$nin', ids: links.map((link) => link.accountId) };

    return {
      op: '$in',
      ids: links
        .filter((link) => stateOfRow(link, tenantId) === state)
        .map((link) => link.accountId),
    };
  },

  /** The customers already linked to each of these contacts, for "Also linked to". */
  async customersLinkedTo(
    tenantId: string,
    contactIds: readonly string[],
  ): Promise<Map<string, { accountId: string; code: string; name: string }[]>> {
    const result = new Map<string, { accountId: string; code: string; name: string }[]>();
    if (contactIds.length === 0) return result;

    const links = await XeroContactLinkModel.find(
      { tenantId, contactId: { $in: contactIds.map((id) => id.toLowerCase()) } },
      { accountId: 1, contactId: 1 },
    ).lean<RawContactLink[]>();
    if (links.length === 0) return result;

    const accounts = await AccountModel.find(
      { _id: { $in: links.map((link) => link.accountId) } },
      { code: 1, name: 1 },
    )
      .sort({ name: 1 })
      .lean<{ _id: mongoose.Types.ObjectId; code: string; name: string }[]>();
    const contactOf = new Map(links.map((link) => [link.accountId.toHexString(), link.contactId]));

    for (const account of accounts) {
      const contactId = contactOf.get(account._id.toHexString());
      if (!contactId) continue;
      const list = result.get(contactId) ?? [];
      list.push({ accountId: account._id.toHexString(), code: account.code, name: account.name });
      result.set(contactId, list);
    }
    return result;
  },

  /** The Customers banner: active customers not linked, and needing relinking. */
  async linkSummary(): Promise<{ active: number; notLinked: number; needsRelink: number }> {
    const [active, links, tenantId] = await Promise.all([
      AccountModel.find({ status: 'active' }, { _id: 1 }).lean<
        { _id: mongoose.Types.ObjectId }[]
      >(),
      XeroContactLinkModel.find({}, { accountId: 1, tenantId: 1, problem: 1 }).lean<
        RawContactLink[]
      >(),
      xeroRepository.connectedTenantId(),
    ]);

    const byAccount = new Map(links.map((link) => [link.accountId.toHexString(), link]));
    let notLinked = 0;
    let needsRelink = 0;
    for (const account of active) {
      const state = stateOfRow(byAccount.get(account._id.toHexString()) ?? null, tenantId);
      if (state === 'not-linked') notLinked += 1;
      if (state === 'needs-relink') needsRelink += 1;
    }
    return { active: active.length, notLinked, needsRelink };
  },

  /* ── The setting (25 Nov) ────────────────────────────────────────────── */

  /** Null until somebody has saved a choice. */
  async findSetting(): Promise<XeroSettingRow | null> {
    const row = await XeroSettingModel.findById(SINGLETON).lean<{
      invoiceStatus: XeroInvoiceStatus;
      updatedByName?: string | null;
      updatedAt: Date;
    }>();
    if (!row) return null;
    return {
      invoiceStatus: row.invoiceStatus,
      updatedByName: row.updatedByName ?? null,
      updatedAt: row.updatedAt,
    };
  },

  async saveInvoiceStatus(input: {
    invoiceStatus: XeroInvoiceStatus;
    userId: string;
    name: string;
  }): Promise<void> {
    await XeroSettingModel.updateOne(
      { _id: SINGLETON },
      {
        $set: {
          invoiceStatus: input.invoiceStatus,
          updatedByUserId: mongoose.isValidObjectId(input.userId)
            ? new mongoose.Types.ObjectId(input.userId)
            : null,
          updatedByName: input.name,
        },
      },
      { upsert: true },
    );
  },

  /* ── The connection ──────────────────────────────────────────────────── */

  async findConnection(): Promise<XeroConnectionRow | null> {
    const row = await XeroConnectionModel.findById(SINGLETON).lean();
    if (!row) return null;

    return {
      tenantId: row.tenantId,
      connectionId: row.connectionId,
      tenantName: row.tenantName,
      accessTokenSealed: row.accessTokenSealed,
      refreshTokenSealed: row.refreshTokenSealed,
      accessExpiresAt: row.accessExpiresAt,
      refreshExpiresAt: row.refreshExpiresAt,
      status: row.status,
      statusMessage: row.statusMessage ?? null,
      connectedByName: row.connectedByName,
      connectedAt: row.connectedAt,
      lastRefreshAt: row.lastRefreshAt ?? null,
    };
  },

  /**
   * Writes the connection, replacing whatever was there.
   *
   * An upsert rather than a create: reconnecting is the normal repair for
   * every failure mode in this integration, and a reconnect that failed
   * because a stale row already existed would make the one recovery path the
   * page offers the one thing that does not work.
   */
  async saveConnection(input: SaveConnectionInput): Promise<void> {
    await XeroConnectionModel.updateOne(
      { _id: SINGLETON },
      {
        $set: {
          tenantId: input.tenantId,
          connectionId: input.connectionId,
          tenantName: input.tenantName,
          accessTokenSealed: input.accessTokenSealed,
          refreshTokenSealed: input.refreshTokenSealed,
          accessExpiresAt: input.accessExpiresAt,
          refreshExpiresAt: input.refreshExpiresAt,
          connectedByUserId: new mongoose.Types.ObjectId(input.connectedByUserId),
          connectedByName: input.connectedByName,
          connectedAt: new Date(),
          status: 'connected',
          statusMessage: null,
          lastRefreshAt: null,
        },
      },
      { upsert: true },
    );
  },

  /**
   * Stores a rotated token pair.
   *
   * ⚠️ Separate from `saveConnection` on purpose. A refresh must NOT touch
   * `connectedBy` or `connectedAt` — those record who authorised the
   * connection, and a background refresh overwriting them would credit the
   * grant to whichever request happened to trigger the renewal, or to nobody.
   */
  async updateTokens(input: {
    accessTokenSealed: string;
    refreshTokenSealed: string;
    accessExpiresAt: Date;
    refreshExpiresAt: Date;
  }): Promise<void> {
    await XeroConnectionModel.updateOne(
      { _id: SINGLETON },
      {
        $set: {
          accessTokenSealed: input.accessTokenSealed,
          refreshTokenSealed: input.refreshTokenSealed,
          accessExpiresAt: input.accessExpiresAt,
          refreshExpiresAt: input.refreshExpiresAt,
          lastRefreshAt: new Date(),
          status: 'connected',
          statusMessage: null,
        },
      },
    );
  },

  /**
   * Flags the connection as unusable without deleting it.
   *
   * The row is kept so the page can still name the organisation and say when
   * it was connected. Deleting it would replace a specific, actionable message
   * — "Xero revoked this on the 3rd, reconnect" — with a bare Connect button
   * that looks like it was never set up.
   */
  async markNeedsReconnect(message: string): Promise<void> {
    await XeroConnectionModel.updateOne(
      { _id: SINGLETON },
      { $set: { status: 'needs-reconnect', statusMessage: message } },
    );
  },

  async deleteConnection(): Promise<void> {
    await XeroConnectionModel.deleteOne({ _id: SINGLETON });
  },

  /* ── The OAuth handshake ─────────────────────────────────────────────── */

  async createState(input: {
    state: string;
    startedByUserId: string;
    startedByName: string;
    expiresAt: Date;
  }): Promise<void> {
    await XeroOAuthStateModel.create({
      state: input.state,
      startedByUserId: new mongoose.Types.ObjectId(input.startedByUserId),
      startedByName: input.startedByName,
      expiresAt: input.expiresAt,
    });
  },

  /**
   * Reads and destroys one state in a single operation.
   *
   * ⚠️ `findOneAndDelete`, not find-then-delete. It makes the state
   * single-use atomically, so two callbacks arriving with the same value —
   * a double-clicked Allow button, or a replayed URL — cannot both succeed.
   * Find-then-delete has a window between the two calls where they can.
   */
  async consumeState(
    state: string,
  ): Promise<{ userId: string; name: string; expiresAt: Date } | null> {
    const row = await XeroOAuthStateModel.findOneAndDelete({ state }).lean();
    if (!row) return null;

    return {
      userId: row.startedByUserId.toHexString(),
      name: row.startedByName,
      expiresAt: row.expiresAt,
    };
  },

  /* ── Invoices, for the push and the payment sweep ────────────────────── */

  /**
   * One invoice's push-relevant fields.
   *
   * Deliberately NOT `invoiceRepository.findById`: that one applies a caller's
   * scope, and the sweep runs with no caller at all. Passing a synthetic
   * "system" scope into a scoped read is how row-level security quietly stops
   * meaning anything, so this reads the narrow projection it actually needs.
   */
  async findPushable(id: string): Promise<PushableInvoice | null> {
    if (!mongoose.isValidObjectId(id)) return null;

    const row = await InvoiceModel.findById(new mongoose.Types.ObjectId(id)).lean();
    if (!row) return null;

    return toPushable(row);
  },

  /**
   * Invoices that are in Xero and might have been paid since we last looked.
   *
   * Bounded by `limit` because this feeds a batched read against a rate-limited
   * API — an unbounded sweep on a busy month would exhaust the daily allowance
   * in one pass and take the invoice push down with it.
   */
  async findAwaitingPayment(limit: number): Promise<PushableInvoice[]> {
    const rows = await InvoiceModel.find({
      xeroState: 'synced',
      xeroInvoiceId: { $ne: null },
      // `paid` is terminal and `draft`/`awaiting-po` were never pushed.
      status: { $in: ['sent', 'overdue'] },
    })
      .sort({ xeroLastSyncAt: 1 })
      .limit(limit)
      .lean();

    return rows.map(toPushable);
  },

  /** Marks an invoice paid once Xero says it is. */
  async markPaid(id: string, paidAt: Date): Promise<boolean> {
    if (!mongoose.isValidObjectId(id)) return false;

    const result = await InvoiceModel.updateOne(
      { _id: new mongoose.Types.ObjectId(id) },
      { $set: { status: 'paid', paidAt, xeroLastSyncAt: new Date() } },
    );

    return result.matchedCount === 1;
  },

  /**
   * Stamps the sweep's own timestamp on an invoice Xero says is still unpaid.
   *
   * Without this the sort in `findAwaitingPayment` never advances and the same
   * few invoices are re-read every sweep while the rest are never reached.
   */
  async touchSynced(ids: readonly string[]): Promise<void> {
    const objectIds = ids
      .filter((id) => mongoose.isValidObjectId(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    if (objectIds.length === 0) return;

    await InvoiceModel.updateMany(
      { _id: { $in: objectIds } },
      { $set: { xeroLastSyncAt: new Date() } },
    );
  },
};

interface RawPushable {
  _id: mongoose.Types.ObjectId;
  invoiceNumber: number;
  brandId?: mongoose.Types.ObjectId | null;
  accountId: mongoose.Types.ObjectId;
  status: string;
  poNumber?: string | null;
  issuedOn?: string | null;
  dueOn?: string | null;
  xeroInvoiceId?: string | null;
  xeroSentAs?: XeroInvoiceStatus | null;
}

function toPushable(row: RawPushable): PushableInvoice {
  return {
    id: row._id.toHexString(),
    invoiceNumber: row.invoiceNumber,
    brandId: row.brandId ? row.brandId.toHexString() : null,
    accountId: row.accountId.toHexString(),
    status: row.status,
    poNumber: row.poNumber ?? null,
    issuedOn: row.issuedOn ?? null,
    dueOn: row.dueOn ?? null,
    xeroInvoiceId: row.xeroInvoiceId ?? null,
    xeroSentAs: row.xeroSentAs ?? null,
  };
}

interface RawContactLink {
  accountId: mongoose.Types.ObjectId;
  contactId: string;
  contactName: string;
  tenantId: string;
  tenantName: string;
  source: XeroLinkSource;
  linkedByName?: string | null;
  linkedAt: Date;
  problem?: string | null;
}

function stateOfRow(link: RawContactLink | null, connectedTenantId: string | null): XeroLinkState {
  return linkStateOf(
    link ? { tenantId: link.tenantId, problem: link.problem ?? null } : null,
    connectedTenantId,
  );
}

function toContactLink(row: RawContactLink): XeroContactLinkRow {
  return {
    accountId: row.accountId.toHexString(),
    contactId: row.contactId,
    contactName: row.contactName,
    tenantId: row.tenantId,
    tenantName: row.tenantName,
    source: row.source,
    linkedByName: row.linkedByName ?? null,
    linkedAt: row.linkedAt,
    problem: row.problem ?? null,
  };
}
