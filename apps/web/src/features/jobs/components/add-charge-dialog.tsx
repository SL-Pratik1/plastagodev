import type { JobChargeAdded } from '@plastago/shared';
import {
  Alert,
  Button,
  Dialog,
  Field,
  Input,
  Select,
  Spinner,
  Textarea,
  useToast,
} from '@plastago/ui';
import { useState } from 'react';
import { useSettings } from '@/features/settings/queries';
import { describeError } from '@/lib/error-message';
import { formatMoney } from '@/lib/format';
import { isServiceError } from '@/services/service-error';
import { useAddJobCharge } from '../queries';

/**
 * Charges that have their own way onto a job, and so are not offered here.
 *
 * Contamination and a futile pickup come from the driver's report, with
 * photos and a review behind them; adding one by hand would put the money on
 * the job without the evidence. The system-made ones (extra load time, extra
 * bags) are already left out by `systemGenerated`.
 */
const OWN_WORKFLOW: ReadonlySet<string> = new Set(['contamination', 'futile-pickup']);

const MAX_QUANTITY = 999;

/**
 * The toast's second line: where the new charge went (30 Nov live check). A
 * charge that needs no approval goes straight onto the job's invoice when it
 * has one — the office must know which, since that is what the customer gets.
 */
function whereItWent(charge: JobChargeAdded): string {
  if (charge.approvalState === 'pending') {
    return 'It needs approval before it can be invoiced — it is in the Approvals queue.';
  }
  const amount = `${formatMoney(charge.amount)} ex GST`;
  const placed = charge.billedOn;
  if (!placed) return `${amount}, ready to invoice.`;

  const waiting = placed.awaitingPo ? 'waiting for a purchase order' : 'waiting for approval';
  const invoice = placed.created ? `a new invoice, ${placed.label}` : `invoice ${placed.label}`;
  return placed.kind === 'additional-charges'
    ? `${amount}. The job’s invoice had already been sent, so it went on ${invoice} — ${waiting}.`
    : `${amount}, added to ${invoice} — ${waiting}.`;
}

/**
 * "Add charge" on the job page (Matt, 16 Nov: "A place to add Additional
 * Charges to a job (eg Fuel Levy)").
 *
 * ── A list, never an amount ───────────────────────────────────────────────
 * It picks a charge from Settings → Pricing → Additional charges and never
 * asks for a figure. The price belongs to the charge, on one screen, so the
 * same fee costs the same whoever adds it. A typed amount here would be a
 * second price list nobody maintains — and the server refuses one anyway.
 *
 * Every type on that list the office adds by hand — its own included (27 Nov)
 * — and switched on. The server works out `addable`, and refuses the rest.
 */
export function AddChargeDialog({
  job,
  open,
  onClose,
}: {
  job: { id: string; jobNumber: number; chargeRateCardId: string | null };
  open: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const add = useAddJobCharge();
  const settings = useSettings();

  const [code, setCode] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  /*
   * This customer's own prices, where their rate card has them (Matt, 16 Nov).
   * The server prices the charge the same way; this is only what is shown.
   */
  const ownPrices = new Map(
    (
      settings.data?.pricing.rateCards.find((card) => card.id === job.chargeRateCardId)
        ?.servicePrices ?? []
    ).map((price) => [price.code, price.value]),
  );
  const offered = (settings.data?.pricing.additionalServices ?? [])
    .filter(
      (service) =>
        service.addable && !service.systemGenerated && !OWN_WORKFLOW.has(service.code),
    )
    .map((service) => ({ ...service, value: ownPrices.get(service.code) ?? service.value }));
  const chosen = offered.find((service) => service.code === code);

  const close = () => {
    setCode('');
    setQuantity('1');
    setNote('');
    setError(null);
    onClose();
  };

  const submit = async () => {
    if (!chosen) {
      setError('Choose a charge');
      return;
    }
    const count = chosen.kind === 'fixed' ? Number(quantity) : 1;
    if (!Number.isInteger(count) || count < 1 || count > MAX_QUANTITY) {
      setError(`How many? A whole number from 1 to ${String(MAX_QUANTITY)}`);
      return;
    }
    setError(null);

    try {
      const charge = await add.mutateAsync({
        id: job.id,
        draft: {
          code: chosen.code,
          quantity: count,
          ...(note.trim() === '' ? {} : { note: note.trim() }),
        },
      });

      // Says which happened, and where the money went: they mean different things.
      toast.success(
        `${charge.description} added to job #${String(job.jobNumber)}`,
        whereItWent(charge),
      );
      close();
    } catch (caught) {
      if (isServiceError(caught)) {
        const fieldError =
          caught.fieldErrors.code ?? caught.fieldErrors.quantity ?? caught.fieldErrors.note;
        if (fieldError) {
          setError(fieldError);
          return;
        }
      }
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      title={`Add a charge to job #${String(job.jobNumber)}`}
      description="A charge from the price list. The amount comes from Settings → Pricing → Additional charges."
      footer={
        <>
          <Button variant="outline" onClick={close} className="w-full sm:w-auto">
            Cancel
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={add.isPending || offered.length === 0}
            className="w-full sm:w-auto"
          >
            {add.isPending && <Spinner className="text-current" />}
            Add charge
          </Button>
        </>
      }
    >
      <div className="space-y-4 py-2">
        {error && <Alert variant="destructive" title={error} />}

        {settings.isPending ? (
          <Spinner label="Loading the price list" />
        ) : offered.length === 0 ? (
          <Alert variant="neutral" title="No charges to add">
            Add one under Settings → Pricing → Additional charges first.
          </Alert>
        ) : (
          <>
            <Field id="add-charge-code" label="Charge" required>
              {(aria) => (
                <Select
                  {...aria}
                  value={code}
                  onChange={(event) => {
                    setCode(event.target.value);
                    setError(null);
                  }}
                >
                  <option value="" disabled>
                    Choose a charge…
                  </option>
                  {offered.map((service) => (
                    <option key={service.code} value={service.code}>
                      {service.label}
                      {service.kind === 'fixed'
                        ? ` — ${formatMoney(service.value)}`
                        : ` — ${service.value}% of the job`}
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            {/*
              Only for a fixed charge. A percentage is a share of the whole job
              and has nothing to multiply — a box there would take a number the
              server then ignores.
            */}
            {chosen?.kind === 'fixed' && (
              <div className="sm:max-w-[10rem]">
                <Field
                  id="add-charge-quantity"
                  label="How many"
                  required
                  hint={`Prints as 2 × ${formatMoney(chosen.value)}.`}
                >
                  {(aria) => (
                    <Input
                      {...aria}
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={MAX_QUANTITY}
                      step={1}
                      value={quantity}
                      onChange={(event) => {
                        setQuantity(event.target.value);
                        setError(null);
                      }}
                    />
                  )}
                </Field>
              </div>
            )}

            {chosen?.requiresApproval && (
              <Alert variant="info" title="Needs approval">
                This charge goes to the Approvals queue before it can be invoiced.
              </Alert>
            )}

            <Field
              id="add-charge-note"
              label="Note"
              hint="Optional. Seen by whoever approves it, and on the job."
            >
              {(aria) => (
                <Textarea
                  {...aria}
                  rows={2}
                  maxLength={500}
                  value={note}
                  onChange={(event) => {
                    setNote(event.target.value);
                  }}
                />
              )}
            </Field>
          </>
        )}
      </div>
    </Dialog>
  );
}
