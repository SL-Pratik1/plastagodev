import { INVOICE_KIND_LABELS, type JobInvoice } from '@plastago/shared';
import { ReceiptIcon } from 'lucide-react';
import { Link } from 'react-router';
import { InvoiceStatusBadge } from '@/components/domain-badges';
import { useBrandLookup } from '@/features/brands/queries';
import { formatDate, formatInvoiceNumber, formatMoney } from '@/lib/format';

/**
 * Every invoice of the job, oldest first, on its Invoice tab.
 *
 * Matthew, 1 Dec: *"if that job has more than one invoice the base invoice is
 * listed, but additional charge invoices are not listed … when a customer
 * calls about their job I can see all related invoices."* The tab named the
 * base invoice alone, so the additional-charges one was nowhere on the card.
 *
 * Each row stacks, so a phone shows the same row as a desk: the number (a
 * link to the invoice) and its status, then what kind it is and when it was
 * raised and sent, with the total on the right.
 */
export function JobInvoiceList({ invoices }: { invoices: readonly JobInvoice[] }) {
  // Each invoice prints its OWN brand's prefix — the way the Invoices screen numbers it.
  const brands = useBrandLookup();

  if (invoices.length === 0) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <ReceiptIcon aria-hidden className="size-4 shrink-0" />
        Not invoiced yet
      </p>
    );
  }

  return (
    <ul aria-label="Invoices for this job" className="divide-y divide-border">
      {invoices.map((invoice) => (
        <li
          key={invoice.id}
          className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 py-3"
        >
          <div className="min-w-0">
            <p className="flex flex-wrap items-center gap-2">
              <Link
                to={`/admin/invoices/${invoice.id}`}
                className="focus-ring rounded font-mono font-medium text-primary underline-offset-4 hover:underline"
              >
                {formatInvoiceNumber(invoice.invoiceNumber, brands.prefixOf(invoice.brandId))}
              </Link>
              <InvoiceStatusBadge status={invoice.status} />
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {[
                INVOICE_KIND_LABELS[invoice.kind],
                invoice.issuedOn === null ? null : `Raised ${formatDate(invoice.issuedOn)}`,
                invoice.sentAt === null ? null : `Sent ${formatDate(invoice.sentAt)}`,
              ]
                .filter((part): part is string => part !== null)
                .join(' · ')}
            </p>
          </div>
          {/* `ml-auto` keeps it on the right when a narrow screen wraps it under. */}
          <p className="ml-auto text-right">
            <span className="block font-medium tabular-nums">
              {formatMoney(invoice.totalIncGst)}
            </span>
            <span className="block text-xs text-muted-foreground">inc GST</span>
          </p>
        </li>
      ))}
    </ul>
  );
}
