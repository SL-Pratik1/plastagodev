import {
  INVOICE_SENDING_MODE_LABELS,
  type InvoiceSendingMode,
  type InvoiceSendingState,
} from '@plastago/shared';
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
import { ClipboardCheckIcon, SendIcon } from 'lucide-react';
import { useState } from 'react';
import { useCurrentUser } from '@/features/auth/auth-context';
import { useSetInvoiceSending } from '@/features/settings/queries';
import { describeError } from '@/lib/error-message';
import { formatDateTime } from '@/lib/format';

const OPTIONS: ReadonlyArray<{
  value: InvoiceSendingMode;
  icon: typeof SendIcon;
  body: string;
}> = [
  {
    value: 'hold',
    icon: ClipboardCheckIcon,
    body: 'The invoice is raised and waits under Invoices → Waiting for approval. Nothing is emailed or sent to Xero until someone in the office checks it and presses Approve & send.',
  },
  {
    value: 'automatic',
    icon: SendIcon,
    body: 'The invoice is emailed to the customer and sent to Xero as soon as the job is completed, with nobody checking it first.',
  },
];

/**
 * "When a job is completed: Hold for approval / Send automatically" (27 Nov).
 *
 * Matthew at the show-and-tell: "approve every invoice for now would be the
 * go" — so Hold is the default, and automatic sending is kept behind this
 * switch to turn back on later. Super Admin only; everyone else who can open
 * Settings sees the choice but cannot change it.
 *
 * Hold is the safe direction, so choosing it saves at once. Send automatically
 * puts invoices in front of customers with nobody in between, so it asks first.
 */
export function InvoiceSendingCard({ sending }: { sending: InvoiceSendingState }) {
  const toast = useToast();
  const setSending = useSetInvoiceSending();
  const canEdit = useCurrentUser().roles.includes('super-admin');
  const [confirmAutomatic, setConfirmAutomatic] = useState(false);
  const current = sending.mode;

  const save = async (mode: InvoiceSendingMode) => {
    try {
      await setSending.mutateAsync({ mode });
      setConfirmAutomatic(false);
      toast.success(
        mode === 'hold' ? 'Invoices will wait for approval' : 'Invoices will be sent automatically',
        mode === 'hold'
          ? 'From the next completed job. Find them under Invoices → Waiting for approval.'
          : 'From the next completed job. Invoices already waiting still need Approve & send.',
      );
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const choose = (mode: InvoiceSendingMode) => {
    if (!canEdit || mode === current || setSending.isPending) return;
    if (mode === 'automatic') setConfirmAutomatic(true);
    else void save(mode);
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-3">
          When a job is completed
          {setSending.isPending && <Spinner label="Saving" />}
        </CardTitle>
        <CardDescription>
          What happens to its invoice once the driver completes the job.
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-3">
        <div
          role="radiogroup"
          aria-label="When a job is completed"
          className="grid gap-3 sm:grid-cols-2"
        >
          {OPTIONS.map((option) => {
            const checked = option.value === current;
            const disabled = !canEdit || setSending.isPending;
            return (
              <label
                key={option.value}
                className={cn(
                  'flex gap-3 rounded-lg border p-3 transition-colors focus-within:ring-2 focus-within:ring-ring/50',
                  checked ? 'border-primary bg-primary/5' : 'border-border',
                  canEdit && !checked && 'cursor-pointer hover:bg-muted/50',
                  setSending.isPending && 'cursor-wait opacity-70',
                  !canEdit && !checked && 'opacity-60',
                )}
              >
                <input
                  type="radio"
                  name="invoice-sending"
                  className="sr-only"
                  value={option.value}
                  checked={checked}
                  disabled={disabled}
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
                    {INVOICE_SENDING_MODE_LABELS[option.value]}
                    {option.value === 'hold' && (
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
          {sending.changedBy !== null && sending.changedAt !== null
            ? `Set to ${INVOICE_SENDING_MODE_LABELS[current]} by ${sending.changedBy}, ${formatDateTime(sending.changedAt)}. `
            : 'Nobody has changed this yet. '}
          Applies to jobs completed from now on — invoices already waiting are not sent. Invoices
          waiting for a purchase order, or held back for missing photos, m² or kg, are not affected.
          {!canEdit && ' Only a Super Admin can change this.'}
        </p>
      </CardContent>

      <ConfirmDialog
        open={confirmAutomatic}
        onCancel={() => {
          setConfirmAutomatic(false);
        }}
        onConfirm={() => void save('automatic')}
        title="Send invoices automatically?"
        description="From the next completed job, its invoice is emailed to the customer and sent to Xero straight away, with nobody in the office checking it first. Invoices already waiting for approval stay waiting."
        confirmLabel="Send automatically"
        pending={setSending.isPending}
      />
    </Card>
  );
}
