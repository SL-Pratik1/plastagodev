import type { PickupVolumeFilters, PickupVolumeRow } from '@plastago/shared';
import {
  Alert,
  Button,
  Card,
  ErrorState,
  Pagination,
  Skeleton,
  Spinner,
  useToast,
} from '@plastago/ui';
import { DownloadIcon } from 'lucide-react';
import { useState } from 'react';
import { DataTable } from '@/components/data-table/data-table';
import type { DataTableColumn } from '@/components/data-table/types';
import { StatCard } from '@/components/stat-card';
import { describeError } from '@/lib/error-message';
import { formatArea, formatDate, formatKilograms } from '@/lib/format';
import { usePickupVolumeReport } from '../queries';
import { DailyPickupChart, ZonePickupChart } from './pickup-volume-charts';

const PAGE_SIZE = 50;

const COLUMNS: readonly DataTableColumn<PickupVolumeRow>[] = [
  { id: 'customer', header: 'Customer', priority: 'primary', cell: (row) => row.customer },
  { id: 'zone', header: 'Zone', priority: 'secondary', cell: (row) => row.zone },
  {
    id: 'date',
    header: 'Pickup date',
    priority: 'secondary',
    cell: (row) => formatDate(row.pickedUpOn),
  },
  { id: 'ref', header: 'Job ref', priority: 'detail', cell: (row) => row.jobRef ?? '—' },
  { id: 'address', header: 'Address', priority: 'detail', cell: (row) => row.address || '—' },
  { id: 'suburb', header: 'Suburb', priority: 'secondary', cell: (row) => row.suburb || '—' },
  {
    id: 'area',
    header: 'm²',
    numeric: true,
    priority: 'detail',
    cell: (row) => (row.areaM2 === null ? '—' : row.areaM2.toLocaleString('en-AU')),
  },
  {
    id: 'weight',
    header: 'Weight (kg)',
    numeric: true,
    priority: 'secondary',
    // Blank, not 0, for a job nobody weighed — a 0 would claim nothing was collected.
    cell: (row) => (row.weightKg === null ? '—' : row.weightKg.toLocaleString('en-AU')),
  },
];

/**
 * Reports → Pickup volumes — Matt's report (2 Nov): one customer or several,
 * the kilograms per day and per zone, every pickup, and the same as an Excel
 * file like the one he sends today.
 *
 * `customerNames` are the chosen customers' names, and `itemNames` the chosen
 * freight items' (Matt, 16 Nov), for the summary line and the file's heading.
 */
export function PickupVolumesTab({
  filters,
  customerNames,
  itemNames = [],
}: {
  filters: PickupVolumeFilters;
  customerNames: readonly string[];
  itemNames?: readonly string[];
}) {
  const toast = useToast();
  const report = usePickupVolumeReport(filters, true);
  const [page, setPage] = useState(1);
  const [downloading, setDownloading] = useState(false);
  const [shownFor, setShownFor] = useState(report.data);

  // Back to the first page whenever a different report arrives.
  if (report.data !== shownFor) {
    setShownFor(report.data);
    setPage(1);
  }

  if (report.error && !report.data) {
    return (
      <Card>
        <ErrorState
          title={describeError(report.error).title}
          description={describeError(report.error).detail}
          onRetry={() => void report.refetch()}
        />
      </Card>
    );
  }

  if (!report.data) return <PickupVolumesSkeleton />;

  const data = report.data;
  const rows = data.rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const download = async () => {
    setDownloading(true);
    try {
      // Loaded on the click: ExcelJS is ~1 MB and most visits never download.
      const { downloadPickupVolumes } = await import('../pickup-volumes-download');
      await downloadPickupVolumes(data, customerNames, itemNames);
    } catch (caught) {
      const described = describeError(caught);
      toast.error('The spreadsheet could not be made', described.detail);
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="space-y-4" aria-busy={report.isFetching}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {formatDate(data.filters.from)} to {formatDate(data.filters.to)} ·{' '}
          {customerNames.length === 0
            ? 'all customers'
            : customerNames.length === 1
              ? customerNames[0]
              : `${String(customerNames.length)} customers`}
          {itemNames.length === 0
            ? ''
            : itemNames.length === 1
              ? ` · ${itemNames[0] ?? ''}`
              : ` · ${String(itemNames.length)} freight items`}
          {report.isFetching && ' · updating…'}
        </p>
        <Button
          size="sm"
          variant="outline"
          disabled={downloading || data.totalJobs === 0}
          onClick={() => void download()}
        >
          {downloading ? <Spinner className="text-current" /> : <DownloadIcon aria-hidden />}
          Download Excel
        </Button>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatCard label="Pickups" value={data.totalJobs.toLocaleString('en-AU')} />
        <StatCard label="Square metres" value={formatArea(data.totalAreaM2)} />
        <StatCard
          label="Collected"
          value={data.totalWeightKg === null ? '—' : formatKilograms(data.totalWeightKg)}
          hint={data.totalWeightKg === null ? 'No pickup in this report was weighed' : undefined}
        />
      </div>

      {data.truncated && (
        <Alert variant="warning" title="Only the first 5,000 pickups are listed">
          The charts and totals cover every pickup. Narrow the dates or the customers to list them
          all.
        </Alert>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <DailyPickupChart days={data.byDay} className="lg:col-span-2" />
        <ZonePickupChart zones={data.byZone} />
      </div>

      <Card className="overflow-hidden p-0">
        <div className="border-b border-border px-4 py-3">
          <p className="text-sm font-medium">Site data</p>
          <p className="text-xs text-muted-foreground">
            Every completed pickup — customer, then zone, then date.
          </p>
        </div>
        <DataTable<PickupVolumeRow>
          caption="Pickups in this report"
          columns={COLUMNS}
          rows={rows}
          getRowId={(row) => row.jobId}
          rowHref={(row) => `/admin/jobs/${row.jobId}`}
          isFetching={report.isFetching}
          empty={{
            title: 'No completed pickups in this period',
            description: 'Try widening the dates or choosing other customers.',
          }}
        />
        {data.rows.length > PAGE_SIZE && (
          <div className="border-t border-border px-4 py-3">
            <Pagination
              page={page}
              pageSize={PAGE_SIZE}
              total={data.rows.length}
              onPageChange={setPage}
            />
          </div>
        )}
      </Card>
    </div>
  );
}

function PickupVolumesSkeleton() {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {[0, 1, 2].map((index) => (
          <Card key={index} className="p-4">
            <Skeleton className="h-3 w-20" />
            <Skeleton className="mt-3 h-7 w-24" />
          </Card>
        ))}
      </div>
      <Skeleton className="h-72 w-full rounded-lg" />
    </div>
  );
}
