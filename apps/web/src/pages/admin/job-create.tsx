import { zodResolver } from '@hookform/resolvers/zod';
import {
  hasAtMostTwoDecimals,
  MAX_ITEM_QUANTITY,
  pickupName,
  SiteContactEmailSchema,
  SiteContactMobileSchema,
  type JobDraft,
  type Place,
  type PricePreview,
} from '@plastago/shared';
import {
  Alert,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DatePicker,
  Field,
  Input,
  Select,
  Skeleton,
  Spinner,
  Textarea,
  useToast,
} from '@plastago/ui';
import { CircleDollarSignIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { Link, useNavigate } from 'react-router';
import * as z from 'zod';
import { AddressAutocomplete } from '@/components/address-autocomplete';
import { PageHeader } from '@/components/page-header';
import { PlacePicker } from '@/components/place-picker';
import { SearchableSelect } from '@/components/searchable-select';
import { useCustomer } from '@/features/customers/queries';
import { useActiveFreightItems } from '@/features/freight-items/queries';
import { useSettings } from '@/features/settings/queries';
import { useAccountOptions } from '@/features/lookups/queries';
import {
  useBookablePurchaseOrders,
  useCreateJob,
  useJobPricePreview,
  useUnofferedItems,
} from '@/features/jobs/queries';
import { todayInSydney } from '@/lib/business-day';
import { describeError } from '@/lib/error-message';
import { formatMoney } from '@/lib/format';
import { isServiceError } from '@/services/service-error';
import { useDebouncedValue } from '@/lib/use-debounced-value';
import { OutOfAreaNotice } from '@/features/jobs/components/out-of-area-notice';

/**
 * Create a job (M2.1) — their #1 daily screen.
 *
 * ── What makes this better than what they have ─────────────────────────────
 * Today this is 17 fields with the account name typed by hand. Here:
 *
 *  • **Account and site are pickers, not free text.** Free text is exactly why
 *    leads arrive disguised as jobs and why the office has to work out who a
 *    booking belongs to.
 *  • **The site list is scoped to the chosen account** and grouped by suburb, so
 *    picking is recognition rather than recall.
 *  • **The price is shown before saving** — "$356.80 ex GST — Sydney zone, $220
 *    service + 855 m² × $0.16". TransVirtual cannot do this, and it is what lets
 *    the office quote on the phone.
 *
 * ⚠️ The estimate is resolved by the service, never computed here. Pricing is an
 * effective-dated three-dimensional lookup that has to match TransVirtual to the
 * cent; a second implementation in the browser would be a second thing to keep
 * correct, and the wrong one would be invisible until an invoice bounced.
 */
const FormSchema = z.object({
  accountId: z.string().min(1, 'Choose the account being invoiced'),
  /*
   * ── The address, typed on the job (Matt, 0:29) ─────────────────────
   * No site name: it is built from the lot and street (`pickupName`) —
   * Matt, 21 Oct: *"They're named whatever the address is."*
   */
  lotNumber: z.string().trim().max(30, 'A lot number is at most 30 characters'),
  addressLine: z
    .string()
    .trim()
    .min(1, 'Enter the street address')
    .max(160, 'Keep the address under 160 characters'),
  /** Picked, not typed — carries the zone that prices the job and the map pin. */
  placeId: z.string().min(1, 'Choose the suburb from the list'),
  builderName: z.string().trim().max(120, 'Keep the builder name under 120 characters'),
  accessNotes: z.string().trim().max(1000, 'Keep access notes under 1000 characters'),
  // No gate hours or induction here (Matt, 7 Dec): induction is the customer's setting.
  craneAvailable: z.boolean(),
  siteContactName: z.string().trim().max(80, 'Keep the contact name under 80 characters'),
  // The same rules the server and the portal apply — this form once saved
  // "12345" and "not-an-email" as the contact a driver rings from site.
  siteContactMobile: SiteContactMobileSchema,
  siteContactEmail: SiteContactEmailSchema,
  poNumber: z.string().trim().max(60, 'A PO or job reference is at most 60 characters'),
  /**
   * M2.12 — the confirmed purchase order this pickup fulfils.
   *
   * Empty string rather than null, because that is what an unselected `<select>`
   * gives us. Mapped to null on submit — the contract is nullable, and "" is not
   * an ObjectId.
   */
  purchaseOrderId: z.string(),
  readyDate: z.string().min(1, 'Enter the date the customer says it will be ready'),
  serviceLevel: z.enum(['standard', 'urgent']),
  // A reference into the freight items (Matt, 2 Nov) — '' until the list loads.
  freightItemId: z.string().min(1, 'Choose what is being collected'),
  /*
   * How many of a set-price item — two hook bins (Matt, 6 Nov). Shown in
   * place of the m² for those items only; always 1 for plasterboard.
   */
  itemQuantity: z.coerce
    .number({ error: 'Enter how many' })
    .int('Use a whole number, e.g. 2')
    .min(1, 'At least 1')
    .max(
      MAX_ITEM_QUANTITY,
      `At most ${String(MAX_ITEM_QUANTITY)} on one pickup — check the figure`,
    ),
  /*
   * Exact, to the hundredth — Matt, 21 Oct: *"if we expect 972.62"*. Whether
   * it is required depends on the customer's rate card; see `areaRequired`.
   */
  expectedAreaM2: z.coerce
    .number()
    .min(0, 'Square metres cannot be negative')
    .max(100000, 'That looks too large — check the figure')
    .refine(hasAtMostTwoDecimals, 'At most two decimal places, e.g. 972.62'),
  /** Asked where the item is charged per kg (Matt, 16 Nov) — see `weightPriced`. */
  expectedWeightKg: z.coerce
    .number()
    .min(0, 'The kg cannot be negative')
    .max(1_000_000, 'That looks too large — check the figure')
    .refine(hasAtMostTwoDecimals, 'At most two decimal places'),
  bagCount: z.coerce
    .number()
    .int('Whole bags only')
    .min(0, 'Bags cannot be negative')
    .max(200, 'That looks too many — check the figure'),
  notes: z.string().trim().max(2000, 'Keep notes under 2000 characters'),
});

type FormValues = z.input<typeof FormSchema>;

export function AdminJobCreatePage() {
  const navigate = useNavigate();
  const toast = useToast();
  const accounts = useAccountOptions();
  const createJob = useCreateJob();

  const {
    register,
    handleSubmit,
    control,
    setError,
    setValue,
    getValues,
    formState: { errors, isSubmitting },
  } = useForm<FormValues>({
    resolver: zodResolver(FormSchema),
    defaultValues: {
      accountId: '',
      lotNumber: '',
      addressLine: '',
      placeId: '',
      builderName: '',
      accessNotes: '',
      craneAvailable: false,
      siteContactName: '',
      siteContactMobile: '',
      siteContactEmail: '',
      poNumber: '',
      purchaseOrderId: '',
      readyDate: todayInSydney(),
      serviceLevel: 'standard',
      freightItemId: '',
      itemQuantity: 1,
      expectedAreaM2: 0,
      expectedWeightKg: 0,
      bagCount: 0,
      notes: '',
    },
    mode: 'onTouched',
  });

  const accountId = useWatch({ control, name: 'accountId' });
  const placeId = useWatch({ control, name: 'placeId' });
  /*
   * The chosen suburb, held beside the form.
   *
   * The form field stores the id — that is what the service resolves, and what
   * a caller cannot tamper with to change the zone. This holds the whole
   * `Place` so the picker can show the label and the zone back.
   */
  const [place, setPlace] = useState<Place | null>(null);
  /** A picked address in a suburb we do not service — said beside the suburb. */
  const [unservicedSuburb, setUnservicedSuburb] = useState<string | null>(null);
  /** The picked address is outside every zone (Matt, 7 Dec) — said beside the suburb. */
  const [outsideArea, setOutsideArea] = useState(false);
  const expectedAreaM2 = useWatch({ control, name: 'expectedAreaM2' });
  const expectedWeightKg = useWatch({ control, name: 'expectedWeightKg' });
  const bagCount = useWatch({ control, name: 'bagCount' });
  const purchaseOrderId = useWatch({ control, name: 'purchaseOrderId' });
  /*
   * The street, once typing pauses (25 Nov): it decides whether the pickup is
   * out of area, and each new street is a Google lookup on the server.
   */
  const typedAddress = useWatch({ control, name: 'addressLine' });
  const quoteAddress = useDebouncedValue((typedAddress ?? '').trim(), 700);

  /*
   * M2.12 — the orders this account has on file.
   *
   * Fetched per account rather than filtered client-side: an account can
   * accumulate hundreds of orders over a year, and only its own are ever
   * relevant.
   */
  const purchaseOrders = useBookablePurchaseOrders(accountId || undefined);

  const chosenOrder = purchaseOrders.data?.find((order) => order.id === purchaseOrderId) ?? null;

  /*
   * ⚠️ The order OWNS the area, the bags and the PO number.
   *
   * The server resolves all three from the stored record and ignores whatever
   * the form sends (see `JobDraftSchema`). Locking the inputs is what makes
   * that visible — an editable box whose value is silently discarded is worse
   * than no box at all.
   */
  const lockedToOrder = chosenOrder !== null;

  /*
   * The bag price this customer pays (Matt, 16 Nov): their rate card's own
   * price where it has one, the standard price otherwise. The estimate is
   * priced by the server the same way; this is only the hint under the box.
   */
  const customer = useCustomer(accountId || undefined);
  const settings = useSettings();
  const bagPrice = (() => {
    const standard = settings.data?.pricing.additionalServices.find(
      (service) => service.code === 'recycling-bags',
    )?.value;
    const own = settings.data?.pricing.rateCards
      .find((card) => card.id === customer.data?.rateCardId)
      ?.servicePrices.find((price) => price.code === 'recycling-bags')?.value;
    const price = own ?? standard;
    return price ? formatMoney(price) : null;
  })();
  const readyDate = useWatch({ control, name: 'readyDate' });
  const serviceLevel = useWatch({ control, name: 'serviceLevel' });
  const freightItemId = useWatch({ control, name: 'freightItemId' });

  /*
   * Bagged plasterboard to start with, as the form always opened — once the
   * list has loaded, and only while nothing is chosen.
   */
  const freightItems = useActiveFreightItems();
  const baggedItemId = freightItems.find((item) => item.role === 'bagged')?.id;
  useEffect(() => {
    if (freightItemId === '' && baggedItemId) setValue('freightItemId', baggedItemId);
  }, [freightItemId, baggedItemId, setValue]);

  /*
   * A set-price item — a hook bin — is counted, not measured (Matt, 6 Nov):
   * the form asks "how many" in place of the m². Anything else is one, which
   * is also what the server insists on, so switching away resets the count.
   */
  const chosenItem = freightItems.find((item) => item.id === freightItemId) ?? null;
  const setPriceItem = chosenItem?.pricing === 'set-price';

  /*
   * Only what can be booked (23 Nov): once the customer and the suburb are
   * known, a Single Rate item their rate card has no price for in that zone is
   * left out — asked of the server, which reads the same rate the estimate
   * prices on. The item already chosen stays, so a choice is never swapped
   * behind somebody's back; the estimate then says it is not on the card.
   */
  const unoffered = useUnofferedItems(accountId, placeId, readyDate || todayInSydney());
  const unofferedIds = new Set(unoffered.data?.freightItemIds ?? []);
  const bookableItems = freightItems.filter(
    (item) => !unofferedIds.has(item.id) || item.id === freightItemId,
  );
  const leftOut = freightItems.filter(
    (item) => unofferedIds.has(item.id) && item.id !== freightItemId,
  );
  const itemQuantity = useWatch({ control, name: 'itemQuantity' });
  useEffect(() => {
    if (!setPriceItem) setValue('itemQuantity', 1, { shouldValidate: true });
  }, [setPriceItem, setValue]);
  /*
   * The count the estimate is priced on. A box mid-edit — "", "0", "51",
   * "1.5" — is not a count: the estimate waits for a real one rather than
   * asking the server a question it will refuse, or quietly pricing one bin.
   */
  const typedQuantity = Number(itemQuantity);
  const quantityToSend = !setPriceItem
    ? 1
    : Number.isInteger(typedQuantity) && typedQuantity >= 1 && typedQuantity <= MAX_ITEM_QUANTITY
      ? typedQuantity
      : null;

  /**
   * The draft handed to the pricing service.
   *
   * Memoised so the query key is stable — without it every render is a new
   * object and the preview refetches continuously.
   */
  const priceDraft = useMemo<JobDraft | null>(() => {
    // The suburb carries the zone, and the zone is the price. No suburb, no quote.
    if (!accountId || !placeId || !freightItemId || quantityToSend === null) return null;
    return {
      accountId,
      // Only the fields that move the figure are real; the rest are
      // placeholders so the draft satisfies the contract without re-pricing
      // every time somebody types an access note.
      siteName: 'quote',
      lotNumber: '',
      // Real when typed — it decides out of area (25 Nov). The server reads
      // "quote" as "no street yet" and uses the suburb.
      addressLine: quoteAddress || 'quote',
      placeId,
      builderName: '',
      accessNotes: '',
      gateHours: '',
      inductionRequired: false,
      craneAvailable: false,
      siteContactName: '',
      siteContactMobile: '',
      siteContactEmail: '',
      poNumber: '',
      // Real, not a placeholder: the order supplies the area, so a quote
      // that omitted it would be the wrong number.
      purchaseOrderId: purchaseOrderId || null,
      readyDate: readyDate || todayInSydney(),
      serviceLevel,
      freightItemId,
      itemQuantity: quantityToSend,
      // A set-price item is counted, not measured — no m² goes with it.
      expectedAreaM2: setPriceItem ? 0 : Number(expectedAreaM2) || 0,
      // Sent whenever typed; the estimate says whether it prices the job (16 Nov).
      expectedWeightKg: Number(expectedWeightKg) > 0 ? Number(expectedWeightKg) : null,
      bagCount: Number(bagCount) || 0,
      notes: '',
    };
  }, [
    expectedWeightKg,
    accountId,
    placeId,
    quoteAddress,
    readyDate,
    serviceLevel,
    freightItemId,
    quantityToSend,
    setPriceItem,
    expectedAreaM2,
    bagCount,
    purchaseOrderId,
  ]);

  const preview = useJobPricePreview(priceDraft);

  /*
   * Whether this pickup is charged per m², as the rate engine priced it for
   * this account, suburb, freight item and date. A fixed weight charge or a
   * hook bin does not need the area, so it is optional there; a purchase order
   * supplies its own.
   *
   * Remembered per (account, suburb, freight item, date, order) so typing the
   * bags — which re-asks for a price — does not flip the box's hint and
   * required mark while the new estimate loads. Updated during render, not in
   * an effect, so a stale answer is never painted.
   */
  const basisKey = [accountId, placeId, freightItemId, readyDate, purchaseOrderId].join('|');
  const [lastBasis, setLastBasis] = useState<{
    key: string;
    areaPriced: boolean;
    weightPriced: boolean;
  } | null>(null);
  if (
    preview.data &&
    (lastBasis?.key !== basisKey ||
      lastBasis.areaPriced !== preview.data.areaPriced ||
      lastBasis.weightPriced !== preview.data.weightPriced)
  ) {
    setLastBasis({
      key: basisKey,
      areaPriced: preview.data.areaPriced,
      weightPriced: preview.data.weightPriced,
    });
  }
  const areaPriced =
    preview.data?.areaPriced ?? (lastBasis?.key === basisKey ? lastBasis.areaPriced : undefined);
  // Charged per kg (Matt, 16 Nov): "m2 or kg is entered depending on what that Freight Item calls for".
  const weightPriced =
    preview.data?.weightPriced ??
    (lastBasis?.key === basisKey ? lastBasis.weightPriced : undefined);

  const areaRequired = !lockedToOrder && areaPriced === true;
  /*
   * Fixed price (a fixed weight charge or a hook bin): the m² is still asked,
   * as optional — kept on the job for the record, never used for the price
   * (23 Oct). Only an estimate that has said so counts as fixed.
   */
  const fixedPrice = areaPriced === false && weightPriced !== true;

  const customerName = (
    accounts.data?.find((option) => option.value === accountId)?.label ?? 'This customer'
  ).replace(/\s*\([A-Z]{3}\d{3}\)$/, '');

  const lotNumber = useWatch({ control, name: 'lotNumber' });
  const addressLine = useWatch({ control, name: 'addressLine' });
  const builtName = pickupName(lotNumber ?? '', addressLine ?? '');

  /** How far the estimate runs past the chosen order's value, in dollars — or null. */
  const overOrderBy = useMemo(() => {
    if (!preview.data || !chosenOrder?.amountExGst) return null;
    const estimate = Number(preview.data.subtotalExGst);
    const ordered = Number(chosenOrder.amountExGst);
    if (!Number.isFinite(estimate) || !Number.isFinite(ordered) || estimate <= ordered) return null;
    return (estimate - ordered).toFixed(2);
  }, [preview.data, chosenOrder]);

  /*
   * ⚠️ Show the ORDER's figures in the locked boxes, and bring its site across.
   *
   * The locked m² and bag boxes kept the form's default 0, with the order's
   * value only as a placeholder behind it — so the office read "0 m²" directly
   * under "priced on 823.41 m²". And the lot, street and supervisor the reviewer
   * had just checked on the order were retyped here by hand. The site fields
   * are filled only where empty: nothing somebody typed is overwritten.
   */
  useEffect(() => {
    if (!chosenOrder) return;

    setValue('expectedAreaM2', chosenOrder.expectedAreaM2 ?? 0);
    setValue('bagCount', chosenOrder.bagAllowance ?? 0);
    setValue('poNumber', chosenOrder.poNumber);

    const current = getValues();
    const fill = (
      name: 'lotNumber' | 'addressLine' | 'siteContactName' | 'siteContactMobile',
      value: string | null,
    ) => {
      if (value && !current[name]) setValue(name, value, { shouldValidate: true });
    };

    // The pickup's name follows from these two — see `pickupName`.
    fill('lotNumber', chosenOrder.lotNumber);
    fill('addressLine', chosenOrder.addressLine);
    fill('siteContactName', chosenOrder.siteSupervisorName);
    fill('siteContactMobile', chosenOrder.siteSupervisorMobile);
  }, [chosenOrder, getValues, setValue]);

  const onSubmit = async (values: FormValues) => {
    // Exact m² from every customer not on a fixed price (Matt, 21 Oct). The
    // server holds the same rule; this just says it at the field first.
    if (areaRequired && !(Number(values.expectedAreaM2) > 0)) {
      setError('expectedAreaM2', {
        type: 'required',
        message: 'Enter the exact square metres, e.g. 972.62 — this pickup is charged per m²',
      });
      return;
    }
    if (weightPriced === true && !(Number(values.expectedWeightKg) > 0)) {
      setError('expectedWeightKg', {
        type: 'required',
        message: 'Enter the kg — this pickup is charged per kg',
      });
      return;
    }

    const draft: JobDraft = {
      ...values,
      siteName: pickupName(values.lotNumber, values.addressLine),
      // Matt, 21 Oct: *"There will never be a crane on site."*
      craneAvailable: false,
      /*
       * Off the form (Matt, 7 Dec). Gate hours stays in the contract for older
       * clients; induction comes from the CUSTOMER's setting, whatever is sent.
       */
      gateHours: '',
      inductionRequired: false,
      // '' is what an unselected <select> gives; the contract wants null.
      purchaseOrderId: values.purchaseOrderId || null,
      // Counted for a set-price item; one of anything else (6 Nov).
      itemQuantity: setPriceItem ? Number(values.itemQuantity) : 1,
      /*
       * Sent even when an order is chosen, and deliberately ignored by the
       * server in that case. Stripping them here would make the contract
       * conditional on a client decision — the server decides which source
       * wins, and it is the only place that can.
       *
       * A set-price item asks no m² at all, so none is sent with it.
       */
      expectedAreaM2: setPriceItem ? 0 : Number(values.expectedAreaM2),
      expectedWeightKg:
        Number(values.expectedWeightKg) > 0 ? Number(values.expectedWeightKg) : null,
      bagCount: Number(values.bagCount),
    };

    try {
      const created = await createJob.mutateAsync(draft);
      toast.success(
        `Job #${String(created.jobNumber)} created`,
        `${created.accountName} · ${created.siteName}. It is now unallocated on the board.`,
      );
      await navigate(`/admin/jobs/${created.id}`);
    } catch (caught) {
      if (isServiceError(caught) && Object.keys(caught.fieldErrors).length > 0) {
        for (const [field, message] of Object.entries(caught.fieldErrors)) {
          setError(field as keyof FormValues, { type: 'server', message });
        }
        return;
      }
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Create job"
        breadcrumbs={[{ label: 'Jobs', to: '/admin/jobs' }]}
        description="Raise a pickup on behalf of a customer. The estimate updates as you type."
      />

      {/*
        A job is raised ON BEHALF OF an account, so with none on the system this
        form cannot be completed — the Account field is required and its only
        options are accounts.

        ── Why an Alert and not a toast ──────────────────────────────────
        The Alert component's own note puts it well: an alert is about the
        content on screen and stays until the situation changes, a toast
        confirms something and leaves. This is a standing condition, not an
        event. A message that vanishes after three seconds would leave someone
        staring at an empty dropdown with no idea why.

        Only once the query has RESOLVED. Rendering it while accounts are still
        loading tells a fully-configured office it has no customers, which is a
        worse lie than saying nothing.
      */}
      {accounts.isSuccess && (accounts.data ?? []).length === 0 && (
        <Alert variant="warning" title="No customers yet">
          A job is raised against a customer account, and there are none on the system. Add the
          first customer and this form is ready to use.{' '}
          <Link to="/admin/customers" className="font-medium underline underline-offset-4">
            Go to Customers
          </Link>
        </Alert>
      )}

      <form onSubmit={(event) => void handleSubmit(onSubmit)(event)} noValidate>
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <div className="space-y-4 lg:col-span-2">
            <Card>
              <CardHeader>
                <CardTitle>Who and where</CardTitle>
              </CardHeader>
              <CardContent className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {/* Matt, 16 Nov: searchable by the customer's name or code. */}
                <Controller
                  control={control}
                  name="accountId"
                  render={({ field }) => (
                    <Field
                      id="job-account"
                      label="Account"
                      required
                      error={errors.accountId?.message}
                      hint="The party being invoiced. Type a name or a customer code."
                    >
                      {(aria) => (
                        <SearchableSelect
                          {...aria}
                          name={field.name}
                          value={field.value}
                          onChange={field.onChange}
                          onBlur={field.onBlur}
                          options={accounts.data ?? []}
                          placeholder={
                            accounts.isPending ? 'Loading customers…' : 'Search by name or code'
                          }
                          noMatchText="No customer matches"
                        />
                      )}
                    </Field>
                  )}
                />

                {/*
                  The address, typed on the job — no site to pick from.
                  Matt, 0:29: *"the job should just have the site on it as part
                  of the details for the job."* Its name is built from the lot
                  and street below (21 Oct), so there is no name box.
                */}
                <Field id="job-lot" label="Lot number" error={errors.lotNumber?.message}>
                  {(aria) => <Input {...aria} placeholder="214" {...register('lotNumber')} />}
                </Field>

                {/*
                  Google suggestions (Matt, 2 Nov). Picking one fills the street
                  and picks the serviced suburb below; typing still works.
                */}
                <Controller
                  control={control}
                  name="addressLine"
                  render={({ field }) => (
                    <Field
                      id="job-address"
                      label="Street address"
                      required
                      error={errors.addressLine?.message}
                    >
                      {(aria) => (
                        <AddressAutocomplete
                          {...aria}
                          name={field.name}
                          value={field.value}
                          onChange={field.onChange}
                          onBlur={field.onBlur}
                          placeholder="46 Allambie Circuit"
                          forBooking
                          onPick={(address) => {
                            setValue('addressLine', address.addressLine, { shouldValidate: true });
                            setPlace(address.place);
                            setValue('placeId', address.place?.id ?? '', { shouldValidate: true });
                            setUnservicedSuburb(
                              address.place ? null : `${address.suburb} ${address.postcode}`.trim(),
                            );
                            setOutsideArea(address.place !== null && address.outOfArea);
                          }}
                        />
                      )}
                    </Field>
                  )}
                />

                <p className="text-sm text-muted-foreground sm:col-span-2" aria-live="polite">
                  {builtName === '' ? (
                    'The pickup is named from its lot and street address.'
                  ) : (
                    <>
                      This pickup will be called{' '}
                      <span className="font-medium text-foreground">{builtName}</span>
                    </>
                  )}
                </p>

                {/*
                  Picked, not typed: the suburb carries the zone that prices the
                  job (M6.3) and the pin the board plots. Matt asked for the
                  type-ahead at 7:25; this is also what replaces the site's
                  stored zone.
                */}
                <Controller
                  control={control}
                  name="placeId"
                  render={({ field }) => (
                    <Field
                      id="job-place"
                      label="Suburb"
                      required
                      error={errors.placeId?.message}
                      hint={
                        unservicedSuburb !== null && !place
                          ? unservicedSuburb === ''
                            ? 'We could not tell the suburb from that address — choose it from the list.'
                            : `That address is in ${unservicedSuburb}, which is not a suburb we can book — choose another, or add it (or put it back, if it was removed) under Settings → Pricing → Zones & suburbs.`
                          : place?.addedFromBooking
                            ? `${place.label} was not one of our suburbs, so it was added under ${place.zoneLabel}${outsideArea ? ' and this pickup is out of area — the estimate shows the charge' : ''}. Check it under Settings → Pricing → Zones & suburbs.`
                            : outsideArea && place
                              ? 'This address is outside every zone — the estimate shows the out-of-area charge.'
                              : chosenOrder?.suburb && !place
                                ? `The order says ${chosenOrder.suburb} — pick it from the list. It decides the zone, and the zone decides the rate.`
                                : 'Decides the zone, and the zone decides the rate.'
                      }
                    >
                      {(aria) => (
                        <PlacePicker
                          {...aria}
                          value={place}
                          onChange={(next) => {
                            setPlace(next);
                            setUnservicedSuburb(null);
                            // A DIFFERENT suburb picked by hand: the address no longer decides it.
                            if (next?.id !== place?.id) setOutsideArea(false);
                            field.onChange(next?.id ?? '');
                          }}
                        />
                      )}
                    </Field>
                  )}
                />

                <Field id="job-builder" label="Builder" error={errors.builderName?.message}>
                  {(aria) => (
                    <Input {...aria} placeholder="GJ Gardner" {...register('builderName')} />
                  )}
                </Field>

                {/*
                  One field, not two.
                  Matt, 9:08: *"they are one and the same, we don't need both of
                  them."* Kept under the PO name because that is what prints on
                  the invoice (9:56).
                */}
                {/*
                  M2.12 — the confirmed purchase orders on this account.
                  Choosing one supplies the area, the bag allowance and the PO
                  number from the document PlastaGo already holds, instead of
                  asking somebody to retype figures off a PDF.
                */}
                <Field
                  id="job-purchase-order"
                  label="Purchase order"
                  error={errors.purchaseOrderId?.message}
                  hint={
                    accountId === ''
                      ? 'Choose an account first.'
                      : purchaseOrders.isPending
                        ? 'Loading orders…'
                        : (purchaseOrders.data?.length ?? 0) === 0
                          ? 'No purchase orders on file for this account.'
                          : 'Supplies the m², the bag allowance and the PO number.'
                  }
                >
                  {(aria) => (
                    <Select
                      {...aria}
                      {...register('purchaseOrderId')}
                      disabled={accountId === '' || purchaseOrders.isPending}
                    >
                      <option value="">None — enter the details by hand</option>
                      {purchaseOrders.data?.map((order) => (
                        <option
                          key={order.id}
                          value={order.id}
                          /*
                            One order, one job: an invoice is raised per job and
                            a builder pays one purchase order once. Shown rather
                            than hidden, so somebody hunting for it sees where it
                            went instead of keying it in again.
                          */
                          disabled={order.usedByJobNumber !== null}
                        >
                          {order.poNumber}
                          {order.expectedAreaM2 === null
                            ? ' · no m²'
                            : ` · ${String(order.expectedAreaM2)} m²`}
                          {order.suburb === null ? '' : ` · ${order.suburb}`}
                          {order.usedByJobNumber === null
                            ? ''
                            : ` — already on job ${String(order.usedByJobNumber)}`}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>

                {chosenOrder !== null && (
                  <Alert variant="info" title={`Booking against ${chosenOrder.poNumber}`}>
                    {/*
                      What the ORDER supplies, and what that means for the
                      price. It used to say a no-m² order "prices on the
                      call-out fee", which a fixed weight charge made untrue.
                    */}
                    {orderNote(chosenOrder.expectedAreaM2, chosenOrder.bagAllowance, areaPriced)}
                  </Alert>
                )}
                <Field
                  id="job-po"
                  label="PO / job reference"
                  error={errors.poNumber?.message}
                  hint={
                    lockedToOrder
                      ? `Taken from the order — the number the builder matches on.`
                      : 'Whatever the customer quotes. Can be added later if it has not arrived.'
                  }
                >
                  {(aria) => (
                    <Input
                      {...aria}
                      {...register('poNumber')}
                      autoComplete="off"
                      disabled={lockedToOrder}
                      placeholder={lockedToOrder ? (chosenOrder?.poNumber ?? '') : undefined}
                    />
                  )}
                </Field>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>When and what</CardTitle>
              </CardHeader>
              <CardContent className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field
                  id="job-ready-date"
                  label="Ready date"
                  required
                  error={errors.readyDate?.message}
                  hint="Target is this date plus 5 business days."
                >
                  {(aria) => <DatePicker {...aria} {...register('readyDate')} />}
                </Field>

                <Field
                  id="job-service-level"
                  label="Service level"
                  error={errors.serviceLevel?.message}
                >
                  {(aria) => (
                    <Select {...aria} {...register('serviceLevel')}>
                      <option value="standard">Standard</option>
                      <option value="urgent">Urgent</option>
                    </Select>
                  )}
                </Field>

                {/* Matt, 2 Nov — the office adds items under Settings → Pricing. */}
                <Field
                  id="job-freight"
                  label="Freight item"
                  error={errors.freightItemId?.message}
                  hint={
                    leftOut.length > 0
                      ? `Not on this customer's rate card for this suburb: ${leftOut.map((item) => item.name).join(', ')}.`
                      : undefined
                  }
                >
                  {(aria) => (
                    <Select {...aria} {...register('freightItemId')}>
                      {bookableItems.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>

                {/*
                  A set-price item is COUNTED (Matt, 6 Nov): "how many" takes
                  the m²'s place — two hook bins are charged twice.
                */}
                {setPriceItem ? (
                  /*
                    Keyed, as is the m² box below: without keys React reused
                    one <input> for both, and switching away from a hook bin
                    wrote the reset quantity "1" into the m² box (24 Nov).
                  */
                  <Field
                    key="quantity"
                    id="job-quantity"
                    label="Quantity"
                    required
                    error={errors.itemQuantity?.message}
                    hint={`How many ${chosenItem.name} — each is charged at its Single Rate price.`}
                  >
                    {(aria) => (
                      <Input
                        {...aria}
                        {...register('itemQuantity')}
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={MAX_ITEM_QUANTITY}
                        step={1}
                      />
                    )}
                  </Field>
                ) : (
                  /*
                  Shown for every customer (23 Oct): required when the price
                  is m² × rate, optional on a fixed price, where it is kept
                  for the record and changes nothing.
                */
                  <Field
                    key="area"
                    id="job-area"
                    label="Expected m²"
                    required={areaRequired}
                    error={errors.expectedAreaM2?.message}
                    hint={
                      lockedToOrder
                        ? chosenOrder?.expectedAreaM2 === null
                          ? 'This order has no m² — set it on the job once you know it.'
                          : 'From the purchase order.'
                        : fixedPrice
                          ? 'Optional — a fixed price, so this is kept for the record and not used for the price.'
                          : weightPriced === true
                            ? 'Optional — charged per kg, so this is kept for the record only.'
                            : 'The exact figure, e.g. 972.62 — it is what gets invoiced.'
                    }
                  >
                    {(aria) => (
                      <Input
                        {...aria}
                        {...register('expectedAreaM2')}
                        type="number"
                        inputMode="decimal"
                        min={0}
                        step={0.01}
                        /*
                        Locked, not hidden. The server takes the area from the
                        order regardless, and an editable box whose value is
                        silently discarded is worse than a disabled one that
                        says why.
                      */
                        disabled={lockedToOrder}
                        placeholder={
                          lockedToOrder ? String(chosenOrder?.expectedAreaM2 ?? '—') : undefined
                        }
                      />
                    )}
                  </Field>
                )}

                {/* Matt, 16 Nov: an item charged per kg asks for the kg. */}
                {weightPriced === true && !setPriceItem && (
                  <Field
                    id="job-kg"
                    label="Expected kg"
                    required
                    error={errors.expectedWeightKg?.message}
                    hint="Charged per kg — it is what gets invoiced. It can be set on the job later too."
                  >
                    {(aria) => (
                      <Input
                        {...aria}
                        {...register('expectedWeightKg')}
                        type="number"
                        inputMode="decimal"
                        min={0}
                        step={0.01}
                      />
                    )}
                  </Field>
                )}

                <Field
                  id="job-bags"
                  label="Recycling bags"
                  error={errors.bagCount?.message}
                  hint={
                    lockedToOrder
                      ? 'From the purchase order.'
                      : bagPrice
                        ? `${bagPrice} each.`
                        : undefined
                  }
                >
                  {(aria) => (
                    <Input
                      {...aria}
                      {...register('bagCount')}
                      type="number"
                      inputMode="numeric"
                      min={0}
                      step={1}
                      disabled={lockedToOrder}
                      placeholder={
                        lockedToOrder ? String(chosenOrder?.bagAllowance ?? 0) : undefined
                      }
                    />
                  )}
                </Field>

                <Field
                  id="job-notes"
                  label="Notes"
                  error={errors.notes?.message}
                  className="sm:col-span-2"
                >
                  {(aria) => (
                    <Textarea
                      {...aria}
                      {...register('notes')}
                      rows={3}
                      placeholder="Anything the driver needs to know on arrival."
                    />
                  )}
                </Field>
              </CardContent>
            </Card>

            {/*
              ── Site access and contact ────────────────────────────────────
              ⚠️ These seven fields were declared on this form's schema, given
              defaults, carried through `JobDraft`, stored on the job — and had
              no inputs. Nothing in the product could set them.

              The driver app is built around them: a "Call site" button on the
              mobile, an Access panel read before getting out of the truck,
              Induction and Crane badges, gate hours, and a "No site contact on
              this job — ring the office" fallback for when they are empty. So
              every job booked here reached the driver with that fallback and a
              phone call back to the office, which is the thing the fields exist
              to prevent.

              Optional on purpose: a phone booking often has none of it, and the
              form must not block on what the caller did not say.
            */}
            <Card>
              <CardHeader>
                <CardTitle>Site access and contact</CardTitle>
                <CardDescription>
                  What the driver needs on arrival. All optional — anything left blank simply does
                  not show on their screen.
                </CardDescription>
              </CardHeader>
              <CardContent className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field
                  id="job-contact-name"
                  label="Site contact"
                  error={errors.siteContactName?.message}
                >
                  {(aria) => (
                    <Input {...aria} placeholder="Dave Nguyen" {...register('siteContactName')} />
                  )}
                </Field>

                <Field
                  id="job-contact-mobile"
                  label="Site contact mobile"
                  hint="The number the driver taps to call from site."
                  error={errors.siteContactMobile?.message}
                >
                  {(aria) => (
                    <Input
                      {...aria}
                      type="tel"
                      inputMode="tel"
                      placeholder="0412 345 678"
                      {...register('siteContactMobile')}
                    />
                  )}
                </Field>

                <Field
                  id="job-contact-email"
                  label="Site contact email"
                  error={errors.siteContactEmail?.message}
                >
                  {(aria) => (
                    <Input
                      {...aria}
                      type="email"
                      placeholder="dave@example.com.au"
                      {...register('siteContactEmail')}
                    />
                  )}
                </Field>

                <Field
                  id="job-access-notes"
                  label="Access notes"
                  error={errors.accessNotes?.message}
                  className="sm:col-span-2"
                >
                  {(aria) => (
                    <Textarea
                      {...aria}
                      {...register('accessNotes')}
                      rows={2}
                      placeholder="Gate code, where to park, which lot to enter from."
                    />
                  )}
                </Field>

                {/*
                  No gate hours and no induction tick (Matt, 7 Dec): induction
                  is the customer's setting, on their Preferences tab, and the
                  job takes it at booking. Said here so nobody looks for it.
                */}
                {customer.data?.inductionRequired === true && (
                  <p className="text-sm text-muted-foreground sm:col-span-2">
                    {customer.data.name} requires a site induction — the driver sees it on this job.
                  </p>
                )}

                {/* No "Crane on site": Matt, 21 Oct — *"There will never be a crane on site."* */}
              </CardContent>
            </Card>
          </div>

          {/* ── Price preview ────────────────────────────────────────────── */}
          {/*
            Sticky on the WRAPPER, not the card: stickiness only pins the box
            it is applied to. Sticking the card and leaving the buttons as its
            sibling meant the buttons stayed at their static position — right
            after the (short) card, near the top of a much taller left column
            — so they scrolled out of view while the card stayed put. Pinning
            this whole column keeps the card and the buttons moving together.
          */}
          <div className="space-y-4 lg:sticky lg:top-20 lg:self-start">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <CircleDollarSignIcon aria-hidden className="size-4 text-muted-foreground" />
                  Estimate
                </CardTitle>
              </CardHeader>

              <CardContent className="space-y-3">
                {priceDraft === null ? (
                  <p className="text-sm text-muted-foreground">
                    Choose an account and a site to see the price. The zone comes from the site.
                  </p>
                ) : preview.isPending ? (
                  <div className="space-y-2">
                    <Skeleton className="h-4 w-full" />
                    <Skeleton className="h-4 w-2/3" />
                    <Skeleton className="mt-4 h-8 w-32" />
                  </div>
                ) : preview.error ? (
                  <Alert variant="destructive" title="Could not price this job">
                    {/*
                      The server's own reason where it gave one on a field —
                      "Hook bin 15 m³ is not on this customer's rate card…" —
                      rather than the generic "some details need correcting".
                    */}
                    {(isServiceError(preview.error)
                      ? Object.values(preview.error.fieldErrors)[0]
                      : undefined) ?? describeError(preview.error).detail}
                  </Alert>
                ) : preview.data ? (
                  <>
                    {/* How this was priced, in words — why the m² box is there or not. */}
                    <PricingNote
                      preview={preview.data}
                      customerName={customerName}
                      orderWithoutArea={chosenOrder !== null && chosenOrder.expectedAreaM2 === null}
                    />

                    <OutOfAreaNotice outOfArea={preview.data.outOfArea} audience="office" />

                    <p className="text-xs text-muted-foreground">{preview.data.zoneLabel} zone</p>

                    <ul className="space-y-2 border-y border-border py-3 text-sm">
                      {preview.data.lines.map((line) => (
                        <li key={line.code} className="flex items-start justify-between gap-3">
                          <span className="min-w-0">
                            <span className="block">{line.description}</span>
                            {/* qty × rate, which TransVirtual cannot render. */}
                            <span className="block text-xs text-muted-foreground tabular-nums">
                              {line.quantity.toLocaleString('en-AU')} × {formatMoney(line.unitRate)}
                            </span>
                          </span>
                          <span className="shrink-0 font-medium tabular-nums">
                            {formatMoney(line.amount)}
                          </span>
                        </li>
                      ))}
                    </ul>

                    <dl className="space-y-1 text-sm">
                      <div className="flex justify-between">
                        <dt className="text-muted-foreground">Subtotal ex GST</dt>
                        <dd className="font-medium tabular-nums">
                          {formatMoney(preview.data.subtotalExGst)}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-muted-foreground">GST</dt>
                        <dd className="tabular-nums">{formatMoney(preview.data.gst)}</dd>
                      </div>
                      <div className="flex justify-between border-t border-border pt-1.5">
                        <dt className="font-medium">Total inc GST</dt>
                        <dd className="font-display text-lg font-semibold tabular-nums">
                          {formatMoney(preview.data.totalIncGst)}
                        </dd>
                      </div>
                    </dl>

                    {/*
                      Only when a figure is actually missing (1 Dec live QA).
                      The caveat is always worded — the third wording is a
                      standing note that the line under this card already
                      says — so every estimate read "incomplete".
                    */}
                    {preview.data.incomplete && preview.data.caveat && (
                      <Alert variant="warning" title="Estimate is incomplete">
                        {preview.data.caveat}
                      </Alert>
                    )}

                    {/*
                      ⚠️ The builder pays the ORDER, not the estimate. Domaine's
                      order read $474.68 while this priced the job at $865.22 and
                      nothing said so — an invoice they would refuse, weeks later.
                      A warning, not a block: the rate card may be right and the
                      order out of date, and that is the office's call to make.
                    */}
                    {overOrderBy !== null && chosenOrder?.amountExGst && (
                      <Alert variant="warning" title="This is more than the purchase order">
                        The estimate is {formatMoney(overOrderBy)} over PO {chosenOrder.poNumber} (
                        {formatMoney(chosenOrder.amountExGst)} ex GST). The builder may refuse an
                        invoice above their order — check the rate card or ask them to amend it.
                      </Alert>
                    )}

                    <p className="text-xs text-muted-foreground">
                      Priced by the rate engine, not by this screen. Additional charges raised on
                      site are added later and may need their own PO.
                    </p>
                  </>
                ) : null}
              </CardContent>
            </Card>

            <div className="flex flex-col gap-2">
              <Button type="submit" size="lg" disabled={isSubmitting}>
                {isSubmitting && <Spinner className="text-current" />}
                {isSubmitting ? 'Creating job…' : 'Create job'}
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => void navigate('/admin/jobs')}
                disabled={isSubmitting}
              >
                Cancel
              </Button>
            </div>
          </div>
        </div>
      </form>
    </div>
  );
}

/**
 * How the rate engine priced this pickup, said in words at the top of the
 * Estimate — so the office can see why the m² box is there or not.
 *
 * Read off the preview's own lines (`freight-item`, `weight-charge`) and its
 * `areaPriced` flag, never recomputed here: the server is the one that knows
 * which rate card and zone line priced the job.
 */
function PricingNote({
  preview,
  customerName,
  orderWithoutArea,
}: {
  preview: PricePreview;
  customerName: string;
  /** A purchase order is chosen and states no m². */
  orderWithoutArea: boolean;
}) {
  const card = preview.rateCardLabel;
  const zone = preview.zoneLabel;
  // "The rate card for Wisdom" — and the card's name only when it says something new.
  const whose = (
    <>
      The rate card for {customerName}
      {card === customerName ? (
        ''
      ) : (
        <>
          {' '}
          (<em>{card}</em>)
        </>
      )}
    </>
  );
  // A set-price freight item — a hook bin, say. `hook-bin` is how one priced before 3 Nov.
  const bin = preview.lines.find(
    (line) => line.code === 'freight-item' || line.code === 'hook-bin',
  );
  const fixed = preview.lines.find((line) => line.code === 'weight-charge');
  const perM2 = preview.lines.find((line) => line.code === 'area-charge');

  if (bin) {
    return (
      <Alert variant="info" title="Single Rate">
        <strong>{bin.description}</strong> is priced at <strong>{formatMoney(bin.unitRate)}</strong>{' '}
        each in <strong>{zone}</strong> on the <em>{card}</em> rate card
        {bin.quantity > 1 ? (
          <>
            {' '}
            — <strong>{bin.quantity.toLocaleString('en-AU')}</strong> of them is{' '}
            <strong>{formatMoney(bin.amount)}</strong>
          </>
        ) : null}
        . That price is the whole charge: there is no service fee on a Single Rate item.
      </Alert>
    );
  }

  /*
   * Charged per kg (16 Nov). Checked before `fixed`: a per-kg line is also a
   * `weight-charge`, so without this it read "Fixed price … a fixed weight
   * charge of $0.20" (found 24 Nov). The rate is shown as stored, like the
   * per-m² one below, so a four-decimal rate is not rounded on screen.
   */
  if (preview.weightPriced) {
    return (
      <Alert variant="info" title="Priced per kg">
        {whose} charges{' '}
        {fixed ? <strong>${fixed.unitRate} per kg</strong> : 'per kg'} in <strong>{zone}</strong>.
        Enter the expected kg — the invoice is worked out from it.
      </Alert>
    );
  }

  if (fixed) {
    return (
      <Alert variant="info" title="Fixed price">
        {whose} has a fixed weight charge of <strong>{formatMoney(fixed.unitRate)}</strong> in{' '}
        <strong>{zone}</strong>. The m² does not change the price, so it is optional — kept for the
        record only.
      </Alert>
    );
  }

  if (preview.areaPriced && orderWithoutArea) {
    return (
      <Alert variant="warning" title="Waiting for the m²">
        This purchase order has no m², so the m² charge is missing from this estimate. Once you know
        it, use <strong>Set m²</strong> on the job — its invoice waits for it.
      </Alert>
    );
  }

  return (
    <Alert variant="info" title="Priced per m²">
      {whose} charges {perM2 ? <strong>${perM2.unitRate} per m²</strong> : 'per m²'} in{' '}
      <strong>{zone}</strong>. Enter the exact m² — the invoice is worked out from it.
    </Alert>
  );
}

/** What a chosen purchase order supplies, and what that means for the price. */
function orderNote(
  areaM2: number | null,
  bags: number | null,
  areaPriced: boolean | undefined,
): string {
  const bagText = !bags ? 'no bags' : `${String(bags)} bag${bags === 1 ? '' : 's'}`;

  if (areaM2 === null) {
    if (areaPriced === false) {
      return `This order has no m² — that's fine, this pickup is a fixed price on the customer's rate card. Bags from the order: ${bagText}.`;
    }
    if (areaPriced === true) {
      return 'This order has no m², and this customer is charged per m² — set the m² on the job once you know it. The invoice waits for it.';
    }
    return 'This order has no m². The Estimate shows how the job is priced.';
  }

  if (areaPriced === false) {
    return `The m² (${String(areaM2)}) and ${bagText} come from the order. This pickup is a fixed price, so the m² is kept on the job but does not change the price.`;
  }
  return `The job will be priced on ${String(areaM2)} m² and ${bagText} from the order.`;
}
