import { MAX_ITEM_QUANTITY } from '@plastago/shared';
import { Button, Dialog, Field, Input, useToast } from '@plastago/ui';
import { useState } from 'react';
import { describeError } from '@/lib/error-message';
import { formatMoney } from '@/lib/format';
import { isServiceError } from '@/services/service-error';
import { useSetJobQuantity } from '../queries';

/** Why a typed count cannot be saved, or null. The server holds the same rules. */
function quantityProblem(raw: string): string | null {
  const value = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(value)) return 'Enter how many';
  if (!Number.isInteger(value)) return 'Use a whole number, e.g. 2';
  if (value < 1) return 'At least 1';
  if (value > MAX_ITEM_QUANTITY) {
    return `At most ${String(MAX_ITEM_QUANTITY)} on one pickup — check the figure`;
  }
  return null;
}

/**
 * "Change quantity" (Matt, 6 Nov) — two hook bins on a site booked for one.
 *
 * A set-price item is charged per item, so saving re-prices the job. Refused
 * by the server once the job is on an invoice, which the page already hides
 * the button for.
 */
export function SetQuantityDialog({
  job,
  open,
  onClose,
}: {
  job: { id: string; jobNumber: number; freightItemName: string; itemQuantity: number };
  open: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const setQuantity = useSetJobQuantity();
  /*
   * Starts on the job's count as it is NOW. The page remounts this dialog each
   * time it opens (a `key`), so nothing typed last time survives into the next.
   */
  const [raw, setRaw] = useState(String(job.itemQuantity));
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    setRaw(String(job.itemQuantity));
    setError(null);
    onClose();
  };

  const save = async () => {
    const problem = quantityProblem(raw);
    if (problem) {
      setError(problem);
      return;
    }

    try {
      const result = await setQuantity.mutateAsync({ id: job.id, itemQuantity: Number(raw) });
      toast.success(
        `Quantity set on job #${String(job.jobNumber)}`,
        `${raw} × ${job.freightItemName}. Priced at ${formatMoney(result.totalExGst)} ex GST.`,
      );
      onClose();
      setError(null);
    } catch (caught) {
      if (isServiceError(caught) && caught.fieldErrors.itemQuantity) {
        setError(caught.fieldErrors.itemQuantity);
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
      title={`Change the quantity on job #${String(job.jobNumber)}`}
      description={`${job.freightItemName} is a Single Rate item, charged per item, so the job is re-priced from the new count.`}
      footer={
        <>
          <Button variant="outline" onClick={close} className="w-full sm:w-auto">
            Cancel
          </Button>
          <Button
            onClick={() => void save()}
            disabled={setQuantity.isPending}
            className="w-full sm:w-auto"
          >
            {setQuantity.isPending ? 'Saving…' : 'Save quantity'}
          </Button>
        </>
      }
    >
      <div className="py-2">
        <Field
          id="set-quantity"
          label="Quantity"
          required
          error={error ?? undefined}
          hint={`How many ${job.freightItemName} are on site.`}
        >
          {(aria) => (
            <Input
              {...aria}
              type="number"
              inputMode="numeric"
              min={1}
              max={MAX_ITEM_QUANTITY}
              step={1}
              value={raw}
              onChange={(event) => {
                setRaw(event.target.value);
                setError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void save();
                }
              }}
            />
          )}
        </Field>
      </div>
    </Dialog>
  );
}
