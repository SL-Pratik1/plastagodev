import { XERO_INVOICE_STATUS_LABELS, type XeroInvoiceStatus } from '@plastago/shared';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  cn,
  ConfirmDialog,
  Spinner,
  useToast,
} from '@plastago/ui';
import { CheckCircle2Icon, FilePenLineIcon } from 'lucide-react';
import { useState } from 'react';
import { useSetXeroInvoiceStatus } from '@/features/xero/queries';
import { describeError } from '@/lib/error-message';
import { formatDateTime } from '@/lib/format';
import type { XeroConnectionStatus } from '@/services/types';

const OPTIONS: ReadonlyArray<{
  value: XeroInvoiceStatus;
  icon: typeof FilePenLineIcon;
  body: string;
}> = [
  {
    value: 'DRAFT',
    icon: FilePenLineIcon,
    body: 'Each invoice waits in Xero for the accountant to check and approve it.',
  },
  {
    value: 'AUTHORISED',
    icon: CheckCircle2Icon,
    body: 'Each invoice goes straight into the books, ready to be paid. An invoice with any line missing a Xero account code still goes as Draft, and says why.',
  },
];

/**
 * "Send invoices as: Draft / Approved" (25 Nov) — Super Admin only, like the
 * rest of this page.
 *
 * Draft is the default and the safe direction, so choosing it saves at once.
 * Approved puts invoices into the books with nobody in between, so it asks
 * first.
 */
export function XeroInvoiceStatusCard({ status }: { status: XeroConnectionStatus }) {
  const setInvoiceStatus = useSetXeroInvoiceStatus();
  const toast = useToast();
  const [confirmApproved, setConfirmApproved] = useState(false);
  const current = status.invoiceStatus;

  const save = async (next: XeroInvoiceStatus) => {
    try {
      await setInvoiceStatus.mutateAsync(next);
      setConfirmApproved(false);
      toast.success(
        `Invoices will go to Xero as ${XERO_INVOICE_STATUS_LABELS[next]}`,
        'From the next invoice sent. Invoices already in Xero are not changed.',
      );
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const choose = (next: XeroInvoiceStatus) => {
    if (next === current || setInvoiceStatus.isPending) return;
    if (next === 'AUTHORISED') setConfirmApproved(true);
    else void save(next);
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-3">
          Send invoices as
          {setInvoiceStatus.isPending && <Spinner label="Saving" />}
        </CardTitle>
        <CardDescription>What each invoice becomes in Xero when PlastaGo sends it.</CardDescription>
      </CardHeader>

      <CardContent className="space-y-3">
        <div role="radiogroup" aria-label="Send invoices as" className="grid gap-3 sm:grid-cols-2">
          {OPTIONS.map((option) => {
            const checked = option.value === current;
            return (
              <label
                key={option.value}
                className={cn(
                  'flex cursor-pointer gap-3 rounded-lg border p-3 transition-colors focus-within:ring-2 focus-within:ring-ring/50',
                  checked ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/50',
                  setInvoiceStatus.isPending && 'cursor-wait opacity-70',
                )}
              >
                <input
                  type="radio"
                  name="xero-invoice-status"
                  className="sr-only"
                  value={option.value}
                  checked={checked}
                  disabled={setInvoiceStatus.isPending}
                  onChange={() => {
                    choose(option.value);
                  }}
                />
                <option.icon
                  aria-hidden
                  className={cn(
                    'mt-0.5 size-4 shrink-0',
                    checked ? 'text-primary' : 'text-muted-foreground',
                  )}
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium">
                    {XERO_INVOICE_STATUS_LABELS[option.value]}
                    {option.value === 'DRAFT' && (
                      <span className="font-normal text-muted-foreground"> · default</span>
                    )}
                  </span>
                  <span className="block text-xs text-muted-foreground">{option.body}</span>
                </span>
              </label>
            );
          })}
        </div>

        <p className="text-xs text-muted-foreground">
          {status.invoiceStatusChangedBy !== null && status.invoiceStatusChangedAt !== null
            ? `Set to ${XERO_INVOICE_STATUS_LABELS[current]} by ${status.invoiceStatusChangedBy}, ${formatDateTime(status.invoiceStatusChangedAt)}. `
            : 'Nobody has changed this yet. '}
          Applies to invoices sent from now on. An invoice already Approved in Xero stays Approved.
        </p>
      </CardContent>

      <ConfirmDialog
        open={confirmApproved}
        onCancel={() => {
          setConfirmApproved(false);
        }}
        onConfirm={() => void save('AUTHORISED')}
        title="Send invoices as Approved?"
        description="From the next invoice sent, each one goes straight into the books in Xero, ready to be paid, with nobody checking it there first. An invoice with any line missing a Xero account code still goes as Draft."
        confirmLabel="Send as Approved"
        pending={setInvoiceStatus.isPending}
      />
    </Card>
  );
}
