import type {
  Account,
  AccountListItem,
  AccountType,
  CertificateType,
  PageMeta,
} from '@plastago/shared';
import { BRAND } from './fake-brands.js';
import { ZONE } from './fake-settings.js';
import type {
  AccountScope,
  CreateAccountInput,
  ListAccountsQuery,
  UpdateAccountInput,
} from '../../src/domains/accounts/account.repository.js';

/**
 * An in-memory stand-in for the account repository.
 *
 * ── Why a fake and not a mocked Mongo ─────────────────────────────────────
 * The service's job is rules — who may see what, what the office is told when a
 * create fails. None of that needs a database, and a test that spins one up
 * measures Mongo's availability rather than the rule under test.
 *
 * It records what it was ASKED as well as what it returned, because the scoping
 * assertions are about the query the service builds, not the rows that come
 * back. A repository that ignored its scope would still return plausible data.
 */

interface SeedOptions {
  code: string;
  /** Force a specific id, so a test can make the caller own this account. */
  id?: string | null;
  /** Which journey the account starts on. Defaults to `contractor`. */
  accountType?: AccountType;
  /** What their certificates show (16 Nov). Defaults to m² and kg. */
  certificateType?: CertificateType;
  /** Whether their sites need a driver induction (7 Dec). Defaults to off. */
  inductionRequired?: boolean;
}

/** What the fake stores per account. */
interface StoredAccount {
  code: string;
  riskAssessmentRequired: boolean;
  inductionRequired: boolean;
  accountType: AccountType;
  certificateType: CertificateType;
}

let counter = 0;

function nextId(): string {
  counter += 1;
  return counter.toString(16).padStart(24, '0');
}

function listItemOf(id: string, code: string, accountType: AccountType): AccountListItem {
  return {
    id,
    code,
    name: `${code} Pty Ltd`,
    brandId: BRAND.plastago,
    rateCardId: '6a0000000000000000000a01',
    accountType,
    poPolicy: 'not-required',
    captureMode: 'area-only',
    status: 'active',
    openJobCount: 0,
    lastJobAt: null,
    xeroLink: 'not-linked',
  };
}

function accountOf(id: string, row: StoredAccount): Account {
  return {
    ...listItemOf(id, row.code, row.accountType),
    // Null means "follow the brand" — the common case, and the one the
    // render path resolves rather than reads.
    invoiceTemplateId: null,
    riskAssessmentRequired: row.riskAssessmentRequired,
    inductionRequired: row.inductionRequired,
    certificateEmails: [],
    receivesCertificates: false,
    certificateDelivery: 'email',
    certificateType: row.certificateType,
    termsRequired: false,
    termsSignature: null,
    termsPending: false,
    abn: '12345678901',
    /*
     * The customer's own registered details. Null across the board because the
     * fake never runs the portal form — the rules under test are the office's.
     */
    tradingName: null,
    addressLine: null,
    suburb: null,
    postcode: null,
    detailsCompletedAt: null,
    paymentTermsDays: 7,
    primaryZoneId: ZONE.sydney,
    primaryZoneLabel: 'Sydney',
    contacts: [],
    preferredPickupWindow: null,
    notes: '',
    createdAt: '2026-02-01T00:00:00.000Z',
  };
}

export function createFakeAccountRepository() {
  const accounts = new Map<string, StoredAccount>();
  const takenCodes = new Set<string>();

  const state = {
    lastScope: null as AccountScope | null,
    lastCreate: null as CreateAccountInput | null,
    lastUpdate: null as UpdateAccountInput | null,
    /** Recorded so a facet cannot be silently dropped on its way down. */
    lastQuery: null as ListAccountsQuery | null,

    /** Put an account in the store and return its id. */
    seedAccount(options: SeedOptions): string {
      const id = options.id ?? nextId();
      accounts.set(id, {
        code: options.code,
        riskAssessmentRequired: false,
        inductionRequired: options.inductionRequired ?? false,
        accountType: options.accountType ?? 'contractor',
        certificateType: options.certificateType ?? 'm2-and-kg',
      });
      takenCodes.add(options.code);
      return id;
    },

    /** Mark a code as taken without creating a readable account. */
    seedCode(code: string): void {
      takenCodes.add(code);
    },

    repository: {
      async list(
        query: ListAccountsQuery,
        scope: AccountScope,
      ): Promise<{ data: AccountListItem[]; meta: PageMeta }> {
        state.lastScope = scope;
        state.lastQuery = query;

        // Mirrors the real scoping so a list test sees the same narrowing the
        // repository would apply, without a database to apply it.
        const rows = [...accounts.entries()]
          .filter(([id]) => scope.accountId === null || scope.accountId === id)
          .map(([id, row]) => listItemOf(id, row.code, row.accountType));

        return {
          data: rows,
          meta: {
            page: query.page,
            pageSize: query.pageSize,
            total: rows.length,
            totalPages: 1,
          },
        };
      },

      async findById(id: string, scope: AccountScope): Promise<Account | null> {
        state.lastScope = scope;
        if (scope.accountId !== null && scope.accountId !== id) return null;
        const row = accounts.get(id);
        return row ? accountOf(id, row) : null;
      },

      async codeExists(code: string): Promise<boolean> {
        return takenCodes.has(code.trim().toUpperCase());
      },

      /*
       * The suggestion a rejected code comes back with.
       *
       * Same walk as the real one — prefix + 001 upwards until something is
       * free — because the point of the test is the MESSAGE the office reads,
       * and a stub returning a fixed string would prove only that a string
       * arrives.
       */
      async nextFreeCode(code: string): Promise<string | null> {
        const prefix = code.trim().toUpperCase().slice(0, 3);
        if (!/^[A-Z]{3}$/.test(prefix)) return null;

        for (let n = 1; n <= 999; n += 1) {
          const candidate = `${prefix}${String(n).padStart(3, '0')}`;
          if (!takenCodes.has(candidate)) return candidate;
        }

        return null;
      },

      async create(input: CreateAccountInput): Promise<AccountListItem> {
        state.lastCreate = input;
        const id = nextId();
        accounts.set(id, {
          code: input.code,
          riskAssessmentRequired: false,
          inductionRequired: false,
          accountType: input.accountType,
          certificateType: input.certificateType,
        });
        takenCodes.add(input.code);
        return listItemOf(id, input.code, input.accountType);
      },

      /** Keeps only what the fake can show back; records the whole request. */
      async update(id: string, input: UpdateAccountInput): Promise<boolean> {
        state.lastUpdate = input;
        const row = accounts.get(id);
        if (!row) return false;
        // Left out keeps what is stored — the real repository's rule.
        if (input.certificateType !== undefined) row.certificateType = input.certificateType;
        return true;
      },

      async setRiskAssessmentRequired(id: string, required: boolean): Promise<boolean> {
        const row = accounts.get(id);
        if (!row) return false;
        row.riskAssessmentRequired = required;
        return true;
      },

      async setInductionRequired(id: string, required: boolean): Promise<boolean> {
        const row = accounts.get(id);
        if (!row) return false;
        row.inductionRequired = required;
        return true;
      },

      async setAccountType(id: string, accountType: AccountType): Promise<boolean> {
        const row = accounts.get(id);
        if (!row) return false;
        row.accountType = accountType;
        return true;
      },
    },
  };

  return state;
}
