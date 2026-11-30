import {
  BILLED_WEIGHT_SOURCE_LABELS,
  hasAtMostTwoDecimals,
  type WeightBilling,
} from '@plastago/shared';
import { Button, Dialog, Field, Input, useToast } from '@plastago/ui';
import { useState } from 'react';
import { describeRaisedInvoices } from '@/features/invoices/auto-invoice-message';
import { describeError } from '@/lib/error-message';
import { formatInvoiceNumber, formatMoney } from '@/lib/format';
import { isServiceError } from '@/services/service-error';
import { useSetJobWeight } from '../queries';

/** Why a typed figure cannot be saved, or null. The server holds the same rules. */
function weightProblem(raw: string): string | null {
  const value = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(value) || value <= 0)
    return 'Enter the kg — more than 0';
  if (value > 1_000_000) return 'That looks too large — check the figure';
  if (!hasAtMostTwoDecimals(value)) return 'Use at most two decimal places';
  return null;
}

/**
 * "Set kg" (Matt, 16 Nov) — for a job whose freight item is charged per kg,
 * exactly as "Set m²" is for one charged per m². Saving re-prices the job; a
 * completed job that was waiting only for this is invoiced and emailed
 * straight away, and the message says so.
 *
 * 27 Nov — after the pickup it is the kg the customer is BILLED on: it
 * replaces the crane, weighbridge or expected figure, changes the unsent
 * invoice, and no later weighbridge figure changes it.
 */
export function SetWeightDialog({
  job,
  invoicePrefix,
  open,
  onClose,
}: {
  job: {
    id: string;
    jobNumber: number;
    status: string;
    expectedWeightKg: number | null;
    weightBilling?: WeightBilling | null;
  };
  invoicePrefix: string;
  open: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const setWeight = useSetJobWeight();
  const finished = job.status === 'completed' || job.status === 'admin-complete';
  const billing = finished ? (job.weightBilling ?? null) : null;
  const current = billing?.kg ?? job.expectedWeightKg;
  const [raw, setRaw] = useState(current ? String(current) : '');
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    setError(null);
    onClose();
  };

  const save = async () => {
    const problem = weightProblem(raw);
    if (problem) {
      setError(problem);
      return;
    }

    try {
      const result = await setWeight.mutateAsync({ id: job.id, expectedWeightKg: Number(raw) });
      // 27 Nov — sent, waiting for approval, or waiting for a PO: said as it is.
      const raised = describeRaisedInvoices(result, (number) =>
        formatInvoiceNumber(number, invoicePrefix),
      );
      toast.success(
        `kg set on job #${String(job.jobNumber)}`,
        raised !== ''
          ? `Priced at ${formatMoney(result.totalExGst)} ex GST. ${raised}`
          : result.held.length > 0
            ? `Priced at ${formatMoney(result.totalExGst)} ex GST. Still not invoiced — missing ${result.held.join(', ')}.`
            : `Priced at ${formatMoney(result.totalExGst)} ex GST.`,
      );
      close();
    } catch (caught) {
      if (isServiceError(caught) && caught.fieldErrors.expectedWeightKg) {
        setError(caught.fieldErrors.expectedWeightKg);
        return;
      }
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      title={`Set the kg on job #${String(job.jobNumber)}`}
      description={
        billing
          ? `The customer is billed on this kg${billing.kg === null ? '' : ` — now ${billing.kg.toLocaleString('en-AU')} kg (${BILLED_WEIGHT_SOURCE_LABELS[billing.source]})`}. It changes the unsent invoice, and no later weighbridge figure will change it.`
          : 'This job is charged per kg, so it is re-priced from it. Its invoice waits for it.'
      }
      footer={
        <>
          <Button variant="outline" onClick={close} className="w-full sm:w-auto">
            Cancel
          </Button>
          <Button
            onClick={() => void save()}
            disabled={setWeight.isPending}
            className="w-full sm:w-auto"
          >
            {setWeight.isPending ? 'Saving…' : 'Save kg'}
          </Button>
        </>
      }
    >
      <div className="py-2">
        <Field
          id="set-weight"
          label="kg"
          required
          error={error ?? undefined}
          hint={
            billing
              ? `Booked at ${billing.expectedKg === null ? 'no kg' : `${billing.expectedKg.toLocaleString('en-AU')} kg`}.`
              : 'The weight it is charged on — the crane scale or the weighbridge can still replace it after the pickup.'
          }
        >
          {(aria) => (
            <Input
              {...aria}
              type="number"
              inputMode="decimal"
              min={0.01}
              step={0.01}
              placeholder="1840"
              value={raw}
              onChange={(event) => {
                setRaw(event.target.value);
                setError(null);
              }}
            />
          )}
        </Field>
      </div>
    </Dialog>
  );
}
