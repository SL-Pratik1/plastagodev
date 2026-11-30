import {
  INVOICE_KIND_LABELS,
  INVOICE_STATUS_LABELS,
  INVOICE_STATUSES,
  type InvoiceListItem,
  type InvoiceStatus,
} from '@plastago/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Pagination,
  Spinner,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTrigger,
  useToast,
} from '@plastago/ui';
import { ClipboardCheckIcon, FileTextIcon, ReceiptIcon, SendIcon } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { DataTable } from '@/components/data-table/data-table';
import { DataTableToolbar } from '@/components/data-table/data-table-toolbar';
import type { DataTableColumn, FilterDefinition } from '@/components/data-table/types';
import { useListQuery } from '@/components/data-table/use-list-query';
import { InvoiceStatusBadge } from '@/components/domain-badges';
import { PageHeader } from '@/components/page-header';
import {
  useApproveInvoices,
  useInvoiceCounts,
  useInvoiceList,
  useRequestInvoicePdf,
  useSendInvoices,
} from '@/features/invoices/queries';
import { useInvoiceDownloads } from '@/features/invoices/use-invoice-downloads';
import { useAccountOptions } from '@/features/lookups/queries';
import { useBrandLookup } from '@/features/brands/queries';
import { describeError } from '@/lib/error-message';
import { formatDate, formatInvoiceNumber, formatMoney } from '@/lib/format';

/**
 * Invoice list (M7.7).
 *
 * ── The bulk actions are exactly the documented ones ───────────────────────
 * M7.7 says "bulk approve, bulk send"; M7.6 says "PDF individually and in bulk".
 * That is the whole set. There is no Stripe or card capture — I4 was dropped by
 * the client because payment is 7-day EFT against a PO — and no credit notes or
 * part-payments, which are v1.1.
 *
 * ── Two filters that look like one ────────────────────────────────────────
 * **Invoice state** is where it sits in the workflow (draft, awaiting PO, sent).
 * **Payment status** is whether the money arrived. They are different questions
 * asked by different people, so they are separate controls — and "Unknown" is a
 * real payment status, because their current list genuinely shows it where the
 * Xero sync is only partly working.
 */
const FILTER_KEYS = ['account', 'status', 'payment', 'kind', 'issuedWindow'] as const;

const STATIC_FILTERS: readonly FilterDefinition[] = [
  {
    key: 'status',
    label: 'Invoice state',
    allLabel: 'Any state',
    options: INVOICE_STATUSES.map((status) => ({
      value: status,
      label: INVOICE_STATUS_LABELS[status],
    })),
  },
  {
    key: 'payment',
    label: 'Payment',
    allLabel: 'Any payment status',
    options: [
      { value: 'outstanding', label: 'Outstanding' },
      { value: 'overdue', label: 'Overdue' },
      { value: 'paid', label: 'Paid' },
      { value: 'unknown', label: 'Unknown' },
    ],
  },
  {
    key: 'kind',
    label: 'Kind',
    allLabel: 'Base and additional',
    options: [
      { value: 'base', label: 'Base invoice' },
      { value: 'additional-charges', label: 'Additional charges' },
    ],
  },
  {
    key: 'issuedWindow',
    label: 'Issued',
    allLabel: 'Any date',
    options: [
      { value: 'this-month', label: 'This month' },
      { value: 'last-7', label: 'Last 7 days' },
      { value: 'last-30', label: 'Last 30 days' },
      { value: 'last-90', label: 'Last 90 days' },
      { value: 'unissued', label: 'Not yet issued' },
    ],
  },
];

/** Each row prints its OWN brand's prefix (2 Nov) — one list can span brands. */
function columns(
  prefixOf: (brandId: string) => string,
): readonly DataTableColumn<InvoiceListItem>[] {
  return [
  {
    id: 'invoiceNumber',
    header: 'Invoice',
    sortKey: 'invoiceNumber',
    priority: 'primary',
    cell: (row) => (
      <span className="block">
        <span className="font-mono font-medium">
          {formatInvoiceNumber(row.invoiceNumber, prefixOf(row.brandId))}
        </span>
        <span className="block text-xs text-muted-foreground">{INVOICE_KIND_LABELS[row.kind]}</span>
      </span>
    ),
  },
  {
    id: 'accountName',
    header: 'Customer',
    sortKey: 'accountName',
    priority: 'detail',
    cell: (row) => row.accountName,
  },
  {
    id: 'status',
    header: 'State',
    sortKey: 'status',
    priority: 'secondary',
    cell: (row) => <InvoiceStatusBadge status={row.status} />,
  },
  {
    id: 'jobNumber',
    header: 'Job',
    priority: 'detail',
    cell: (row) =>
      row.jobId ? (
        <Link
          to={`/admin/jobs/${row.jobId}`}
          className="focus-ring rounded font-mono text-primary underline-offset-4 hover:underline"
        >
          #{row.jobNumber}
        </Link>
      ) : (
        <span className="text-muted-foreground">—</span>
      ),
  },
  {
    id: 'poNumber',
    header: 'PO',
    priority: 'detail',
    cell: (row) =>
      row.poNumber ? (
        <span className="font-mono text-xs">{row.poNumber}</span>
      ) : (
        <Badge variant="outline">None</Badge>
      ),
  },
  {
    id: 'issuedOn',
    header: 'Issued / due',
    sortKey: 'issuedOn',
    priority: 'detail',
    cell: (row) => (
      <span className="block">
        <span className="tabular-nums">{formatDate(row.issuedOn)}</span>
        <span className="block text-xs text-muted-foreground tabular-nums">
          due {formatDate(row.dueOn)}
        </span>
      </span>
    ),
  },
  {
    id: 'totalIncGst',
    header: 'Total inc GST',
    sortKey: 'totalIncGst',
    numeric: true,
    priority: 'secondary',
    cell: (row) => formatMoney(row.totalIncGst),
    },
  ];
}

/**
 * The three ways into the list (27 Nov).
 *
 * "Waiting for approval" opens first: under the Super Admin's "Hold invoices
 * for approval" every completed job's invoice lands there and goes to nobody
 * — not the customer, not Xero — until somebody presses Approve & send.
 * "Awaiting PO" is the other worklist; "All invoices" is the list as it was.
 */
const VIEWS = ['approval', 'awaiting-po', 'all'] as const;
type InvoiceView = (typeof VIEWS)[number];

/** The state each worklist is, by definition. */
const VIEW_STATUS: Record<InvoiceView, InvoiceStatus | undefined> = {
  approval: 'draft',
  'awaiting-po': 'awaiting-po',
  all: undefined,
};

const VIEW_EMPTY: Record<InvoiceView, { title: string; description: string }> = {
  approval: {
    title: 'Nothing waiting for approval',
    description:
      'Invoices raised when a job is completed wait here until someone checks them and presses Approve & send.',
  },
  'awaiting-po': {
    title: 'Nothing waiting for a purchase order',
    description: 'Invoices for customers who need a PO wait here until it is recorded.',
  },
  all: {
    title: 'No invoices yet',
    description: 'Invoices are raised when a job is completed.',
  },
};

type BulkAction = 'send' | 'release';

export function AdminInvoicesPage() {
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const rawView = params.get('view') ?? '';
  const view: InvoiceView = (VIEWS as readonly string[]).includes(rawView)
    ? (rawView as InvoiceView)
    : 'approval';

  const controller = useListQuery({ filterKeys: FILTER_KEYS, defaultSort: '-invoiceNumber' });
  // A worklist IS a state, so its own state filter is not offered over the top of it.
  const viewStatus = VIEW_STATUS[view];
  const query =
    viewStatus === undefined
      ? controller.query
      : { ...controller.query, filters: { ...controller.query.filters, status: viewStatus } };
  const { data, error, isPending, isFetching, refetch } = useInvoiceList(query);
  const counts = useInvoiceCounts();
  const accounts = useAccountOptions();
  // Presentation only (Matt, 7:07) — and per brand since 2 Nov.
  const brands = useBrandLookup();

  const [selected, setSelected] = useState<string[]>([]);
  const [confirm, setConfirm] = useState<BulkAction | null>(null);

  const sendInvoices = useSendInvoices();
  const approveInvoices = useApproveInvoices();
  const requestPdf = useRequestInvoicePdf();
  const downloads = useInvoiceDownloads();

  const filters: readonly FilterDefinition[] = [
    // State and payment mean nothing inside a worklist that is one state, unsent.
    ...STATIC_FILTERS.filter(
      (filter) => view === 'all' || (filter.key !== 'status' && filter.key !== 'payment'),
    ),
    { key: 'account', label: 'Customer', allLabel: 'All customers', options: accounts.data ?? [] },
  ];

  const switchView = (next: string) => {
    setSelected([]);
    setParams(
      (current) => {
        const nextParams = new URLSearchParams(current);
        if (next === VIEWS[0]) nextParams.delete('view');
        else nextParams.set('view', next);
        // A page number or a state filter from another view would only confuse this one.
        nextParams.delete('page');
        nextParams.delete('status');
        nextParams.delete('payment');
        return nextParams;
      },
      { replace: true },
    );
  };

  const run = async (action: BulkAction) => {
    try {
      const changed =
        action === 'send'
          ? await sendInvoices.mutateAsync(selected)
          : await approveInvoices.mutateAsync(selected);
      const plural = changed === 1 ? '' : 's';

      toast.success(
        action === 'send'
          ? `${String(changed)} invoice${plural} approved and sent`
          : `${String(changed)} invoice${plural} released`,
        action === 'send'
          ? 'Emailed to each customer’s billing contact and sent to Xero.'
          : 'Their purchase order is recorded. They are now waiting for approval.',
      );
      setSelected([]);
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    } finally {
      setConfirm(null);
    }
  };

  const downloadPdfs = async () => {
    // Reserved before the await — see `useInvoiceDownloads`.
    const deliver = downloads.begin();

    try {
      const summary = deliver(await requestPdf.mutateAsync(selected));

      if (summary.delivered === 0) {
        toast.error(
          'None of those invoices could be rendered',
          'Check that their brands have invoice templates in Settings.',
        );
      } else if (summary.failed > 0) {
        /*
         * Said plainly rather than rounded up to a success. A partial render is
         * the case where somebody walks away believing they have forty invoices
         * and has thirty-nine.
         */
        toast.error(
          `${String(summary.failed)} of ${String(summary.failed + summary.delivered)} could not be rendered`,
          'The rest are ready. The others need an invoice template for their brand.',
        );
      }
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const busy = sendInvoices.isPending || approveInvoices.isPending || requestPdf.isPending;
  const count = selected.length;
  const plural = count === 1 ? '' : 's';

  return (
    <div className="space-y-6">
      <PageHeader
        title="Invoices"
        description="Raised when a job is completed. One waiting for approval has gone to nobody — not the customer, not Xero — until you press Approve & send."
      />

      <Tabs value={view} onValueChange={switchView}>
        <TabsList label="Invoice worklists">
          <TabsTrigger value="approval" badge={counts.data?.waitingForApproval}>
            Waiting for approval
          </TabsTrigger>
          <TabsTrigger value="awaiting-po" badge={counts.data?.awaitingPo}>
            Awaiting PO
          </TabsTrigger>
          <TabsTrigger value="all">All invoices</TabsTrigger>
        </TabsList>

        {VIEWS.map((panel) => (
          <TabsPanel key={panel} value={panel}>
            {panel === view && (
              <Card className="overflow-hidden p-0">
                <DataTableToolbar
                  controller={controller}
                  searchPlaceholder="Search invoice no., customer or PO…"
                  filters={filters}
                  actions={
                    count > 0 ? (
                      <div className="flex flex-wrap items-center gap-2">
                        {busy && <Spinner label="Working" />}
                        <span className="text-xs text-muted-foreground">
                          {count} selected on this page
                        </span>
                        {view !== 'approval' && (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => {
                              setConfirm('release');
                            }}
                          >
                            Release (PO received)
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void downloadPdfs()}
                        >
                          <FileTextIcon aria-hidden />
                          PDF
                        </Button>
                        {view !== 'awaiting-po' && (
                          <Button
                            size="sm"
                            disabled={busy}
                            onClick={() => {
                              setConfirm('send');
                            }}
                          >
                            <SendIcon aria-hidden />
                            Approve &amp; send
                          </Button>
                        )}
                      </div>
                    ) : undefined
                  }
                />

                <DataTable
                  caption={
                    view === 'approval'
                      ? 'Invoices waiting for approval'
                      : view === 'awaiting-po'
                        ? 'Invoices awaiting a purchase order'
                        : 'Invoices'
                  }
                  columns={columns(brands.prefixOf)}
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
                  rowHref={(row) => `/admin/invoices/${row.id}`}
                  selectedIds={selected}
                  onSelectionChange={setSelected}
                  // A paid invoice has nothing left to do in bulk, so it cannot be
                  // selected — better than letting it be selected and then skipped.
                  selectableRow={(row) => row.status !== 'paid'}
                  empty={{
                    icon: view === 'approval' ? ClipboardCheckIcon : ReceiptIcon,
                    ...VIEW_EMPTY[view],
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
            )}
          </TabsPanel>
        ))}
      </Tabs>

      <Alert variant="info" title="Why there are two invoices per job sometimes">
        The base invoice is raised on completion against the original PO. Additional charges —
        contamination, extra load time — need their own PO, so they are invoiced separately once it
        arrives. Cash for the job itself is never held up waiting for a second approval.
      </Alert>

      <ConfirmDialog
        open={confirm !== null}
        onCancel={() => {
          setConfirm(null);
        }}
        onConfirm={() => {
          if (confirm) void run(confirm);
        }}
        title={
          confirm === 'send'
            ? `Approve and send ${String(count)} invoice${plural}?`
            : `Release ${String(count)} invoice${plural} from Awaiting PO?`
        }
        description={
          confirm === 'send'
            ? 'Each one is emailed to the customer’s billing contact and sent to Xero. This cannot be undone. Anything still waiting for a purchase order is skipped.'
            : 'Only invoices whose purchase order has been recorded are released — they move to Waiting for approval. Anything still missing a PO is skipped.'
        }
        confirmLabel={confirm === 'send' ? 'Approve & send' : 'Release'}
        pending={busy}
      />

      {downloads.dialog}
    </div>
  );
}
