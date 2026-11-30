import {
  BUILT_IN_CHARGE_LABELS,
  RESTORABLE_SYSTEM_CHARGE_CODES,
  SYSTEM_CHARGE_TYPES,
  type AdditionalServiceSetting,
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
  Switch,
  cn,
  useToast,
} from '@plastago/ui';
import { CircleDollarSignIcon, LockIcon, PencilIcon, PlusIcon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';
import {
  useCreateAdditionalService,
  useDeleteAdditionalService,
  useSetAdditionalServiceActive,
  useUpdateAdditionalService,
} from '@/features/settings/queries';
import { describeError } from '@/lib/error-message';
import { formatMoney } from '@/lib/format';

/**
 * Settings → Pricing → Additional charges — the extras on top of a job's
 * price: fuel levy, recycling bags, contamination, out of area.
 *
 * ── The office's own list (Matt, 27 Nov) ──────────────────────────────────
 * *"there's nowhere for me to edit those"* — the types used to be a fixed list
 * in the code. Now the office adds its own (a name, a fixed amount or a
 * percentage, Xero codes, whether it needs approval), renames any of them, and
 * switches off the ones it does not use. The built-ins the system raises or
 * prices by itself are locked, and say why. All of it is worked out by the
 * server (`canSwitchOff`, `approvalLocked`, `deletable`, `systemNote`), so this
 * screen never offers what the API would refuse.
 *
 * ── Why editing one is safe ───────────────────────────────────────────────
 * A job's charge is written onto the job when it is raised — its amount AND its
 * name — so a new price or name reaches the NEXT charge only. Jobs and invoices
 * already raised keep theirs. A rate card's own price for a charge (its Charges
 * tab) wins over the standard one here.
 */

const AMOUNT = /^\d+(\.\d{1,4})?$/;

/** A name as the server compares it: case and runs of spaces do not count. */
function nameKey(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-AU');
}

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
  const toast = useToast();
  const setActive = useSetAdditionalServiceActive();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<AdditionalServiceSetting | null>(null);
  const [deleting, setDeleting] = useState<AdditionalServiceSetting | null>(null);
  const [switchingOff, setSwitchingOff] = useState<AdditionalServiceSetting | null>(null);

  /** Built-ins the system needs that are missing from the list — "Add charge" can put them back. */
  const configured = new Set(services.map((service) => service.code));
  const missingBuiltIns = RESTORABLE_SYSTEM_CHARGE_CODES.filter((code) => !configured.has(code));

  const switchOn = async (service: AdditionalServiceSetting) => {
    try {
      await setActive.mutateAsync({ code: service.code, active: true });
      toast.success(`${service.label} switched on`, 'It is offered on Add charge again.');
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  /** On / off for one type — in its own column, or under the name on a phone. */
  const onOffSwitch = (service: AdditionalServiceSetting) => (
    <span
      className="inline-flex"
      title={
        service.canSwitchOff
          ? undefined
          : `Always on — ${service.systemNote ?? 'the system relies on it'}`
      }
    >
      <Switch
        checked={service.active}
        disabled={!service.canSwitchOff || setActive.isPending}
        aria-label={`${service.label} — ${service.active ? 'on, offered on jobs' : 'switched off'}`}
        onCheckedChange={(next) => {
          if (next) void switchOn(service);
          else setSwitchingOff(service);
        }}
      />
    </span>
  );

  return (
    <>
      <Card>
        <CardHeader className="flex flex-wrap items-start justify-between gap-3">
          <span>
            <CardTitle>Additional charges</CardTitle>
            <CardDescription>
              Extras on top of a job&apos;s price. Add your own, rename them, or switch off the ones
              you don&apos;t use. A new price or name applies to the next charge; jobs and invoices
              already raised keep theirs. A rate card can set its own price for any of these.
            </CardDescription>
          </span>
          <Button
            size="sm"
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
                    <th className="hidden px-3 py-2 font-medium sm:table-cell">On</th>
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
                      <td className={cn('px-3 py-2.5', !service.active && 'text-muted-foreground')}>
                        <span className="font-medium">{service.label}</span>
                        <span className="mt-1 flex flex-wrap gap-1.5">
                          {!service.active && <Badge variant="outline">Switched off</Badge>}
                          {service.systemNote !== null && (
                            <Badge variant="secondary" title={service.systemNote}>
                              <LockIcon aria-hidden className="mr-1 size-3" />
                              Built in
                            </Badge>
                          )}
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
                        {/* On a phone the switch sits here: its own column would push Edit off screen. */}
                        <span className="mt-2 flex items-center gap-2 text-xs text-muted-foreground sm:hidden">
                          {onOffSwitch(service)}
                          {service.active ? 'On' : 'Off'}
                        </span>
                      </td>
                      <td
                        className={cn(
                          'px-3 py-2.5 text-right font-medium whitespace-nowrap tabular-nums',
                          !service.active && 'text-muted-foreground',
                        )}
                      >
                        {priceText(service)}
                      </td>
                      <td className="hidden px-3 py-2.5 text-xs text-muted-foreground md:table-cell">
                        {xeroText(service) ?? 'No codes yet'}
                      </td>
                      <td className="hidden px-3 py-2.5 sm:table-cell">{onOffSwitch(service)}</td>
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
          services={services}
          missingBuiltIns={missingBuiltIns}
          onClose={() => {
            setAdding(false);
          }}
        />
      )}
      {editing && (
        <ChargeDialog
          key={editing.code}
          service={editing}
          services={services}
          missingBuiltIns={[]}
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
      {switchingOff && (
        <SwitchOffCharge
          service={switchingOff}
          onClose={() => {
            setSwitchingOff(null);
          }}
        />
      )}
    </>
  );
}

type BuiltInCode = (typeof RESTORABLE_SYSTEM_CHARGE_CODES)[number];

/**
 * Add a charge type, or edit one — the same fields, with how it is charged
 * fixed once it exists.
 *
 * Adding is a new type of the office's own: no code to choose, the server
 * makes one from the name. Only when a built-in the system needs is missing
 * does "What kind" appear, to put that one back.
 */
function ChargeDialog({
  service,
  services,
  missingBuiltIns,
  onClose,
}: {
  service?: AdditionalServiceSetting;
  services: readonly AdditionalServiceSetting[];
  missingBuiltIns: readonly BuiltInCode[];
  onClose: () => void;
}) {
  const toast = useToast();
  const create = useCreateAdditionalService();
  const update = useUpdateAdditionalService();
  const pending = create.isPending || update.isPending;
  const editing = service !== undefined;

  /** '' — a new charge of the office's own; otherwise the built-in being put back. */
  const [builtIn, setBuiltIn] = useState<BuiltInCode | ''>('');
  const [label, setLabel] = useState(service?.label ?? '');
  const [kind, setKind] = useState<'fixed' | 'percentage'>(service?.kind ?? 'fixed');
  const [value, setValue] = useState(service?.value ?? '');
  const [requiresApproval, setRequiresApproval] = useState(service?.requiresApproval ?? false);
  const [xeroAccountCode, setXeroAccountCode] = useState(service?.xeroAccountCode ?? '');
  const [xeroItemCode, setXeroItemCode] = useState(service?.xeroItemCode ?? '');
  const [error, setError] = useState<string | null>(null);

  const restoring = builtIn === '' ? null : SYSTEM_CHARGE_TYPES[builtIn];
  const approvalLocked = editing ? service.approvalLocked : restoring?.alwaysNeedsApproval === true;
  const systemNote = editing ? service.systemNote : (restoring?.note ?? null);

  const changed =
    !editing ||
    label !== service.label ||
    value !== service.value ||
    requiresApproval !== service.requiresApproval ||
    xeroAccountCode !== (service.xeroAccountCode ?? '') ||
    xeroItemCode !== (service.xeroItemCode ?? '');

  // The same rule the server applies, said before the round trip.
  const clash = services.find(
    (other) => other.code !== service?.code && nameKey(other.label) === nameKey(label),
  );

  const submit = async () => {
    if (label.trim() === '') return setError('Give the charge a name — it prints on the invoice');
    if (clash) {
      return setError(
        clash.active
          ? `There's already a charge called "${clash.label}" — use a different name`
          : `There's already a charge called "${clash.label}" — it is switched off. Switch it back on instead of adding it again.`,
      );
    }
    if (!AMOUNT.test(value.trim())) {
      return setError(
        kind === 'percentage'
          ? 'The percentage is a number, like 10 or 7.5'
          : 'The price is an amount, like 90.00',
      );
    }
    if (kind === 'percentage' && Number(value) > 100) {
      return setError('Enter the percentage itself — 10 for ten percent, not 1000');
    }
    setError(null);
    const fields = {
      label: label.trim(),
      value: value.trim(),
      requiresApproval: approvalLocked ? true : requiresApproval,
      xeroAccountCode: xeroAccountCode.trim(),
      xeroItemCode: xeroItemCode.trim(),
    };
    try {
      if (editing) {
        await update.mutateAsync({ code: service.code, patch: fields });
        toast.success(
          `${fields.label} saved`,
          fields.label !== service.label
            ? 'New charges use the new name. Jobs and invoices already raised keep the old one.'
            : 'The next charge is at the new price.',
        );
      } else {
        await create.mutateAsync({
          ...fields,
          kind: restoring ? 'fixed' : kind,
          ...(builtIn === '' ? {} : { code: builtIn }),
        });
        toast.success(`${fields.label} added`, 'The office can add it to a job with Add charge.');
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
          ? 'A new price or name applies to the next charge. Jobs and invoices already raised keep theirs.'
          : 'A charge the office can add to a job, at this standard price.'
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

        {!editing && missingBuiltIns.length > 0 && (
          <Field
            id="charge-type"
            label="What kind of charge"
            hint="A built-in the system needs is missing from the list — you can put it back."
          >
            {(aria) => (
              <Select
                {...aria}
                value={builtIn}
                onChange={(event) => {
                  const next = event.target.value as BuiltInCode | '';
                  setBuiltIn(next);
                  setError(null);
                  if (next !== '') {
                    // The name follows the choice, then stays editable.
                    setLabel(BUILT_IN_CHARGE_LABELS[next]);
                    setKind('fixed');
                    if (SYSTEM_CHARGE_TYPES[next].alwaysNeedsApproval) setRequiresApproval(true);
                  }
                }}
              >
                <option value="">A new charge of my own</option>
                {missingBuiltIns.map((code) => (
                  <option key={code} value={code}>
                    Put back: {BUILT_IN_CHARGE_LABELS[code]}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}

        <Field
          id="charge-name"
          label="Name"
          required
          hint="As it prints on the job, the invoice and in Xero. Each charge has its own name."
        >
          {(aria) => (
            <Input
              {...aria}
              value={label}
              maxLength={80}
              placeholder="Skip hire"
              onChange={(event) => {
                setLabel(event.target.value);
              }}
            />
          )}
        </Field>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {editing || restoring ? (
            <div className="text-sm">
              <p className="font-medium">How it is charged</p>
              <p className="mt-2 text-muted-foreground">
                {kind === 'percentage'
                  ? 'A percentage of the job'
                  : builtIn === 'out-of-area' || service?.code === 'out-of-area'
                    ? 'A fixed amount per km'
                    : 'A fixed amount'}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {editing ? 'Set when it was added.' : 'Fixed for this charge.'}
              </p>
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
                  <option value="fixed">A fixed amount (× how many)</option>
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
                ? '10 means ten percent of the job’s price.'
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
            checked={approvalLocked ? true : requiresApproval}
            disabled={approvalLocked}
            className="mt-0.5"
            onChange={() => {
              setRequiresApproval(!requiresApproval);
            }}
          />
          <span>
            Needs approval
            <span className="block text-xs text-muted-foreground">
              {approvalLocked
                ? 'Always — it is checked in Approvals before it can be invoiced.'
                : 'The office approves it in Approvals before it can be invoiced.'}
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

        {systemNote !== null && (
          <p className="flex items-start gap-2 rounded-lg bg-muted/50 p-3 text-xs text-muted-foreground">
            <LockIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span>
              <span className="font-medium text-foreground">Built in. </span>
              {systemNote} You can rename and reprice it
              {editing && service.canSwitchOff ? ', or switch it off,' : ''} but not delete it.
            </span>
          </p>
        )}
        {editing && systemNote === null && !service.deletable && (
          <p className="text-xs text-muted-foreground">
            It is already on jobs, so it can&apos;t be deleted — switch it off instead. Those jobs
            keep it.
          </p>
        )}
        {!editing && systemNote === null && (
          <p className="rounded-lg bg-muted/50 p-3 text-xs text-muted-foreground">
            The office adds it to a job with{' '}
            <span className="font-medium text-foreground">Add charge</span> on the job page, or on
            an invoice that is still waiting.
          </p>
        )}
      </form>
    </Dialog>
  );
}

/** Switching one off: it stops being offered; nothing already raised changes. */
function SwitchOffCharge({
  service,
  onClose,
}: {
  service: AdditionalServiceSetting;
  onClose: () => void;
}) {
  const toast = useToast();
  const setActive = useSetAdditionalServiceActive();

  const submit = async () => {
    try {
      await setActive.mutateAsync({ code: service.code, active: false });
      toast.success(`${service.label} switched off`, 'Jobs already charged keep it.');
      onClose();
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <ConfirmDialog
      open
      title={`Switch off ${service.label}?`}
      description={
        service.code === 'out-of-area'
          ? 'Bookings outside your zones stop adding it, and it is no longer offered on Add charge. Jobs already charged keep it. You can switch it back on at any time.'
          : 'It is no longer offered on Add charge. Jobs and invoices already charged keep it. You can switch it back on at any time.'
      }
      confirmLabel="Switch off"
      pending={setActive.isPending}
      onCancel={onClose}
      onConfirm={() => void submit()}
    />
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
      description="It comes off the list for good. No job has used it, so nothing else changes."
      confirmLabel="Delete charge"
      tone="destructive"
      pending={remove.isPending}
      onCancel={onClose}
      onConfirm={() => void submit()}
    />
  );
}
