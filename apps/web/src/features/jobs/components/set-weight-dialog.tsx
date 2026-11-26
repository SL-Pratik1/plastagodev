import { hasAtMostTwoDecimals } from '@plastago/shared';
import { Button, Dialog, Field, Input, useToast } from '@plastago/ui';
import { useState } from 'react';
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
 */
export function SetWeightDialog({
  job,
  invoicePrefix,
  open,
  onClose,
}: {
  job: { id: string; jobNumber: number; expectedWeightKg: number | null };
  invoicePrefix: string;
  open: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const setWeight = useSetJobWeight();
  const [raw, setRaw] = useState(job.expectedWeightKg ? String(job.expectedWeightKg) : '');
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
      const invoiced = result.invoiced.map((number) => formatInvoiceNumber(number, invoicePrefix));
      toast.success(
        `kg set on job #${String(job.jobNumber)}`,
        invoiced.length > 0
          ? `Priced at ${formatMoney(result.totalExGst)} ex GST. Invoice ${invoiced.join(', ')} was raised and emailed.`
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
      description="This job is charged per kg, so it is re-priced from it. Its invoice waits for it."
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
          hint="The weight it is charged on — never a share of a truck’s weighed load."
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
