import { PENDING_READINESS_STATUSES, type PortalJobListItem } from '@plastago/shared';
import { Badge, Card, Pagination, buttonVariants } from '@plastago/ui';
import { ClipboardListIcon, ImageIcon, PlusCircleIcon, ZapIcon } from 'lucide-react';
import { Link } from 'react-router';
import { DataTable } from '@/components/data-table/data-table';
import { DataTableToolbar } from '@/components/data-table/data-table-toolbar';
import type { DataTableColumn, FilterDefinition } from '@/components/data-table/types';
import { useListQuery } from '@/components/data-table/use-list-query';
import { PickupStatusBadge, ReadinessBadge } from '@/components/portal/pickup-status';
import { usePortalJobs, usePortalScope } from '@/features/portal/queries';
import { formatDate, formatLoad, formatMoney, formatWeight } from '@/lib/format';

/**
 * Pickups — live status and full history (M5.7 · F26, M5.8 · F18).
 *
 * ── One list, not two ─────────────────────────────────────────────────────
 * M5.7 (live status) and M5.8 (history) are the same list read at two moments,
 * and splitting them into separate screens would mean a supervisor has to know
 * which tab a pickup has moved to before they can find it. The default sort does
 * the work instead: open pickups first by soonest ready date, then history
 * newest-first — the order someone actually reads.
 *
 * ── The grid becomes cards below `md`, and that is the primary case ────────
 * Reusing `DataTable` gives the Customer Administrator a real table at a desk
 * and the site supervisor cards on a phone, from one column definition. Nothing
 * is dropped on the small layout; only its position changes.
 */
const FILTER_KEYS = ['state', 'suburb', 'urgent', 'readiness'] as const;

const STATIC_FILTERS: readonly FilterDefinition[] = [
  {
    key: 'state',
    label: 'Status',
    allLabel: 'All pickups',
    // Four plain answers rather than nine internal statuses — the customer asks
    // "is it coming, did it happen, did it fail".
    options: [
      { value: 'open', label: 'Coming up' },
      { value: 'completed', label: 'Completed' },
      { value: 'futile', label: 'Could not collect' },
      { value: 'cancelled', label: 'Cancelled' },
    ],
  },
  {
    key: 'readiness',
    label: 'Ready confirmed',
    allLabel: 'Confirmed and not',
    /*
     * ⚠️ The VALUES here are the API's words, not the screen's.
     *
     * They reach `PortalJobsQuerySchema.readiness` verbatim — `listParams`
     * passes every filter through untranslated — and that enum is
     * `pending | certified`. 'unconfirmed' and 'confirmed' read better but were
     * refused, so choosing either option replaced the whole list with "Check
     * the highlighted fields": a validation error about a form, on a screen
     * that has no form on it.
     *
     * The LABELS are still the customer's words. Only the wire values changed.
     */
    options: [
      { value: 'pending', label: 'Not yet confirmed' },
      { value: 'certified', label: 'Confirmed ready' },
    ],
  },
  {
    key: 'urgent',
    label: 'Urgency',
    allLabel: 'Any urgency',
    options: [
      { value: 'urgent', label: 'Urgent only' },
      { value: 'standard', label: 'Standard only' },
    ],
  },
];

export function PortalJobsPage() {
  const scope = usePortalScope();
  const controller = useListQuery({ filterKeys: FILTER_KEYS, defaultPageSize: 20 });
  const { data, error, isPending, isFetching, refetch } = usePortalJobs(controller.query);

  const canSeePricing = scope.data?.canSeePricing ?? false;
  const capturesWeight = scope.data?.capturesWeight ?? false;

  /*
   * Filtered by suburb, not by site.
   *
   * There is no saved site list to build a dropdown from any more (Matt, 0:29),
   * so the options come from the jobs on screen — which is also more honest: it
   * only ever offers a suburb the customer actually has work in.
   */
  /*
   * ⚠️ The chosen suburb is always kept (1 Dec live QA). Once the list is
   * filtered to one suburb, the rows on screen offer only that one — so the
   * filter vanished the moment it worked, leaving no way to change it.
   */
  const chosenSuburb = controller.filters.suburb;
  const suburbs = [
    ...new Set([
      ...(data?.data ?? []).map((job) => job.suburb),
      ...(chosenSuburb ? [chosenSuburb] : []),
    ]),
  ].sort();

  const filters: readonly FilterDefinition[] = [
    ...STATIC_FILTERS,
    // One option is not a choice; the filter only earns its place past that —
    // unless one is chosen already, which must stay changeable.
    ...(suburbs.length > 1 || chosenSuburb
      ? [
          {
            key: 'suburb',
            label: 'Suburb',
            allLabel: 'All suburbs',
            options: suburbs.map((suburb) => ({ value: suburb, label: suburb })),
          },
        ]
      : []),
  ];

  const columns: readonly DataTableColumn<PortalJobListItem>[] = [
    {
      id: 'readyDate',
      header: 'Ready date',
      sortKey: 'readyDate',
      priority: 'primary',
      cell: (row) => (
        <span className="block">
          <span className="block font-medium">{formatDate(row.readyDate)}</span>
          {/* The run's planned date, once the pickup is on one (21 Oct). */}
          {row.plannedDate !== null && (
            <span className="block text-xs text-primary">
              Planned pickup {formatDate(row.plannedDate)}
            </span>
          )}
          <span className="block text-xs text-muted-foreground">
            <span className="font-mono">#{row.jobNumber}</span>
            {row.poNumber !== null && ` · ${row.poNumber}`}
          </span>
        </span>
      ),
    },
    {
      id: 'siteName',
      header: 'Site',
      sortKey: 'siteName',
      priority: 'detail',
      cell: (row) => (
        <span className="block">
          <span className="block">{row.siteName}</span>
          <span className="block text-xs text-muted-foreground">{row.suburb}</span>
        </span>
      ),
    },
    {
      id: 'status',
      header: 'Status',
      priority: 'secondary',
      cell: (row) => (
        <span className="flex flex-wrap items-center gap-1.5">
          <PickupStatusBadge status={row.status} />
          {row.serviceLevel === 'urgent' && (
            <Badge variant="warning">
              <ZapIcon aria-hidden className="size-3" />
              Urgent
            </Badge>
          )}
        </span>
      ),
    },
    {
      id: 'readiness',
      header: 'Ready',
      priority: 'secondary',
      // Only meaningful while the pickup is still ahead of us. On a completed
      // job it is history nobody needs, and it would crowd the row.
      cell: (row) =>
        PENDING_READINESS_STATUSES.includes(row.status) ? (
          <ReadinessBadge job={row} />
        ) : (
          <span className="text-xs text-muted-foreground">—</span>
        ),
    },
    {
      /*
       * Who raised it.
       *
       * Matt, 18:15: *"I just want to make sure site supervisors can submit
       * their jobs and be able to see the jobs they've submitted."* On an
       * account with several supervisors this is how an administrator tells
       * whose booking is whose without opening every job.
       */
      id: 'bookedBy',
      header: 'Booked by',
      sortKey: 'bookedByName',
      priority: 'detail',
      cell: (row) =>
        row.bookedByName === null ? (
          <span className="text-xs text-muted-foreground">—</span>
        ) : (
          <span className="block truncate text-sm">{row.bookedByName}</span>
        ),
    },
    {
      id: 'quantity',
      header: capturesWeight ? 'Size / recovered' : 'Size',
      sortKey: 'expectedAreaM2',
      numeric: true,
      priority: 'detail',
      cell: (row) => (
        <span className="block">
          {/* A hook bin is counted, not measured (6 Nov). */}
          <span className="block">{formatLoad(row)}</span>
          {/* The server sends kg only where this customer is shown it (7 Dec) — a per-kg job always. */}
          {row.recoveredWeightKg !== null && (
            <span className="block text-xs text-muted-foreground">
              {formatWeight(row.recoveredWeightKg)} recovered
            </span>
          )}
        </span>
      ),
    },
    {
      id: 'photos',
      header: 'Photos',
      priority: 'detail',
      cell: (row) =>
        row.photoCount > 0 ? (
          <span className="flex items-center gap-1 text-sm">
            <ImageIcon aria-hidden className="size-3.5 text-muted-foreground" />
            {row.photoCount}
          </span>
        ) : (
          <span className="text-xs text-muted-foreground">—</span>
        ),
    },
    // The money column exists only for a role whose payload contains money.
    ...(canSeePricing
      ? [
          {
            id: 'totalIncGst',
            header: 'Cost inc GST',
            numeric: true,
            priority: 'detail' as const,
            cell: (row: PortalJobListItem) => formatMoney(row.totalIncGst),
          },
        ]
      : []),
  ];

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-display text-xl font-semibold tracking-tight">Pickups</h1>
          <p className="text-sm text-muted-foreground">
            What is coming up, and everything we have collected for you.
          </p>
        </div>
        <Link to="/portal/book" className={buttonVariants({ variant: 'outline' })}>
          <PlusCircleIcon aria-hidden />
          Book a pickup
        </Link>
      </header>

      <Card className="overflow-hidden p-0">
        <DataTableToolbar
          controller={controller}
          searchPlaceholder="Search by number, site, suburb or your reference…"
          filters={filters}
        />

        <DataTable
          caption="Your pickups"
          columns={columns}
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
          rowHref={(row) => `/portal/jobs/${row.id}`}
          empty={{
            icon: ClipboardListIcon,
            title: 'No pickups yet',
            description: 'Book your first pickup and it will appear here with live status.',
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
