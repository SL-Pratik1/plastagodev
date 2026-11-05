import { zodResolver } from '@hookform/resolvers/zod';
import {
  FREIGHT_ITEM_PRICINGS,
  FREIGHT_ITEM_PRICING_LABELS,
  FreightItemWriteSchema,
  type FreightItem,
  type FreightItemWrite,
} from '@plastago/shared';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ConfirmDialog,
  Dialog,
  ErrorState,
  Field,
  Input,
  Select,
  Skeleton,
  Spinner,
  useToast,
} from '@plastago/ui';
import { ArchiveIcon, PenLineIcon, PlusIcon, RotateCcwIcon } from 'lucide-react';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { describeError } from '@/lib/error-message';
import { isServiceError } from '@/services/service-error';
import {
  useCreateFreightItem,
  useFreightItems,
  useSetFreightItemArchived,
  useUpdateFreightItem,
} from '../queries';

/**
 * Settings → Pricing → Freight items (Matt, 2 Nov: "Rate Card – Ability to add
 * more freight items").
 *
 * Adding an item here is half the job: a set-price item is only offered to a
 * customer once their rate card has a price for it, so the description says
 * where to go next. Items are switched off, never deleted — jobs point at them.
 */
export function FreightItemsSection() {
  const toast = useToast();
  const { data, isPending, isError, error, refetch } = useFreightItems();
  const setArchived = useSetFreightItemArchived();
  const [editing, setEditing] = useState<FreightItem | 'new' | null>(null);
  const [archiving, setArchiving] = useState<FreightItem | null>(null);

  if (isPending) return <Skeleton className="h-48 w-full" />;
  if (isError) {
    const described = describeError(error);
    return (
      <ErrorState
        title={described.title}
        description={described.detail}
        onRetry={() => void refetch()}
      />
    );
  }

  const switchArchived = async (item: FreightItem, archived: boolean) => {
    try {
      await setArchived.mutateAsync({ id: item.id, archived });
      toast.success(archived ? `${item.name} switched off` : `${item.name} switched back on`);
      setArchiving(null);
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle>Freight items</CardTitle>
          <CardDescription>
            What a pickup can collect. A set-price item is offered to a customer once their rate
            card has a price for it — add it under Rate cards with a new schedule.
          </CardDescription>
        </div>
        <Button
          size="sm"
          onClick={() => {
            setEditing('new');
          }}
        >
          <PlusIcon aria-hidden />
          Add freight item
        </Button>
      </CardHeader>

      <CardContent className="p-0">
        <ul className="divide-y divide-border">
          {data.map((item) => (
            <li
              key={item.id}
              className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
            >
              <span className="min-w-0">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{item.name}</span>
                  {item.role !== null && <Badge variant="secondary">Booked by the portal</Badge>}
                  {item.archived && <Badge variant="outline">Switched off</Badge>}
                </span>
                <span className="block text-sm text-muted-foreground">
                  {FREIGHT_ITEM_PRICING_LABELS[item.pricing]}
                </span>
              </span>

              <div className="flex shrink-0 flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setEditing(item);
                  }}
                  aria-label={`Edit ${item.name}`}
                >
                  <PenLineIcon aria-hidden />
                  Edit
                </Button>
                {/* The portal books the two system items, so they always stay on. */}
                {item.role === null &&
                  (item.archived ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={setArchived.isPending}
                      onClick={() => void switchArchived(item, false)}
                      aria-label={`Switch ${item.name} back on`}
                    >
                      <RotateCcwIcon aria-hidden />
                      Switch on
                    </Button>
                  ) : (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setArchiving(item);
                      }}
                      aria-label={`Switch ${item.name} off`}
                    >
                      <ArchiveIcon aria-hidden />
                      Switch off
                    </Button>
                  ))}
              </div>
            </li>
          ))}
        </ul>
      </CardContent>

      {editing !== null && (
        <FreightItemDialog
          item={editing === 'new' ? null : editing}
          onClose={() => {
            setEditing(null);
          }}
        />
      )}

      <ConfirmDialog
        open={archiving !== null}
        onCancel={() => {
          setArchiving(null);
        }}
        onConfirm={() => {
          if (archiving) void switchArchived(archiving, true);
        }}
        title={`Switch off ${archiving?.name ?? 'this item'}?`}
        description="It stops being offered for new jobs. Jobs that already have it keep it, and their invoices do not change. You can switch it back on at any time."
        confirmLabel="Switch off"
        pending={setArchived.isPending}
      />
    </Card>
  );
}

function FreightItemDialog({ item, onClose }: { item: FreightItem | null; onClose: () => void }) {
  const toast = useToast();
  const create = useCreateFreightItem();
  const update = useUpdateFreightItem();
  const system = item !== null && item.role !== null;

  const {
    register,
    handleSubmit,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<FreightItemWrite>({
    resolver: zodResolver(FreightItemWriteSchema),
    defaultValues: { name: item?.name ?? '', pricing: item?.pricing ?? 'set-price' },
    mode: 'onTouched',
  });

  const submit = handleSubmit(async (values) => {
    try {
      const saved = item
        ? await update.mutateAsync({ id: item.id, input: values })
        : await create.mutateAsync(values);
      toast.success(
        item ? `${saved.name} saved` : `${saved.name} added`,
        !item && saved.pricing === 'set-price'
          ? 'Give it a price on each rate card that should offer it.'
          : undefined,
      );
      onClose();
    } catch (caught) {
      if (isServiceError(caught) && Object.keys(caught.fieldErrors).length > 0) {
        for (const [field, message] of Object.entries(caught.fieldErrors)) {
          setError(field as keyof FreightItemWrite, { type: 'server', message });
        }
        return;
      }
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title={item ? `Edit ${item.name}` : 'Add a freight item'}
      description="Renaming changes what Create job and new invoices say. Invoices already raised keep their wording."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={isSubmitting}>
            Cancel
          </Button>
          <Button onClick={() => void submit()} disabled={isSubmitting}>
            {isSubmitting && <Spinner label="Saving" />}
            {item ? 'Save changes' : 'Add freight item'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field id="fi-name" label="Name" required error={errors.name?.message}>
          {(aria) => <Input {...aria} placeholder="Hook bin 20 m³" {...register('name')} />}
        </Field>

        {system ? (
          /*
            Not a disabled select: a disabled control drops out of the form's
            values. The pricing stays what it is, and says why.
          */
          <div className="space-y-1">
            <p className="text-sm font-medium">How it is priced</p>
            <p className="text-sm">{FREIGHT_ITEM_PRICING_LABELS['plasterboard-rate']}</p>
            <p className="text-xs text-muted-foreground">
              The portal books this item from the m² and bags a customer enters, so it always uses
              the plasterboard rate.
            </p>
          </div>
        ) : (
          <Field
            id="fi-pricing"
            label="How it is priced"
            required
            error={errors.pricing?.message}
            hint="A set price is entered per zone on each rate card. The plasterboard rate uses the zone’s m² or fixed weight charge."
          >
            {(aria) => (
              <Select {...aria} {...register('pricing')}>
                {FREIGHT_ITEM_PRICINGS.map((pricing) => (
                  <option key={pricing} value={pricing}>
                    {FREIGHT_ITEM_PRICING_LABELS[pricing]}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}
      </div>
    </Dialog>
  );
}
