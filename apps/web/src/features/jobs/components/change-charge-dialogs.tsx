import {
  MEASURED_CHARGE_CODES,
  chargeQuantityProblem,
  type JobCharge,
  type JobChargeChangeResult,
} from '@plastago/shared';
import { Alert, Button, Dialog, Field, Input, Spinner, Textarea, cn, useToast } from '@plastago/ui';
import { PencilIcon, RefreshCwIcon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';
import { useSettings } from '@/features/settings/queries';
import { describeError } from '@/lib/error-message';
import { formatMoney } from '@/lib/format';
import { isServiceError } from '@/services/service-error';
import { useChangeJobCharge, useRemoveJobCharge } from '../queries';

/*
 * Change or take off a charge on the job card (Matt, 27 Nov: "If I
 * accidentally put in two and I meant to put in three, I can't edit it. If I
 * need to delete the charge, I can't delete it.").
 *
 * What may be done to each charge is the SERVER's answer (`charge.changes`),
 * so these dialogs only open on a charge it has already said yes to. Every
 * change needs a reason; it goes on the job's timeline and, where the charge
 * is on an unsent invoice, on that invoice's own list of changes.
 */

interface JobForCharge {
  id: string;
  jobNumber: number;
  /** The job's booked price ex GST — what a percentage charge is a share of. */
  totalExGst: string | null;
  chargeRateCardId: string | null;
}

/** "2 × $30.00 = $60.00", with a rate's four places when it has them. */
function figures(line: { quantity: number; unitRate: string; amount: string }): string {
  const rate = Number(line.unitRate);
  const shownRate = Number.isInteger(Math.round(rate * 10_000) / 100)
    ? formatMoney(line.unitRate)
    : `$${String(rate)}`;
  return `${line.quantity.toLocaleString('en-AU')} × ${shownRate} = ${formatMoney(line.amount)}`;
}

/** Quantity × rate in cents, the way the server works it out — the rate keeps four places. */
function amountOf(quantity: number, rate: string): string | null {
  if (!/^\d{1,7}(\.\d{1,4})?$/.test(rate) || !Number.isFinite(quantity) || quantity <= 0) {
    return null;
  }
  const [whole = '0', fraction = ''] = rate.split('.');
  const tenThousandths = Number(whole) * 10_000 + Number(fraction.padEnd(4, '0').slice(0, 4));
  return (Math.round((tenThousandths * quantity) / 100) / 100).toFixed(2);
}

function reasonProblem(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed.length < 3) return 'Say why — it is kept with the change';
  if (trimmed.length > 300) return 'Keep the reason under 300 characters';
  return null;
}

/** A field's message where the server named one; otherwise what went wrong, in words. */
function serverMessage(caught: unknown): string {
  if (isServiceError(caught)) {
    const first = Object.values(caught.fieldErrors)[0];
    if (first) return first;
  }
  const described = describeError(caught);
  return described.detail ?? described.title;
}

/** The toast's second line: what else moved with it. */
function movedWith(result: JobChargeChangeResult): string {
  return result.invoiceLabel
    ? `Invoice ${result.invoiceLabel} updated to match.`
    : `Job #${String(result.jobNumber)}'s total is updated.`;
}

function UnsentInvoiceNote({ charge }: { charge: JobCharge }) {
  if (!charge.onInvoice || charge.onInvoice.sent) return null;
  return (
    <Alert variant="info" title={`On invoice ${charge.onInvoice.label}, not sent yet`}>
      The invoice changes with it, and its change list records why.
    </Alert>
  );
}

function ReasonField({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Field id={id} label="Why" required hint="Kept on the job's timeline.">
      {(aria) => (
        <Textarea
          {...aria}
          rows={2}
          maxLength={300}
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
          }}
        />
      )}
    </Field>
  );
}

/* ── The row's buttons ───────────────────────────────────────────────────── */

/**
 * Change / Recalculate and Remove for one charge row — only what the server
 * said yes to. One component for both places the table draws it: its own
 * column on a wide screen, and under the charge's name on a phone, where that
 * column would sit off to the side of a table you have to swipe.
 */
export function ChargeRowActions({
  charge,
  onChange,
  onRemove,
  className,
}: {
  charge: JobCharge;
  onChange: () => void;
  onRemove: () => void;
  className?: string;
}) {
  if (charge.changes.edit === null && !charge.changes.remove) return null;
  const recalculate = charge.changes.edit === 'recalculate';
  return (
    <span className={cn('inline-flex items-center gap-0.5', className)}>
      {charge.changes.edit !== null && (
        <Button
          variant="ghost"
          size="icon"
          aria-label={`${recalculate ? 'Recalculate' : 'Change'} ${charge.description}`}
          title={recalculate ? 'Recalculate from the job’s price' : 'Change the quantity'}
          onClick={onChange}
        >
          {recalculate ? <RefreshCwIcon aria-hidden /> : <PencilIcon aria-hidden />}
        </Button>
      )}
      {charge.changes.remove && (
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Remove ${charge.description}`}
          title="Remove this charge"
          className="text-destructive hover:text-destructive"
          onClick={onRemove}
        >
          <Trash2Icon aria-hidden />
        </Button>
      )}
    </span>
  );
}

/* ── Change the quantity, or recalculate a percentage ───────────────────── */

export function ChangeChargeDialog({
  job,
  charge,
  open,
  onClose,
}: {
  job: JobForCharge;
  charge: JobCharge;
  open: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const change = useChangeJobCharge();
  const settings = useSettings();
  const recalculate = charge.changes.edit === 'recalculate';
  const measured = MEASURED_CHARGE_CODES.has(charge.code);

  const [quantity, setQuantity] = useState(String(charge.quantity));
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);

  const typed = Number(quantity.trim());
  const newAmount = quantity.trim() === '' ? null : amountOf(typed, charge.unitRate);

  /*
   * A percentage charge's share, for the preview: this customer's own % where
   * their card has one, as the server prices it. Shown only when the price
   * list is to hand — the server works it out either way.
   */
  const service = settings.data?.pricing.additionalServices.find(
    (entry) => entry.code === charge.code,
  );
  const ownPercent = settings.data?.pricing.rateCards
    .find((card) => card.id === job.chargeRateCardId)
    ?.servicePrices.find((price) => price.code === charge.code)?.value;
  const percent = service?.kind === 'percentage' ? (ownPercent ?? service.value) : null;
  const recalculated =
    percent !== null && job.totalExGst !== null
      ? (Math.round(Number(job.totalExGst) * Number(percent)) / 100).toFixed(2)
      : null;

  const submit = async () => {
    if (!recalculate) {
      const problem =
        quantity.trim() === ''
          ? 'Enter the new quantity'
          : chargeQuantityProblem(charge.code, typed);
      if (problem) return setError(problem);
      if (typed === charge.quantity) {
        return setError(
          `It is already ${typed.toLocaleString('en-AU')} — change the number, or cancel`,
        );
      }
    }
    const problem = reasonProblem(reason);
    if (problem) return setError(problem);
    setError(null);

    try {
      const result = await change.mutateAsync({
        jobId: job.id,
        chargeId: charge.id,
        input: {
          ...(recalculate ? {} : { quantity: typed }),
          reason: reason.trim(),
          was: { quantity: charge.quantity, amount: charge.amount },
        },
      });
      toast.success(
        result.after
          ? `${result.description}: ${figures(result.after)}`
          : `${result.description} changed`,
        movedWith(result),
      );
      onClose();
    } catch (caught) {
      setError(serverMessage(caught));
    }
    return undefined;
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={recalculate ? `Recalculate “${charge.description}”` : `Change “${charge.description}”`}
      description={
        recalculate
          ? `Now ${formatMoney(charge.amount)}. It is worked out again as a share of the job's price.`
          : `Now ${figures(charge)}. The new quantity is priced at the same rate.`
      }
      footer={
        <>
          <Button variant="outline" onClick={onClose} className="w-full sm:w-auto">
            Cancel
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={change.isPending}
            className="w-full sm:w-auto"
          >
            {change.isPending && <Spinner className="text-current" />}
            {recalculate ? 'Recalculate' : 'Save change'}
          </Button>
        </>
      }
    >
      <div className="space-y-4 py-2">
        {error && <Alert variant="destructive" title={error} />}
        <UnsentInvoiceNote charge={charge} />

        {recalculate ? (
          <div className="rounded-md border border-border p-3 text-sm">
            {percent !== null && job.totalExGst !== null && recalculated !== null ? (
              <p>
                {/* "10%", not the stored "10.00%". */}
                {Number(percent).toLocaleString('en-AU')}% of the job's price of{' '}
                {formatMoney(job.totalExGst)} ex GST ={' '}
                <span className="font-semibold tabular-nums">{formatMoney(recalculated)}</span>
              </p>
            ) : (
              <p>Worked out from the job's price when you save.</p>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field
              id="charge-quantity"
              label={measured ? 'New quantity (km or minutes)' : 'New quantity'}
              required
              hint={`At ${formatMoney(charge.unitRate)} each, as when it was added.`}
            >
              {(aria) => (
                <Input
                  {...aria}
                  type="number"
                  inputMode={measured ? 'decimal' : 'numeric'}
                  min={measured ? 0.01 : 1}
                  step={measured ? 0.01 : 1}
                  value={quantity}
                  onChange={(event) => {
                    setQuantity(event.target.value);
                    setError(null);
                  }}
                />
              )}
            </Field>
            <div className="flex flex-col justify-end">
              <p className="text-xs text-muted-foreground">New amount (ex GST)</p>
              <p className="text-lg font-semibold tabular-nums" data-testid="charge-new-amount">
                {newAmount ? formatMoney(newAmount) : '—'}
              </p>
            </div>
          </div>
        )}

        <ReasonField
          id="charge-change-reason"
          value={reason}
          onChange={(value) => {
            setReason(value);
            setError(null);
          }}
        />
      </div>
    </Dialog>
  );
}

/* ── Take it off ─────────────────────────────────────────────────────────── */

export function RemoveChargeDialog({
  job,
  charge,
  open,
  onClose,
}: {
  job: JobForCharge;
  charge: JobCharge;
  open: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const remove = useRemoveJobCharge();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    const problem = reasonProblem(reason);
    if (problem) return setError(problem);
    setError(null);

    try {
      const result = await remove.mutateAsync({
        jobId: job.id,
        chargeId: charge.id,
        input: {
          reason: reason.trim(),
          was: { quantity: charge.quantity, amount: charge.amount },
        },
      });
      toast.success(
        `${result.description} removed from job #${String(result.jobNumber)}`,
        movedWith(result),
      );
      onClose();
    } catch (caught) {
      setError(serverMessage(caught));
    }
    return undefined;
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`Remove “${charge.description}”?`}
      description={`${figures(charge)} comes off job #${String(job.jobNumber)}.`}
      footer={
        <>
          <Button variant="outline" onClick={onClose} className="w-full sm:w-auto">
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={() => void submit()}
            disabled={remove.isPending}
            className="w-full sm:w-auto"
          >
            {remove.isPending && <Spinner className="text-current" />}
            Remove charge
          </Button>
        </>
      }
    >
      <div className="space-y-4 py-2">
        {error && <Alert variant="destructive" title={error} />}
        <UnsentInvoiceNote charge={charge} />
        <ReasonField
          id="charge-remove-reason"
          value={reason}
          onChange={(value) => {
            setReason(value);
            setError(null);
          }}
        />
      </div>
    </Dialog>
  );
}
