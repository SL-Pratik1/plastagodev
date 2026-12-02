import type { Invoice, InvoiceChange, InvoiceLine } from '@plastago/shared';
import {
  Alert,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  Field,
  Input,
  Select,
  Spinner,
  Textarea,
  useToast,
} from '@plastago/ui';
import { useState } from 'react';
import { useJob } from '@/features/jobs/queries';
import { useSettings } from '@/features/settings/queries';
import { describeError } from '@/lib/error-message';
import { formatDateTime, formatMoney } from '@/lib/format';
import { isServiceError } from '@/services/service-error';
import { useAddInvoiceCharge, useChangeInvoiceLine, useRemoveInvoiceLine } from '../queries';

/*
 * Changing an unsent invoice (Matt, 16 Nov: "I need to be able to manually
 * edit invoice pricing or add charges to an invoice").
 *
 * Every change needs a reason, and is kept — the "Changes" list below the
 * lines, and the job's timeline. The server refuses all of it once the
 * invoice is sent: it is with the customer and in Xero.
 */

/** Charges with their own way onto a job — the driver's report. Never added by hand. */
const DRIVER_REPORTED: ReadonlySet<string> = new Set(['contamination', 'futile-pickup']);

/** "2 × $30.00 = $60.00", with a rate's four places when it has them. */
function figures(line: { quantity: number; unitRate: string; amount: string }): string {
  const rate = Number(line.unitRate);
  const shownRate = Number.isInteger(Math.round(rate * 10_000) / 100)
    ? formatMoney(line.unitRate)
    : `$${String(rate)}`;
  return `${line.quantity.toLocaleString('en-AU')} × ${shownRate} = ${formatMoney(line.amount)}`;
}

/** Cents of quantity × price, the way the server works it out — the rate keeps four places. */
function amountOf(quantity: number, price: string): string | null {
  if (!/^\d{1,7}(\.\d{1,4})?$/.test(price.trim()) || !Number.isFinite(quantity) || quantity <= 0) {
    return null;
  }
  const [whole = '0', fraction = ''] = price.trim().split('.');
  const tenThousandths = Number(whole) * 10_000 + Number(fraction.padEnd(4, '0').slice(0, 4));
  const cents = Math.round((tenThousandths * quantity) / 100);
  return (cents / 100).toFixed(2);
}

function reasonProblem(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed.length < 3) return 'Say why — it is kept with the change';
  if (trimmed.length > 300) return 'Keep the reason under 300 characters';
  return null;
}

function serverMessage(caught: unknown): string {
  if (isServiceError(caught)) {
    const first = Object.values(caught.fieldErrors)[0];
    if (first) return first;
  }
  const described = describeError(caught);
  return described.detail ?? described.title;
}

/* ── Change a line ───────────────────────────────────────────────────────── */

export function ChangeLineDialog({
  invoice,
  line,
  open,
  onClose,
}: {
  invoice: Invoice;
  line: InvoiceLine;
  open: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const change = useChangeInvoiceLine();
  const [quantity, setQuantity] = useState(String(line.quantity));
  const [price, setPrice] = useState(line.unitRate);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);

  const newAmount = amountOf(Number(quantity), price);

  const submit = async () => {
    const qty = Number(quantity);
    if (!Number.isFinite(qty) || qty <= 0) return setError('Enter a quantity above 0');
    if (newAmount === null) return setError('Enter a price, e.g. 220.00 or 0.1625');
    const problem = reasonProblem(reason);
    if (problem) return setError(problem);
    setError(null);
    try {
      await change.mutateAsync({
        id: invoice.id,
        lineId: line.id,
        input: { quantity: qty, unitRate: price.trim(), reason: reason.trim() },
      });
      toast.success(
        `${line.description} changed`,
        `Now ${formatMoney(newAmount)} ex GST. The job shows the same.`,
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
      title={`Change “${line.description}”`}
      description={`Was ${figures(line)}. The invoice, its PDF and the job's charge all change together.`}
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
            Save change
          </Button>
        </>
      }
    >
      <div className="space-y-4 py-2">
        {error && <Alert variant="destructive" title={error} />}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field id="line-quantity" label="Quantity" required>
            {(aria) => (
              <Input
                {...aria}
                inputMode="decimal"
                value={quantity}
                onChange={(event) => {
                  setQuantity(event.target.value);
                  setError(null);
                }}
              />
            )}
          </Field>
          <Field id="line-price" label="Price each (ex GST)" required>
            {(aria) => (
              <Input
                {...aria}
                inputMode="decimal"
                value={price}
                onChange={(event) => {
                  setPrice(event.target.value);
                  setError(null);
                }}
              />
            )}
          </Field>
          <div className="flex flex-col justify-end">
            <p className="text-xs text-muted-foreground">New amount</p>
            <p className="text-lg font-semibold tabular-nums">
              {newAmount ? formatMoney(newAmount) : '—'}
            </p>
          </div>
        </div>
        <Field
          id="line-reason"
          label="Why"
          required
          hint="Kept with the change, and on the job's timeline."
        >
          {(aria) => (
            <Textarea
              {...aria}
              rows={2}
              maxLength={300}
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
                setError(null);
              }}
            />
          )}
        </Field>
      </div>
    </Dialog>
  );
}

/* ── Add a charge ────────────────────────────────────────────────────────── */

export function AddInvoiceChargeDialog({
  invoice,
  open,
  onClose,
}: {
  invoice: Invoice;
  open: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const add = useAddInvoiceCharge();
  const settings = useSettings();
  const job = useJob(invoice.jobId ?? undefined);

  const [code, setCode] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [price, setPrice] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);

  // This customer's own prices, where their rate card has them (16 Nov).
  const ownPrices = new Map(
    (
      settings.data?.pricing.rateCards.find((card) => card.id === job.data?.chargeRateCardId)
        ?.servicePrices ?? []
    ).map((entry) => [entry.code, entry.value]),
  );
  const offered = (settings.data?.pricing.additionalServices ?? [])
    .filter(
      (service) =>
        // Any type the office adds by hand and has switched on — its own included (27 Nov).
        service.addable &&
        !service.systemGenerated &&
        !service.requiresApproval &&
        !DRIVER_REPORTED.has(service.code),
    )
    .map((service) => ({ ...service, value: ownPrices.get(service.code) ?? service.value }));
  const chosen = offered.find((service) => service.code === code);
  const percentage = chosen?.kind === 'percentage';
  const qty = percentage ? 1 : Number(quantity);
  const typed = price.trim();
  const preview = chosen
    ? typed !== ''
      ? amountOf(qty, typed)
      : percentage
        ? (Math.round(Number(invoice.subtotalExGst) * Number(chosen.value)) / 100).toFixed(2)
        : amountOf(qty, chosen.value)
    : null;

  const submit = async () => {
    if (!chosen) return setError('Choose a charge');
    if (!Number.isInteger(qty) || qty < 1 || qty > 999)
      return setError('How many? A whole number from 1 to 999');
    if (typed !== '' && amountOf(qty, typed) === null) return setError('Enter a price, e.g. 25.00');
    const problem = reasonProblem(reason);
    if (problem) return setError(problem);
    setError(null);
    try {
      await add.mutateAsync({
        id: invoice.id,
        input: {
          code: chosen.code,
          quantity: qty,
          unitRate: typed === '' ? null : typed,
          reason: reason.trim(),
        },
      });
      toast.success(
        `${chosen.label} added`,
        preview ? `${formatMoney(preview)} ex GST — on this invoice and the job.` : undefined,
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
      title="Add a charge to this invoice"
      description="From the price list, at this customer's price unless you type one. It is added to the job too."
      footer={
        <>
          <Button variant="outline" onClick={onClose} className="w-full sm:w-auto">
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
        ) : (
          <>
            <Field
              id="invoice-charge-code"
              label="Charge"
              required
              hint="Charges that need approval are added on the job, and billed once approved."
            >
              {(aria) => (
                <Select
                  {...aria}
                  value={code}
                  onChange={(event) => {
                    setCode(event.target.value);
                    setPrice('');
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
                        : ` — ${service.value}% of the invoice`}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              {!percentage && (
                <Field id="invoice-charge-quantity" label="How many" required>
                  {(aria) => (
                    <Input
                      {...aria}
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={999}
                      value={quantity}
                      onChange={(event) => {
                        setQuantity(event.target.value);
                        setError(null);
                      }}
                    />
                  )}
                </Field>
              )}
              <Field
                id="invoice-charge-price"
                label={percentage ? 'Amount (ex GST)' : 'Price each (ex GST)'}
                hint="Blank: the customer's price"
              >
                {(aria) => (
                  <Input
                    {...aria}
                    inputMode="decimal"
                    placeholder={chosen && !percentage ? chosen.value : ''}
                    value={price}
                    onChange={(event) => {
                      setPrice(event.target.value);
                      setError(null);
                    }}
                  />
                )}
              </Field>
              <div className="flex flex-col justify-end">
                <p className="text-xs text-muted-foreground">Adds</p>
                <p className="text-lg font-semibold tabular-nums">
                  {preview ? formatMoney(preview) : '—'}
                </p>
              </div>
            </div>
            <Field
              id="invoice-charge-reason"
              label="Why"
              required
              hint="Kept with the change, and on the job's timeline."
            >
              {(aria) => (
                <Textarea
                  {...aria}
                  rows={2}
                  maxLength={300}
                  value={reason}
                  onChange={(event) => {
                    setReason(event.target.value);
                    setError(null);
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

/* ── Take a charge off ───────────────────────────────────────────────────── */

/*
 * Any charge the job card could remove — a driver's approved charge, one the
 * office added — not only one added here (Matthew, 1 Dec: "I can't delete
 * charges… Probably just needs a little bin icon next to it"). The bin only
 * shows where the server allows it (`line.removable`). It is the charge that
 * goes, so the job loses it too.
 */
export function RemoveLineDialog({
  invoice,
  line,
  open,
  onClose,
}: {
  invoice: Invoice;
  line: InvoiceLine;
  open: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const remove = useRemoveInvoiceLine();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    const problem = reasonProblem(reason);
    if (problem) return setError(problem);
    setError(null);
    try {
      await remove.mutateAsync({
        id: invoice.id,
        lineId: line.id,
        input: { reason: reason.trim() },
      });
      toast.success(`${line.description} taken off`, 'Off this invoice and the job.');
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
      title={`Take “${line.description}” off?`}
      description={`${figures(line)} comes off this invoice and off ${
        invoice.jobNumber === null ? 'its job' : `job #${String(invoice.jobNumber)}`
      }.`}
      footer={
        <>
          <Button variant="outline" onClick={onClose} className="w-full sm:w-auto">
            Keep it
          </Button>
          <Button
            variant="destructive"
            onClick={() => void submit()}
            disabled={remove.isPending}
            className="w-full sm:w-auto"
          >
            {remove.isPending && <Spinner className="text-current" />}
            Take it off
          </Button>
        </>
      }
    >
      <div className="space-y-4 py-2">
        {error && <Alert variant="destructive" title={error} />}
        <Field
          id="remove-line-reason"
          label="Why"
          required
          hint="Kept with the change, and on the job's timeline."
        >
          {(aria) => (
            <Textarea
              {...aria}
              rows={2}
              maxLength={300}
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
                setError(null);
              }}
            />
          )}
        </Field>
      </div>
    </Dialog>
  );
}

/* ── The trail ───────────────────────────────────────────────────────────── */

const ACTION_LABELS: Record<InvoiceChange['action'], string> = {
  'line-changed': 'Changed',
  'charge-added': 'Added',
  'line-removed': 'Taken off',
};

/** Every change made to the invoice's lines, newest first — why, who and when. */
export function InvoiceChangesCard({ changes }: { changes: readonly InvoiceChange[] }) {
  if (changes.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Changes</CardTitle>
        <CardDescription>Made before it was sent. Newest first.</CardDescription>
      </CardHeader>
      <CardContent>
        <ol className="space-y-3">
          {changes.map((change) => (
            <li key={change.id} className="border-b border-border pb-3 text-sm last:border-b-0">
              <p className="font-medium">
                {ACTION_LABELS[change.action]} · {change.description}
              </p>
              <p className="text-muted-foreground tabular-nums">
                {change.before && change.after
                  ? `${figures(change.before)} → ${figures(change.after)}`
                  : change.after
                    ? figures(change.after)
                    : change.before
                      ? `was ${figures(change.before)}`
                      : ''}
              </p>
              <p>Why: {change.reason}</p>
              <p className="text-xs text-muted-foreground">
                {change.by} · {formatDateTime(change.at)}
              </p>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  );
}
