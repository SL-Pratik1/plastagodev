import { zodResolver } from '@hookform/resolvers/zod';
import {
  FREIGHT_ITEM_PRICINGS,
  FREIGHT_ITEM_PRICING_LABELS,
  FREIGHT_ITEM_PRICING_NAMES,
  FreightItemWriteSchema,
  type FreightItem,
  type FreightItemWrite,
  type RateCardSummary,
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
  cn,
  useToast,
} from '@plastago/ui';
import {
  ArchiveIcon,
  CheckCircle2Icon,
  PenLineIcon,
  PlusIcon,
  RotateCcwIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { useSearchParams } from 'react-router';
import { useActiveBrands, useBrandLookup, useBrands } from '@/features/brands/queries';
import { todayInSydney } from '@/lib/business-day';
import { describeError } from '@/lib/error-message';
import { isServiceError } from '@/services/service-error';
import { itemCoverage, type ItemCoverage } from '../item-pricing';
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
 * One row per item (20 Nov): how it is priced, its brand and Xero codes, and — for a Single Rate item — how many rate cards offer it, since such
 * an item is only offered where a card gives it a price. On narrower screens
 * the hidden columns are summed up under the name. Items are switched off,
 * never deleted: jobs point at them.
 */
export function FreightItemsSection({ rateCards }: { rateCards: readonly RateCardSummary[] }) {
  const toast = useToast();
  const { data, isPending, isError, error, refetch } = useFreightItems();
  const setArchived = useSetFreightItemArchived();
  const [editing, setEditing] = useState<FreightItem | 'new' | null>(null);
  const [archiving, setArchiving] = useState<FreightItem | null>(null);
  const brands = useBrandLookup();
  const today = todayInSydney();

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
            What a pickup collects. Each item&rsquo;s brand is the one its invoice and recycling
            certificate are issued under. A Single Rate item is offered once a rate card gives it a
            price.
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

      <CardContent>
        <div className="overflow-hidden rounded-lg border border-border">
          <table className="w-full text-sm">
            <thead className="border-b border-border bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Item</th>
                <th className="hidden px-3 py-2 font-medium md:table-cell">Priced</th>
                <th className="hidden px-3 py-2 font-medium lg:table-cell">Brand</th>
                <th className="hidden px-3 py-2 font-medium xl:table-cell">Xero</th>
                <th className="hidden px-3 py-2 font-medium sm:table-cell">Rate cards</th>
                <th className="px-3 py-2 text-right font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {data.map((item) => {
                const coverage = itemCoverage(item, rateCards, today);
                return (
                  <tr
                    key={item.id}
                    className={cn(
                      'border-b border-border/60 align-middle last:border-b-0',
                      item.archived && 'opacity-70',
                    )}
                  >
                    <td className="px-3 py-2.5">
                      <span className="font-medium">{item.name}</span>
                      {(item.role !== null || item.archived) && (
                        <span className="mt-1 flex flex-wrap gap-1.5">
                          {item.role !== null && (
                            <Badge variant="secondary">Used by the portal</Badge>
                          )}
                          {item.archived && <Badge variant="outline">Switched off</Badge>}
                        </span>
                      )}
                      {/* What the hidden columns say, on one line, where they are hidden. */}
                      <span className="mt-1 block text-xs text-muted-foreground xl:hidden">
                        <span className="md:hidden">
                          {FREIGHT_ITEM_PRICING_NAMES[item.pricing]} ·{' '}
                        </span>
                        <span className="lg:hidden">{brands.nameOf(item.brandId)} · </span>
                        Xero: {xeroSummary(item)}
                      </span>
                      <span className="mt-1 block sm:hidden">
                        <CoverageText item={item} coverage={coverage} />
                      </span>
                    </td>
                    <td className="hidden px-3 py-2.5 md:table-cell">
                      {FREIGHT_ITEM_PRICING_NAMES[item.pricing]}
                    </td>
                    <td className="hidden px-3 py-2.5 lg:table-cell">
                      {brands.nameOf(item.brandId)}
                    </td>
                    <td className="hidden px-3 py-2.5 text-xs text-muted-foreground xl:table-cell">
                      {sentenceCase(xeroSummary(item))}
                    </td>
                    <td className="hidden px-3 py-2.5 sm:table-cell">
                      <CoverageText item={item} coverage={coverage} />
                    </td>
                    <td className="px-3 py-1.5 text-right whitespace-nowrap">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setEditing(item);
                        }}
                        aria-label={`Edit ${item.name}`}
                      >
                        <PenLineIcon aria-hidden />
                        <span className="hidden sm:inline">Edit</span>
                      </Button>
                      {/* The portal books the two system items, so they always stay on. */}
                      {item.role === null &&
                        (item.archived ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="ml-1"
                            disabled={setArchived.isPending}
                            onClick={() => void switchArchived(item, false)}
                            aria-label={`Switch ${item.name} back on`}
                          >
                            <RotateCcwIcon aria-hidden />
                            <span className="hidden sm:inline">Switch on</span>
                          </Button>
                        ) : (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="ml-1"
                            onClick={() => {
                              setArchiving(item);
                            }}
                            aria-label={`Switch ${item.name} off`}
                          >
                            <ArchiveIcon aria-hidden />
                            <span className="hidden sm:inline">Switch off</span>
                          </Button>
                        ))}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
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

/**
 * D (20 Nov) — how many rate cards price it. A Multi Rate item is priced on
 * every card by each zone's standard, so it says how many give it their own.
 */
function CoverageText({ item, coverage }: { item: FreightItem; coverage: ItemCoverage }) {
  if (coverage.total === 0) {
    return <span className="text-xs text-muted-foreground">No rate cards yet</span>;
  }
  if (item.pricing === 'plasterboard-rate') {
    return (
      <span className="inline-flex flex-wrap items-center gap-1 text-xs">
        <CheckCircle2Icon aria-hidden className="size-3.5 text-success" />
        On all {coverage.total}
        {coverage.count > 0 && (
          <span className="text-muted-foreground">· own price on {coverage.count}</span>
        )}
      </span>
    );
  }
  if (coverage.count === 0) {
    return (
      <span className="inline-flex items-center gap-1 text-xs font-medium text-warning">
        <TriangleAlertIcon aria-hidden className="size-3.5" />
        Not priced on any card
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-xs">
      {coverage.count === coverage.total && (
        <CheckCircle2Icon aria-hidden className="size-3.5 text-success" />
      )}
      Priced on {coverage.count} of {coverage.total}
    </span>
  );
}

function FreightItemDialog({ item, onClose }: { item: FreightItem | null; onClose: () => void }) {
  const toast = useToast();
  const [, setParams] = useSearchParams();
  const create = useCreateFreightItem();
  const update = useUpdateFreightItem();
  const system = item !== null && item.role !== null;
  const activeBrands = useActiveBrands();
  /*
   * Which brands can be picked: the trading ones — plus the item's own if it
   * has since been archived, so the form opens on what is true rather than
   * silently showing another brand. Saving it refuses an archived one.
   */
  const { data: allBrands } = useBrands();
  const ownBrand = item ? (allBrands ?? []).find((brand) => brand.id === item.brandId) : undefined;
  const brandOptions = ownBrand && !ownBrand.active ? [...activeBrands, ownBrand] : activeBrands;

  const {
    register,
    handleSubmit,
    setError,
    setValue,
    getValues,
    control,
    formState: { errors, isSubmitting },
  } = useForm<FreightItemWrite>({
    resolver: zodResolver(FreightItemWriteSchema),
    defaultValues: {
      name: item?.name ?? '',
      pricing: item?.pricing ?? 'set-price',
      // A new item starts on the business's own brand — the first trading one.
      brandId: item?.brandId ?? activeBrands[0]?.id ?? '',
      xeroAccountCode: item?.xeroAccountCode ?? '',
      xeroItemCode: item?.xeroItemCode ?? '',
      xeroWeightItemCode: item?.xeroWeightItemCode ?? '',
    },
    mode: 'onTouched',
  });

  /*
   * Multi Rate has two item codes — the service charge's and the weight
   * charge's (Matt, 16 Nov). Which certificate a customer gets is chosen on the
   * customer (24 Nov), not here.
   */
  const pricing = useWatch({ control, name: 'pricing' });
  const multiRate = pricing === 'plasterboard-rate';

  // Brands still loading when the dialog opened: start on the first trading one once they arrive.
  const firstBrandId = activeBrands[0]?.id;
  useEffect(() => {
    if (firstBrandId && getValues('brandId') === '') setValue('brandId', firstBrandId);
  }, [firstBrandId, getValues, setValue]);

  const submit = handleSubmit(async (values) => {
    try {
      const saved = item
        ? await update.mutateAsync({ id: item.id, input: values })
        : await create.mutateAsync(values);
      if (!item && saved.pricing === 'set-price') {
        // The next step for a new Single Rate item: a price on the cards that should offer it.
        toast.toast({
          title: `${saved.name} added`,
          description: 'It is offered once a rate card gives it a price.',
          variant: 'success',
          duration: 10000,
          action: {
            label: 'Set its prices',
            onClick: () => {
              setParams((current) => {
                const next = new URLSearchParams(current);
                next.set('tab', 'pricing');
                next.set('section', 'cards');
                return next;
              });
            },
          },
        });
      } else {
        toast.success(item ? `${saved.name} saved` : `${saved.name} added`);
      }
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
              The portal books this item from the m² and bags a customer enters, so it is always
              Multi Rate.
            </p>
          </div>
        ) : (
          <Field
            id="fi-pricing"
            label="How it is priced"
            required
            error={errors.pricing?.message}
            hint="Single Rate: a price per zone on each rate card, times the quantity. Multi Rate: a service charge plus a weight charge — per m², per kg or fixed — in each zone, and an item can have its own on a rate card."
          >
            {(aria) => (
              <Select {...aria} {...register('pricing')}>
                {FREIGHT_ITEM_PRICINGS.map((option) => (
                  <option key={option} value={option}>
                    {FREIGHT_ITEM_PRICING_LABELS[option]}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}

        {/*
          Matt, 6 Nov: *"it's the product that's getting sold — it is defining
          what the brand is, not the customer."* Bricks → BrickGo, whoever books.
        */}
        <Field
          id="fi-brand"
          label="Brand"
          required
          error={errors.brandId?.message}
          hint="Its invoice and recycling certificate are issued under this brand — logo, prefix, bank details and wording. Jobs already booked keep the brand they were booked under."
        >
          {(aria) => (
            <Select {...aria} {...register('brandId')}>
              {brandOptions.map((brand) => (
                <option key={brand.id} value={brand.id}>
                  {brand.active ? brand.name : `${brand.name} (archived)`}
                </option>
              ))}
            </Select>
          )}
        </Field>

        {/* Matt, 16 Nov: "Xero ledger account" and "Xero Item Code". */}
        <div className="space-y-3 rounded-lg border border-border p-3">
          <p className="text-sm font-medium">Xero</p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field
              id="fi-xero-account"
              label="Account code"
              hint="The ledger, e.g. 200"
              error={errors.xeroAccountCode?.message}
            >
              {(aria) => <Input {...aria} placeholder="200" {...register('xeroAccountCode')} />}
            </Field>
            <Field
              id="fi-xero-item"
              label={multiRate ? 'Service charge item code' : 'Item code'}
              error={errors.xeroItemCode?.message}
            >
              {(aria) => <Input {...aria} {...register('xeroItemCode')} />}
            </Field>
            {multiRate && (
              <Field
                id="fi-xero-weight-item"
                label="Weight charge item code"
                error={errors.xeroWeightItemCode?.message}
              >
                {(aria) => <Input {...aria} {...register('xeroWeightItemCode')} />}
              </Field>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            Each invoice line for this item is sent to Xero with these. Blank: sent without one. An
            item code must already exist in Xero.
          </p>
        </div>
      </div>
    </Dialog>
  );
}

/** "200 · HB10", "200 · PG-SVC / PG-WGT", or "no codes yet" (16 Nov). */
function xeroSummary(item: FreightItem): string {
  const items = [item.xeroItemCode, item.xeroWeightItemCode].filter(Boolean).join(' / ');
  const parts = [item.xeroAccountCode, items].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : 'no codes yet';
}

/** "no codes yet" → "No codes yet" where it starts a cell. */
function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
