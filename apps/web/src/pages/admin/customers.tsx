import {
  CAPTURE_MODE_LABELS,
  CAPTURE_MODES,
  PO_POLICIES,
  ACCOUNT_TYPE_LABELS,
  ACCOUNT_TYPES,
  PO_POLICY_LABELS,
  XERO_LINK_STATE_LABELS,
  XERO_LINK_STATES,
  type AccountListItem,
} from '@plastago/shared';
import { Alert, Badge, Card, Pagination, buttonVariants } from '@plastago/ui';
import { Building2Icon, PlusIcon } from 'lucide-react';
import { Link } from 'react-router';
import { DataTable } from '@/components/data-table/data-table';
import { AccountTypeBadge } from '@/components/domain-badges';
import { DataTableToolbar } from '@/components/data-table/data-table-toolbar';
import type { DataTableColumn, FilterDefinition } from '@/components/data-table/types';
import { useListQuery } from '@/components/data-table/use-list-query';
import { PageHeader } from '@/components/page-header';
import { useCustomerList } from '@/features/customers/queries';
import { useRateCardOptions } from '@/features/lookups/queries';
import { XeroLinkBadge } from '@/features/xero/components/xero-contact-card';
import { useXeroLinkSummary } from '@/features/xero/queries';
import { formatRelative } from '@/lib/format';

/**
 * Accounts (M2.8 · W8).
 *
 * ── "Customers" in the nav, `Account` in the code ──────────────────────────
 * The office says customer; the domain says account, because the account is the
 * party that gets **invoiced** and it is not the builder whose site is being
 * serviced (M1.2). iPlasta is the account; GJ Gardner is the builder. Keeping
 * the label familiar and the type precise is the compromise — the columns say
 * which is which, and the detail page separates them properly.
 *
 * The filters are the ones that change how a job is priced or billed — rate
 * card, PO policy, capture mode — because those are the questions the office
 * actually asks of this list.
 */
const FILTER_KEYS = [
  'status',
  'accountType',
  'rateCardId',
  'poPolicy',
  'captureMode',
  'xeroLink',
] as const;

const FILTERS: readonly FilterDefinition[] = [
  {
    key: 'status',
    label: 'Status',
    allLabel: 'All statuses',
    options: [
      { value: 'active', label: 'Active' },
      { value: 'inactive', label: 'Inactive' },
    ],
  },
  {
    // The first thing the office wants to slice by: the two types barely share a
    // workflow, so "show me the contractors" is a real question (Matt, 21:55).
    key: 'accountType',
    label: 'Type',
    allLabel: 'Builders and contractors',
    options: ACCOUNT_TYPES.map((type) => ({ value: type, label: ACCOUNT_TYPE_LABELS[type] })),
  },
  /*
   * ⚠️ Rate card is NOT here.
   *
   * Every other facet on this bar is a closed set fixed in the build — two
   * account types, four PO policies. Rate cards are records an administrator
   * creates, so their options have to be loaded, and a module-level constant
   * cannot hold something that arrives over the network. It is appended in the
   * component instead; see `filtersWith` below.
   */
  {
    key: 'poPolicy',
    label: 'PO policy',
    allLabel: 'Any PO policy',
    options: PO_POLICIES.map((policy) => ({ value: policy, label: PO_POLICY_LABELS[policy] })),
  },
  {
    key: 'captureMode',
    label: 'Customer sees',
    allLabel: 'Any m² / kg view',
    options: CAPTURE_MODES.map((mode) => ({ value: mode, label: CAPTURE_MODE_LABELS[mode] })),
  },
  {
    // 27 Nov — who still needs linking to a Xero contact before go-live.
    key: 'xeroLink',
    label: 'Xero contact',
    allLabel: 'Any Xero link',
    options: XERO_LINK_STATES.map((state) => ({
      value: state,
      label: XERO_LINK_STATE_LABELS[state],
    })),
  },
];

/**
 * The filter bar, with the loaded rate cards spliced into position.
 *
 * Inserted where the constant used to declare it — after Terms, before PO
 * policy — rather than appended to the end. The order of a filter bar is a
 * design decision, and letting it depend on which lists happen to be loaded
 * would move controls around under somebody's cursor.
 */
function filtersWith(rateCards: readonly { value: string; label: string }[]): FilterDefinition[] {
  const rateCardFilter: FilterDefinition = {
    key: 'rateCardId',
    label: 'Rate card',
    allLabel: 'All rate cards',
    options: rateCards,
  };

  const index = FILTERS.findIndex((filter) => filter.key === 'poPolicy');
  return [...FILTERS.slice(0, index), rateCardFilter, ...FILTERS.slice(index)];
}

/**
 * The grid's columns, given the rate-card and brand names.
 *
 * ── Why this is a function and not a constant ─────────────────────────────
 * It was a constant until rate cards stopped being a compile-time enum. The
 * "Rate card" cell has to turn `tier-2` into "Tier 2", and that mapping now
 * arrives over the network — so the columns depend on loaded data and cannot
 * be frozen at module scope.
 *
 * Everything else about them is still static, which is why the map is the only
 * parameter: the alternative, threading a hook through every cell, would make
 * twelve columns re-render on a lookup none of them read.
 */
function columnsWith(
  rateCardLabels: ReadonlyMap<string, string>,
): readonly DataTableColumn<AccountListItem>[] {
  return [
    {
      id: 'name',
      header: 'Account',
      sortKey: 'name',
      priority: 'primary',
      cell: (row) => (
        <span className="block">
          <span className="font-medium">{row.name}</span>
          <span className="block font-mono text-xs text-muted-foreground">{row.code}</span>
        </span>
      ),
    },
    // No Brand column (6 Nov): the freight item decides the brand, not the customer.
    {
      id: 'status',
      header: 'Status',
      priority: 'secondary',
      cell: (row) => (
        <Badge variant={row.status === 'active' ? 'success' : 'outline'}>
          {row.status === 'active' ? 'Active' : 'Inactive'}
        </Badge>
      ),
    },
    {
      id: 'accountType',
      header: 'Type',
      priority: 'primary',
      // The "Terms unsigned" badge stood here until the terms feature was
      // removed — see the note in `packages/shared/src/schemas/party.ts`.
      cell: (row) => <AccountTypeBadge type={row.accountType} />,
    },
    {
      id: 'rateCard',
      header: 'Rate card',
      priority: 'detail',
      /*
       * Rendered through the loaded lookup, falling back to the id.
       *
       * The fallback is deliberate rather than a blank: a card that has since
       * been retired still priced these jobs, and showing `tier-2` is a fact
       * somebody can act on where an empty cell just looks broken.
       */
      cell: (row) => (
        <span className="text-muted-foreground">
          {rateCardLabels.get(row.rateCardId) ?? row.rateCardId}
        </span>
      ),
    },
    {
      id: 'poPolicy',
      header: 'PO',
      priority: 'detail',
      cell: (row) =>
        row.poPolicy === 'required-before-invoice' ? (
          <Badge variant="warning">Required</Badge>
        ) : (
          <span className="text-muted-foreground">Not required</span>
        ),
    },
    {
      id: 'captureMode',
      header: 'Customer sees',
      priority: 'detail',
      cell: (row) => (
        <span className="text-muted-foreground">{CAPTURE_MODE_LABELS[row.captureMode]}</span>
      ),
    },
    {
      // 27 Nov — whether this customer's invoices know which Xero contact they go to.
      id: 'xeroLink',
      header: 'Xero',
      priority: 'secondary',
      cell: (row) =>
        row.xeroLink ? (
          <XeroLinkBadge state={row.xeroLink} />
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    {
      id: 'openJobCount',
      header: 'Open jobs',
      sortKey: 'openJobCount',
      numeric: true,
      priority: 'detail',
      className: 'w-24',
      cell: (row) =>
        row.openJobCount > 0 ? (
          <span className="font-medium">{row.openJobCount}</span>
        ) : (
          <span className="text-muted-foreground">0</span>
        ),
    },
    {
      id: 'lastJobAt',
      header: 'Last job',
      sortKey: 'lastJobAt',
      priority: 'detail',
      cell: (row) => <span className="text-muted-foreground">{formatRelative(row.lastJobAt)}</span>,
    },
  ];
}

export function AdminCustomersPage() {
  const controller = useListQuery({ filterKeys: FILTER_KEYS, defaultSort: 'name' });
  const { data, error, isPending, isFetching, refetch } = useCustomerList(controller.query);

  /*
   * M6.1 — the rate cards, for the filter's options and the column's labels.
   *
   * Cached for an hour by `useRateCardOptions`, so this costs one request per
   * session rather than one per visit to the grid.
   */
  const rateCards = useRateCardOptions().data ?? [];
  const rateCardLabels = new Map(rateCards.map((card) => [card.value, card.label]));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Customers"
        description="The party being invoiced — distinct from the builder whose site is serviced."
        actions={
          // Matt, 6:10 — an account can be opened without a lead behind it.
          <Link to="/admin/customers/new" className={buttonVariants()}>
            <PlusIcon aria-hidden />
            New customer
          </Link>
        }
      />

      <XeroLinkBanner isFilteredTo={controller.query.filters?.xeroLink} />

      <Card className="overflow-hidden p-0">
        <DataTableToolbar
          controller={controller}
          searchPlaceholder="Search account name or code…"
          filters={filtersWith(rateCards)}
        />

        <DataTable
          caption="Customer accounts"
          columns={columnsWith(rateCardLabels)}
          rows={data?.data ?? []}
          getRowId={(row) => row.id}
          isPending={isPending}
          isFetching={isFetching && !isPending}
          error={error}
          onRetry={() => void refetch()}
          sort={controller.sort}
          onToggleSort={controller.toggleSort}
          isFiltered={controller.isFiltered}
          onClearFilters={controller.clearFilters}
          rowHref={(row) => `/admin/customers/${row.id}`}
          empty={{
            icon: Building2Icon,
            title: 'No accounts yet',
            description: 'Accounts are created when a lead is converted.',
          }}
        />

        {data && (
          <Pagination
            page={data.meta.page}
            pageSize={data.meta.pageSize}
            total={data.meta.total}
            onPageChange={controller.setPage}
            onPageSizeChange={controller.setPageSize}
            disabled={isFetching}
          />
        )}
      </Card>
    </div>
  );
}

/**
 * "N active customers aren't linked to Xero" (27 Nov) — so the office can link
 * everyone before go-live, and see at once when a contact archived in Xero has
 * left a customer needing a relink. Each count's button sets the grid's own
 * Xero filter (active customers only), so the list below IS the to-do list.
 *
 * A link to the filtered address rather than two `setFilter` calls: two
 * search-param updates in one click do not compose, and the second would drop
 * the first.
 *
 * Hidden where Xero is not set up, and once there is nothing left to do.
 */
function XeroLinkBanner({ isFilteredTo }: { isFilteredTo: string | undefined }) {
  const summary = useXeroLinkSummary().data;
  if (!summary || summary.xero.state === 'not-configured') return null;
  if (summary.notLinked === 0 && summary.needsRelink === 0) return null;

  const show = (state: 'not-linked' | 'needs-relink') =>
    isFilteredTo === state ? null : (
      <Link
        to={`?status=active&xeroLink=${state}`}
        className={buttonVariants({ size: 'sm', variant: 'outline' })}
      >
        Show them
      </Link>
    );
  const plural = (count: number, one: string, many: string) =>
    `${String(count)} active ${count === 1 ? one : many}`;

  return (
    <Alert
      variant={summary.needsRelink > 0 ? 'destructive' : 'warning'}
      title="Link every customer to its Xero contact"
    >
      <ul className="mt-1 space-y-1.5">
        {summary.needsRelink > 0 && (
          <li className="flex flex-wrap items-center gap-2">
            <span>
              {plural(summary.needsRelink, 'customer needs', 'customers need')} relinking — the
              contact is archived, merged or gone in Xero, or in another Xero organisation.
            </span>
            {show('needs-relink')}
          </li>
        )}
        {summary.notLinked > 0 && (
          <li className="flex flex-wrap items-center gap-2">
            <span>
              {plural(summary.notLinked, 'customer isn’t', 'customers aren’t')} linked to a Xero
              contact yet.
            </span>
            {show('not-linked')}
          </li>
        )}
      </ul>
      {summary.xero.state !== 'connected' && summary.xero.message && (
        <p className="mt-2 text-xs text-muted-foreground">{summary.xero.message}</p>
      )}
    </Alert>
  );
}
