import {
  CHARGE_CODES,
  CHARGE_CODE_LABELS,
  type AdditionalServiceSetting,
  type ChargeCode,
} from '@plastago/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Field,
  Input,
  Select,
  Spinner,
  useToast,
} from '@plastago/ui';
import { CircleDollarSignIcon, PencilIcon, PlusIcon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';
import {
  useCreateAdditionalService,
  useDeleteAdditionalService,
  useUpdateAdditionalService,
} from '@/features/settings/queries';
import { describeError } from '@/lib/error-message';
import { formatMoney } from '@/lib/format';
import { UNBILLED_CHARGE_CODES } from '../unbilled-charges';

/**
 * Settings → Pricing → Additional charges (20 Nov) — the extras on top of a
 * job's price: fuel levy, recycling bags, contamination, out of area.
 *
 * A list, and an Edit popup — the same shape as Freight items — instead of a
 * row of always-open boxes with a Save button each. The internal code is not
 * shown; it is chosen once, from the charge types the system can apply.
 *
 * ── Why editing one is safe ───────────────────────────────────────────────
 * A job's charge is written onto the job when it is raised, at the amount of
 * the day, so a new price changes the NEXT job only. A rate card's own price
 * for a charge (its Charges tab) wins over the standard one here.
 */

/** The rate card's own lines — priced there, never added as an extra. */
const RATE_CARD_LINES: readonly ChargeCode[] = [
  'service-fee',
  'area-charge',
  'weight-charge',
  'hook-bin',
  'freight-item',
];

const AMOUNT = /^\d+(\.\d{1,4})?$/;

function priceText(service: AdditionalServiceSetting): string {
  return service.kind === 'percentage'
    ? `${Number(service.value).toLocaleString('en-AU', { maximumFractionDigits: 4 })}% of the job`
    : formatMoney(service.value);
}

function xeroText(service: AdditionalServiceSetting): string | null {
  const parts = [service.xeroAccountCode, service.xeroItemCode].filter(
    (part): part is string => part !== null && part !== '',
  );
  return parts.length === 0 ? null : parts.join(' · ');
}

export function AdditionalChargesSection({
  services,
}: {
  services: readonly AdditionalServiceSetting[];
}) {
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<AdditionalServiceSetting | null>(null);
  const [deleting, setDeleting] = useState<AdditionalServiceSetting | null>(null);

  const configured = new Set(services.map((service) => service.code));
  const addable = CHARGE_CODES.filter(
    (code) =>
      !configured.has(code) &&
      !RATE_CARD_LINES.includes(code) &&
      !UNBILLED_CHARGE_CODES.includes(code),
  );

  return (
    <>
      <Card>
        <CardHeader className="flex flex-wrap items-start justify-between gap-3">
          <span>
            <CardTitle>Additional charges</CardTitle>
            <CardDescription>
              Extras on top of a job&apos;s price. A new price applies to the next job; invoices
              already raised keep theirs. A rate card can set its own price for any of these.
            </CardDescription>
          </span>
          <Button
            size="sm"
            disabled={addable.length === 0}
            title={addable.length === 0 ? 'Every kind of charge is already on the list' : undefined}
            onClick={() => {
              setAdding(true);
            }}
          >
            <PlusIcon aria-hidden />
            Add charge
          </Button>
        </CardHeader>

        <CardContent>
          {services.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border">
              <EmptyState
                icon={CircleDollarSignIcon}
                title="No additional charges yet"
                description="Add the extras you charge for, such as a fuel levy or recycling bags."
              />
            </div>
          ) : (
            <div className="overflow-hidden rounded-lg border border-border">
              <table className="w-full text-sm">
                <thead className="border-b border-border bg-muted/40 text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">Charge</th>
                    <th className="px-3 py-2 text-right font-medium">Standard price</th>
                    <th className="hidden px-3 py-2 font-medium md:table-cell">Xero</th>
                    <th className="px-3 py-2 text-right font-medium">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {services.map((service) => (
                    <tr
                      key={service.code}
                      className="border-b border-border/60 align-middle last:border-b-0"
                    >
                      <td className="px-3 py-2.5">
                        <span className="font-medium">{service.label}</span>
                        <span className="mt-1 flex flex-wrap gap-1.5">
                          {service.requiresApproval && (
                            <Badge variant="warning">Needs approval</Badge>
                          )}
                          {service.systemGenerated && (
                            <Badge variant="secondary">Added by the system</Badge>
                          )}
                        </span>
                        {/* Xero on its own line where the column is hidden. */}
                        <span className="mt-1 block text-xs text-muted-foreground md:hidden">
                          Xero: {xeroText(service) ?? 'no codes yet'}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 text-right font-medium whitespace-nowrap tabular-nums">
                        {priceText(service)}
                      </td>
                      <td className="hidden px-3 py-2.5 text-xs text-muted-foreground md:table-cell">
                        {xeroText(service) ?? 'No codes yet'}
                      </td>
                      <td className="px-3 py-1.5 text-right whitespace-nowrap">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setEditing(service);
                          }}
                        >
                          <PencilIcon aria-hidden />
                          {/* Icon only on a phone, where the table has no room for the word. */}
                          <span className="sr-only sm:not-sr-only">Edit</span>
                          <span className="sr-only"> {service.label}</span>
                        </Button>
                        {service.deletable && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="ml-1"
                            onClick={() => {
                              setDeleting(service);
                            }}
                          >
                            <Trash2Icon aria-hidden />
                            <span className="sr-only">Delete {service.label}</span>
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {adding && (
        <ChargeDialog
          addable={addable}
          onClose={() => {
            setAdding(false);
          }}
        />
      )}
      {editing && (
        <ChargeDialog
          key={editing.code}
          service={editing}
          addable={addable}
          onClose={() => {
            setEditing(null);
          }}
        />
      )}
      {deleting && (
        <DeleteCharge
          service={deleting}
          onClose={() => {
            setDeleting(null);
          }}
        />
      )}
    </>
  );
}

/** Add a charge, or edit one — the same fields, with the type fixed once it exists. */
function ChargeDialog({
  service,
  addable,
  onClose,
}: {
  service?: AdditionalServiceSetting;
  addable: readonly ChargeCode[];
  onClose: () => void;
}) {
  const toast = useToast();
  const create = useCreateAdditionalService();
  const update = useUpdateAdditionalService();
  const pending = create.isPending || update.isPending;
  const editing = service !== undefined;

  const [code, setCode] = useState<string>(service?.code ?? '');
  const [label, setLabel] = useState(service?.label ?? '');
  const [kind, setKind] = useState<'fixed' | 'percentage'>(service?.kind ?? 'fixed');
  const [value, setValue] = useState(service?.value ?? '');
  const [requiresApproval, setRequiresApproval] = useState(service?.requiresApproval ?? true);
  const [xeroAccountCode, setXeroAccountCode] = useState(service?.xeroAccountCode ?? '');
  const [xeroItemCode, setXeroItemCode] = useState(service?.xeroItemCode ?? '');
  const [error, setError] = useState<string | null>(null);

  const changed =
    !editing ||
    label !== service.label ||
    value !== service.value ||
    requiresApproval !== service.requiresApproval ||
    xeroAccountCode !== (service.xeroAccountCode ?? '') ||
    xeroItemCode !== (service.xeroItemCode ?? '');

  const submit = async () => {
    if (!editing && code === '') return setError('Choose which charge this is');
    if (label.trim() === '') return setError('Give the charge a name — it prints on the invoice');
    if (!AMOUNT.test(value.trim())) {
      return setError(
        kind === 'percentage'
          ? 'The percentage is a number, like 10 or 7.5'
          : 'The price is an amount, like 90.00',
      );
    }
    setError(null);
    const fields = {
      label: label.trim(),
      value: value.trim(),
      requiresApproval,
      xeroAccountCode: xeroAccountCode.trim(),
      xeroItemCode: xeroItemCode.trim(),
    };
    try {
      if (editing) {
        await update.mutateAsync({ code: service.code, patch: fields });
        toast.success(`${fields.label} saved`, 'The next job is charged the new price.');
      } else {
        await create.mutateAsync({ code, kind, ...fields });
        toast.success(`${fields.label} added`);
      }
      onClose();
    } catch (caught) {
      const described = describeError(caught);
      setError(described.detail ? `${described.title}. ${described.detail}` : described.title);
    }
    return undefined;
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={editing ? `Edit ${service.label}` : 'Add charge'}
      description={
        editing
          ? 'A new price applies to the next job. Invoices already raised keep theirs.'
          : 'An extra the office can add to a job, at this standard price.'
      }
      footer={
        <>
          <Button variant="outline" onClick={onClose} className="w-full sm:w-auto">
            Cancel
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={pending || !changed}
            className="w-full sm:w-auto"
          >
            {pending && <Spinner className="text-current" />}
            {editing ? 'Save changes' : 'Add charge'}
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {error && <Alert variant="destructive" title={error} />}

        {!editing && (
          <Field
            id="charge-type"
            label="Which charge"
            required
            hint="The kinds of charge the system can apply. Each can be on the list once."
          >
            {(aria) => (
              <Select
                {...aria}
                value={code}
                onChange={(event) => {
                  setCode(event.target.value);
                  // The name follows the choice, then stays editable.
                  setLabel(CHARGE_CODE_LABELS[event.target.value as ChargeCode] ?? '');
                }}
              >
                <option value="" disabled>
                  Choose a charge…
                </option>
                {addable.map((chargeCode) => (
                  <option key={chargeCode} value={chargeCode}>
                    {CHARGE_CODE_LABELS[chargeCode]}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}

        <Field id="charge-name" label="Name" required hint="As it prints on the invoice line.">
          {(aria) => (
            <Input
              {...aria}
              value={label}
              maxLength={80}
              placeholder="Fuel levy"
              onChange={(event) => {
                setLabel(event.target.value);
              }}
            />
          )}
        </Field>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {editing ? (
            <div className="text-sm">
              <p className="font-medium">How it is charged</p>
              <p className="mt-2 text-muted-foreground">
                {kind === 'percentage' ? 'A percentage of the job' : 'A fixed amount'}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Set when it was added.</p>
            </div>
          ) : (
            <Field
              id="charge-kind"
              label="How it is charged"
              required
              hint="Cannot be changed later."
            >
              {(aria) => (
                <Select
                  {...aria}
                  value={kind}
                  onChange={(event) => {
                    setKind(event.target.value as 'fixed' | 'percentage');
                  }}
                >
                  <option value="fixed">A fixed amount</option>
                  <option value="percentage">A percentage of the job</option>
                </Select>
              )}
            </Field>
          )}
          <Field
            id="charge-value"
            label={kind === 'percentage' ? 'Percentage' : 'Standard price ($)'}
            required
            hint={
              kind === 'percentage'
                ? '10 means ten percent.'
                : 'Ex GST. A rate card can set its own.'
            }
          >
            {(aria) => (
              <Input
                {...aria}
                value={value}
                inputMode="decimal"
                className="font-mono tabular-nums"
                placeholder={kind === 'percentage' ? '10' : '90.00'}
                onChange={(event) => {
                  setValue(event.target.value.replace(/[^\d.]/g, ''));
                }}
              />
            )}
          </Field>
        </div>

        <label className="flex items-start gap-2 text-sm">
          <Checkbox
            checked={requiresApproval}
            className="mt-0.5"
            onChange={() => {
              setRequiresApproval(!requiresApproval);
            }}
          />
          <span>
            Needs approval
            <span className="block text-xs text-muted-foreground">
              The office approves it on the job before it can be invoiced.
            </span>
          </span>
        </label>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field id="charge-xero-account" label="Xero account code" hint="For example 200.">
            {(aria) => (
              <Input
                {...aria}
                value={xeroAccountCode}
                maxLength={10}
                className="font-mono"
                placeholder="200"
                onChange={(event) => {
                  setXeroAccountCode(event.target.value);
                }}
              />
            )}
          </Field>
          <Field
            id="charge-xero-item"
            label="Xero item code"
            hint="Must already exist in your Xero."
          >
            {(aria) => (
              <Input
                {...aria}
                value={xeroItemCode}
                maxLength={30}
                className="font-mono"
                placeholder="FUEL"
                onChange={(event) => {
                  setXeroItemCode(event.target.value);
                }}
              />
            )}
          </Field>
        </div>

        {editing && !service.deletable && (
          <p className="text-xs text-muted-foreground">
            The system uses this charge, so it can&apos;t be deleted. Set its price to 0.00 to stop
            charging for it.
          </p>
        )}
        {!editing && (
          <p className="rounded-lg bg-muted/50 p-3 text-xs text-muted-foreground">
            Adding it here sets its price. The office adds it to a job with{' '}
            <span className="font-medium text-foreground">Add charge</span> on the job page;
            contamination and futile pickups come from the driver&apos;s report.
          </p>
        )}
      </form>
    </Dialog>
  );
}

function DeleteCharge({
  service,
  onClose,
}: {
  service: AdditionalServiceSetting;
  onClose: () => void;
}) {
  const toast = useToast();
  const remove = useDeleteAdditionalService();

  const submit = async () => {
    try {
      await remove.mutateAsync(service.code);
      toast.success(`${service.label} deleted`);
      onClose();
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <ConfirmDialog
      open
      title={`Delete ${service.label}?`}
      description="It stops being offered on jobs. Jobs already charged for it keep their line and amount."
      confirmLabel="Delete charge"
      tone="destructive"
      pending={remove.isPending}
      onCancel={onClose}
      onConfirm={() => void submit()}
    />
  );
}
