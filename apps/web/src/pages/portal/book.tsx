import { zodResolver } from '@hookform/resolvers/zod';
import {
  hasAtMostTwoDecimals,
  normaliseMobile,
  pickupName,
  type Place,
  type PortalBookingDraft,
} from '@plastago/shared';
import {
  Alert,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Checkbox,
  DatePicker,
  Field,
  Input,
  Label,
  Select,
  Spinner,
  Textarea,
  useToast,
} from '@plastago/ui';
import {
  CheckCircle2Icon,
  CircleDollarSignIcon,
  InfoIcon,
  PackageIcon,
  ZapIcon,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { Link, useNavigate, useSearchParams } from 'react-router';
import * as z from 'zod';
import { AddressAutocomplete } from '@/components/address-autocomplete';
import { PlacePicker } from '@/components/place-picker';
import { useHideSupportBubble } from '@/components/support/use-hide-support-bubble';
import { useCurrentUser } from '@/features/auth/auth-context';
import {
  BOOKING_CONFIRMATIONS_WITHOUT_FEES,
  usePortalBookingConfirmations,
} from '@/features/booking-confirmations/queries';
import {
  usePortalBook,
  usePortalOutOfArea,
  usePortalQuote,
  usePortalScope,
} from '@/features/portal/queries';
import { todayInSydney } from '@/lib/business-day';
import { describeError } from '@/lib/error-message';
import { formatMoney } from '@/lib/format';
import { isServiceError } from '@/services/service-error';
import { useNow } from '@/lib/use-now';
import { useDebouncedValue } from '@/lib/use-debounced-value';
import { OutOfAreaNotice } from '@/features/jobs/components/out-of-area-notice';

/**
 * Book a pickup (M5.1 · F9, F21, W88 + M5.2 · W86).
 *
 * ── The whole point: four fields instead of seventeen ──────────────────────
 * Today's form is 17 fields with 13 mandatory, filled in on a building site in
 * the rain, with the account name typed by hand and no validation. Everything
 * the session already knows — account, builder, address, contact, rate — is
 * absent here by design. What is left is: which site, when, how much, how many
 * bags.
 *
 * ── The certification is not a formality ──────────────────────────────────
 * M5.2 captures three separate promises against a named, authenticated user with
 * a timestamp, because that record is what makes a $120 futile charge
 * defensible: *"David Chen, GJ Gardner, certified on 12 Aug at 14:32 that this
 * job would be ready"* — rather than an unverified string in a text box. They are
 * three checkboxes and not one, because the charge stands or falls on which
 * promise was broken, and each carries its own error message saying why it
 * matters.
 *
 * ── The price is only shown to those allowed to see it ────────────────────
 * A site supervisor never sees a figure (M1.5), and the quote call is not even
 * made for them. For an administrator it is resolved by the service and never
 * computed here — pricing must match TransVirtual to the cent (Risk 1).
 */
const FormSchema = z.object({
  /* ── Where the pickup is ──────────────────────────────────────────────
   *
   * Typed, not chosen from a saved list — there are no saved sites (Matt,
   * 0:29): *"we don't ever really visit a site more than once."*
   *
   * ⚠️ The SUBURB is still chosen, because it carries the zone that prices the
   * job and the pin the board plots. Neither survives free text.
   */
  /*
   * No pickup-name box: it is built from the lot and street (`pickupName`).
   * Matt, 21 Oct: *"They're named whatever the address is."*
   */
  lotNumber: z.string().trim().max(30, 'A lot number is at most 30 characters'),
  addressLine: z
    .string()
    .trim()
    .min(1, 'Enter the street address')
    .max(160, 'Keep the address under 160 characters'),
  placeId: z.string().min(1, 'Choose the suburb from the list'),
  builderName: z.string().trim().max(120, 'Keep the builder name under 120 characters'),
  accessNotes: z.string().trim().max(1000, 'Keep access notes under 1000 characters'),
  // No gate hours or induction here (Matt, 7 Dec): induction is the customer's setting.
  siteContactName: z.string().trim().max(80, 'Keep the contact name under 80 characters'),
  /*
   * Checked in its STORED form, after `normaliseMobile` turns "+61 412 345 678"
   * into "0412345678". The field used to strip every non-digit and cut to ten,
   * so a pasted or autofilled +61 number became "6141234567" — which passed the
   * check and was saved as the number the driver taps to call.
   */
  siteContactMobile: z
    .string()
    .trim()
    .refine(
      (value) => value === '' || /^0\d{9}$/.test(normaliseMobile(value)),
      'Enter a 10-digit Australian number, e.g. 0412 345 678',
    ),
  siteContactEmail: z
    .string()
    .trim()
    .max(160)
    .refine(
      (value) => value === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
      'Enter a valid email address, or leave it blank',
    ),
  readyDate: z.string().min(1, 'Tell us the date the board will be ready'),
  /**
   * Optional in the schema, required in the form — unless the customer is on a
   * fixed price for this suburb.
   *
   * Matt, 21 Oct: *"meters square should show for anyone that's not got fixed
   * price"* — builders and contractors alike — and *"It needs to be an exact
   * figure… 972.62"*. `null` is what a fixed-price booking sends.
   */
  expectedAreaM2: z.coerce
    .number()
    .positive('Enter the exact square metres')
    .max(100000, 'That is larger than any job on record — check the figure')
    .refine(hasAtMostTwoDecimals, 'At most two decimal places, e.g. 972.62')
    .nullable(),
  /** Asked only where the pickup is charged per kg (Matt, 16 Nov) — see `kgPriced`. */
  expectedWeightKg: z.coerce
    .number()
    .positive('Enter the kg')
    .max(1_000_000, 'That looks too large — check the figure')
    .refine(hasAtMostTwoDecimals, 'At most two decimal places')
    .nullable(),
  bagCount: z.coerce
    .number()
    .int('Whole bags only')
    .min(0, 'Bags cannot be negative')
    .max(200, 'That is more bags than a truck holds — check the figure'),
  serviceLevel: z.enum(['standard', 'urgent']),
  poNumber: z.string().trim().max(60, 'A PO or job reference is at most 60 characters'),
  notes: z.string().trim().max(1000, 'Keep notes under 1000 characters'),
  /*
   * Worded for ANY label (7 Dec): a Super Admin rewords the three ticks in
   * Settings, so an error naming today's wording could contradict the box.
   */
  jobReady: z.literal(true, { error: 'Tick this to confirm it — every pickup needs all three' }),
  truckAccessible: z.literal(true, {
    error: 'Tick this to confirm it — every pickup needs all three',
  }),
  freeOfContaminants: z.literal(true, {
    error: 'Tick this to confirm it — every pickup needs all three',
  }),
});

type FormValues = z.input<typeof FormSchema>;

export function PortalBookPage() {
  const toast = useToast();
  const navigate = useNavigate();
  // The sticky "Book pickup" bar sits where the support bubble does on a phone.
  useHideSupportBubble('phone');
  const [params] = useSearchParams();
  const now = useNow(300_000);
  const scope = usePortalScope();
  const book = usePortalBook();
  /*
   * A site supervisor IS usually the site contact (Matt, 7 Dec: "This section
   * should autofill for a builder site supervisor user"), so their own name,
   * mobile and email start in the three boxes — still editable, for the day
   * somebody else is on site. Blank where their login has none.
   */
  const user = useCurrentUser();
  const isSupervisor = user.role === 'customer-site-supervisor';
  /*
   * "Confirm before you book" (Matt, 7 Dec): worded in Settings by a Super
   * Admin, with THIS customer's own futile and contamination fees filled in.
   * Until it loads (or if it cannot), the standard wording with no amounts —
   * never a figure that might be wrong.
   */
  const confirmations = usePortalBookingConfirmations();
  const wording = confirmations.data ?? BOOKING_CONFIRMATIONS_WITHOUT_FEES;

  /*
   * The chosen suburb, held beside the form.
   *
   * The form field stores the id — that is what the service resolves and what
   * cannot be tampered with. This holds the whole `Place` so the picker can
   * show the label and the zone back to the person booking.
   */
  const [place, setPlace] = useState<Place | null>(null);
  /** A picked address in a suburb we do not service — said beside the suburb. */
  const [unservicedSuburb, setUnservicedSuburb] = useState<string | null>(null);

  const today = todayInSydney(now);
  const poRequired = scope.data?.poRequired ?? false;
  const canSeePricing = scope.data?.canSeePricing ?? false;

  /*
   * Recycling bags are still a contractor's question only — the builder's
   * allowance comes off their purchase order (Matt, 25:19), and the 21 Oct
   * list says not to add a bags box for builders.
   */
  const isContractor = scope.data?.accountType === 'contractor';

  const {
    register,
    handleSubmit,
    control,
    setError,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<FormValues>({
    resolver: zodResolver(FormSchema),
    mode: 'onTouched',
    defaultValues: {
      lotNumber: '',
      addressLine: '',
      // Deep-linkable, so a shared booking link can still land with the suburb
      // resolved — what B.1 used to do with a site id.
      placeId: params.get('place') ?? '',
      builderName: '',
      accessNotes: '',
      siteContactName: isSupervisor ? user.name : '',
      siteContactMobile: isSupervisor ? (user.mobile ?? '') : '',
      siteContactEmail: isSupervisor ? (user.email ?? '') : '',
      readyDate: '',
      /*
       * `null`, not `''` — what a fixed-price booking sends.
       *
       * ⚠️ An empty STRING made this form unsubmittable whenever the field was
       * hidden. `expectedAreaM2` coerces before it validates, `Number('')` is
       * 0, and 0 fails `.positive()` — on an input that is not on the page. So
       * `handleSubmit` refused to run with no message anywhere. `null` passes
       * `.nullable()`, and a blank visible field still fails on the guard in
       * `submit`, against an input the person can see.
       */
      expectedAreaM2: null,
      expectedWeightKg: null,
      bagCount: 0,
      serviceLevel: 'standard',
      poNumber: '',
      notes: '',
      jobReady: false as unknown as true,
      truckAccessible: false as unknown as true,
      freeOfContaminants: false as unknown as true,
    },
  });

  // `useWatch` rather than `watch()`: the latter reads outside React's data flow
  // and defeats the compiler's memoisation of this component.
  const watched = useWatch({ control });
  /*
   * The street, once typing pauses (25 Nov): it decides whether the pickup is
   * out of area, and each new street is a Google lookup on the server.
   */
  const quoteAddress = useDebouncedValue((watched.addressLine ?? '').trim(), 700);
  /*
   * Out of area (Matt, 7 Dec) — an unlisted suburb now books as out of area.
   * Said in plain words, no figure: a site supervisor sees no prices, and an
   * administrator reads the amount in the estimate. Asked of the server with
   * the suburb and street as they stand, so the note matches the charge
   * however the suburb was chosen (7 Dec QA: picked by hand, it used to vanish).
   */
  const outOfArea = usePortalOutOfArea(watched.placeId ?? '', quoteAddress);

  /*
   * Whether the m² is REQUIRED — everyone, unless their rate card charges a
   * fixed weight charge in this suburb's zone (Matt, 21 Oct). On a fixed price
   * it is still asked, as optional, and kept for the record (23 Oct). The
   * server makes the final call on the booking's own date.
   */
  // A bagged booking is its own freight item, which may be priced differently (16 Nov).
  const bagged = isContractor && (Number(watched.bagCount ?? 0) || 0) > 0;
  const fixedZones = bagged
    ? (scope.data?.baggedFixedPriceZoneIds ?? [])
    : (scope.data?.fixedPriceZoneIds ?? []);
  const fixedPrice = place !== null && fixedZones.includes(place.zoneId);
  // Charged per kg here (16 Nov): the kg is asked instead, and the m² is optional.
  const kgZones = bagged
    ? (scope.data?.baggedKgPricedZoneIds ?? [])
    : (scope.data?.kgPricedZoneIds ?? []);
  const kgPriced = place !== null && kgZones.includes(place.zoneId);
  const areaRequired = !fixedPrice && !kgPriced;

  const builtName = pickupName(watched.lotNumber ?? '', watched.addressLine ?? '');

  /*
   * The draft the quote is keyed on, memoised so typing a note does not re-ask
   * for a price. Only the fields that affect the figure are included.
   */
  const quoteDraft = useMemo<PortalBookingDraft | null>(() => {
    const placeId = watched.placeId ?? '';
    const area = Number(watched.expectedAreaM2 ?? 0) || 0;
    const kg = Number(watched.expectedWeightKg ?? 0) || 0;
    const bags = isContractor ? Number(watched.bagCount ?? 0) || 0 : 0;
    // The suburb carries the zone, and the zone is the price. No suburb, no
    // quote — and no area (or kg) yet, no quote, where it is the price.
    if (!placeId || !Number.isFinite(area) || (areaRequired && area <= 0)) return null;
    if (kgPriced && kg <= 0) return null;

    return {
      // Only the fields that move the figure are real here; the rest are
      // placeholders so the draft satisfies the contract without re-quoting
      // every time somebody types a note.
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
      readyDate: watched.readyDate || today,
      expectedAreaM2: area > 0 ? area : null,
      expectedWeightKg: kgPriced && kg > 0 ? kg : null,
      bagCount: bags,
      serviceLevel: watched.serviceLevel ?? 'standard',
      poNumber: '',
      // No picker on this form yet — a portal booking carries no order, so
      // the area comes from the field above as it does today.
      purchaseOrderId: null,
      notes: '',
      certification: { jobReady: true, truckAccessible: true, freeOfContaminants: true },
    };
  }, [
    watched.placeId,
    quoteAddress,
    watched.expectedAreaM2,
    watched.expectedWeightKg,
    kgPriced,
    watched.bagCount,
    watched.serviceLevel,
    watched.readyDate,
    today,
    areaRequired,
    isContractor,
  ]);

  const quote = usePortalQuote(quoteDraft, canSeePricing);

  const submit = handleSubmit(async (values) => {
    if (poRequired && values.poNumber.trim().length === 0) {
      setError('poNumber', {
        message: 'Your account requires a purchase order number on every booking',
      });
      return;
    }

    // The exact m² from everyone not on a fixed price (Matt, 21 Oct). The
    // server holds the same rule on the booking's own date.
    if (areaRequired && !values.expectedAreaM2) {
      setError('expectedAreaM2', { message: 'Enter the exact square metres, e.g. 972.62' });
      return;
    }
    if (kgPriced && !values.expectedWeightKg) {
      setError('expectedWeightKg', { message: 'Enter the kg — this pickup is charged per kg' });
      return;
    }

    try {
      const created = await book.mutateAsync({
        // Built from the lot and street; the server builds it the same way.
        siteName: pickupName(values.lotNumber, values.addressLine),
        lotNumber: values.lotNumber,
        addressLine: values.addressLine,
        placeId: values.placeId,
        builderName: values.builderName,
        accessNotes: values.accessNotes,
        /*
         * Off the form (Matt, 7 Dec). Gate hours stays in the contract for older
         * clients; induction comes from the CUSTOMER's setting, whatever is sent.
         */
        gateHours: '',
        inductionRequired: false,
        // Matt, 21 Oct: *"There will never be a crane on site."*
        craneAvailable: false,
        siteContactName: values.siteContactName,
        siteContactMobile: normaliseMobile(values.siteContactMobile),
        siteContactEmail: values.siteContactEmail,
        readyDate: values.readyDate,
        // Optional on a fixed price: sent when given, kept for the record.
        expectedAreaM2: Number(values.expectedAreaM2) > 0 ? Number(values.expectedAreaM2) : null,
        expectedWeightKg:
          kgPriced && Number(values.expectedWeightKg) > 0 ? Number(values.expectedWeightKg) : null,
        // Bags decide bagged or hand load on the server, so a builder sends 0.
        bagCount: isContractor ? Number(values.bagCount) : 0,
        serviceLevel: values.serviceLevel,
        poNumber: values.poNumber,
        purchaseOrderId: null,
        notes: values.notes,
        certification: { jobReady: true, truckAccessible: true, freeOfContaminants: true },
      });

      toast.success(
        `Pickup #${String(created.jobNumber)} booked`,
        // What actually follows: a notice when the driver sets off (and when it is done).
        'We will let you know when the driver is on the way.',
      );
      await navigate(`/portal/jobs/${created.id}`);
    } catch (caught) {
      // Field-level errors from the service land on the field, so the user does
      // not have to work out which of nine inputs the toast is about.
      // `fieldErrors` is always an object, empty when the failure is not about
      // a field — so ask whether one landed, not whether it exists. Asking the
      // latter swallowed every other failure: no signal, a conflict, a 500.
      const landed = isServiceError(caught)
        ? Object.entries(caught.fieldErrors).filter(([field]) => field in values)
        : [];
      for (const [field, message] of landed) setError(field as keyof FormValues, { message });
      if (landed.length > 0) return;
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  });

  return (
    <div className="space-y-5">
      <header>
        <h1 className="font-display text-xl font-semibold tracking-tight">Book a pickup</h1>
        <p className="text-sm text-muted-foreground">
          Four details and a quick confirmation. We already have your account, address and rates.
        </p>
      </header>

      <form onSubmit={(event) => void submit(event)} noValidate className="space-y-5">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">The pickup</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {/*
              The address, typed each time.
              Matt, 0:29: *"the job should just have the site on it as part of
              the details for the job"* — because a site is a house being built
              and it is never a pickup twice (3:28).
            */}
            {/*
              Who the pickup is FOR, when that is not the account itself.
              A contractor works across several builders’ sites, and the office
              reads this to know whose job it is on the ground. Above the
              address — Matt, 21 Oct: *"you'd probably put builder above lot
              number, street address."*
            */}
            <Field
              id="book-builder"
              label="Builder"
              error={errors.builderName?.message}
              hint="Who the site belongs to, if it is not your own."
            >
              {(control) => (
                <Input {...control} placeholder="e.g. Rawson Homes" {...register('builderName')} />
              )}
            </Field>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <Field
                id="book-lot"
                label="Lot number"
                error={errors.lotNumber?.message}
                hint="If there is one."
              >
                {(control) => (
                  <Input {...control} placeholder="e.g. 214" {...register('lotNumber')} />
                )}
              </Field>

              {/*
                Google suggestions (Matt, 2 Nov). Picking one fills the street
                and picks the suburb below; typing still works.
              */}
              <Controller
                control={control}
                name="addressLine"
                render={({ field }) => (
                  <Field
                    id="book-address"
                    label="Street address"
                    required
                    error={errors.addressLine?.message}
                    className="sm:col-span-2"
                  >
                    {(aria) => (
                      <AddressAutocomplete
                        {...aria}
                        name={field.name}
                        value={field.value}
                        onChange={field.onChange}
                        onBlur={field.onBlur}
                        placeholder="e.g. 46 Allambie Circuit"
                        forBooking
                        onPick={(address) => {
                          setValue('addressLine', address.addressLine, { shouldValidate: true });
                          setPlace(address.place);
                          setValue('placeId', address.place?.id ?? '', { shouldValidate: true });
                          setUnservicedSuburb(
                            address.place ? null : `${address.suburb} ${address.postcode}`.trim(),
                          );
                        }}
                      />
                    )}
                  </Field>
                )}
              />
            </div>

            {/*
              Not a field any more — Matt, 21 Oct: *"They're named whatever the
              address is."* Shown so nobody wonders what it will be called.
            */}
            <p className="text-sm text-muted-foreground" aria-live="polite">
              {builtName === '' ? (
                'Your pickup is named from its lot and street address.'
              ) : (
                <>
                  Your pickup will be called{' '}
                  <span className="font-medium text-foreground">{builtName}</span>
                </>
              )}
            </p>

            {/*
              The suburb is PICKED, not typed — it carries the zone that prices
              the job and the pin the board plots (Matt, 7:25 asked for the
              type-ahead; this is also what replaces the site's stored zone).
            */}
            <Controller
              control={control}
              name="placeId"
              render={({ field }) => (
                <Field
                  id="book-place"
                  label="Suburb"
                  required
                  error={errors.placeId?.message}
                  hint={
                    unservicedSuburb !== null && !place
                      ? unservicedSuburb === ''
                        ? 'We could not tell the suburb from that address — choose it from the list.'
                        : `That address is in ${unservicedSuburb} — we cannot book it online. Call the office on 1300 395 438.`
                      : 'Pick your street address above and this fills in, or start typing a suburb.'
                  }
                >
                  {(aria) => (
                    <PlacePicker
                      {...aria}
                      value={place}
                      onChange={(next) => {
                        setPlace(next);
                        setUnservicedSuburb(null);
                        field.onChange(next?.id ?? '');
                      }}
                    />
                  )}
                </Field>
              )}
            />

            {outOfArea.data?.outOfArea === true && place !== null && (
              <Alert variant="warning">
                This address is outside our usual area — an out-of-area charge applies.
              </Alert>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field
                id="book-ready-date"
                label="When will it be ready?"
                required
                error={errors.readyDate?.message}
                hint="We aim to collect within 5 business days of this date."
              >
                {(control) => <DatePicker {...control} min={today} {...register('readyDate')} />}
              </Field>

              {/* Charged per kg here (Matt, 16 Nov): the kg, required. */}
              {kgPriced && (
                <Field
                  id="book-kg"
                  label="Weight (kg)"
                  required
                  error={errors.expectedWeightKg?.message}
                  hint="This pickup is charged per kg — it is what you are invoiced on."
                >
                  {(control) => (
                    <Input
                      {...control}
                      type="number"
                      inputMode="decimal"
                      min={0.01}
                      step={0.01}
                      placeholder="e.g. 1840"
                      {...register('expectedWeightKg', {
                        setValueAs: (value: unknown) => (value === '' ? null : value),
                      })}
                    />
                  )}
                </Field>
              )}

              {/* Required unless the price is fixed — see `areaRequired` above. */}
              <Field
                id="book-area"
                label="Plasterboard (m²)"
                required={areaRequired}
                error={errors.expectedAreaM2?.message}
                hint={
                  areaRequired
                    ? 'The exact figure, e.g. 972.62 — it is what you are invoiced on.'
                    : kgPriced
                      ? 'Optional — this pickup is charged per kg, so this is for the record only.'
                      : 'Optional — your price here is fixed, so this is for the record only.'
                }
              >
                {(control) => (
                  <Input
                    {...control}
                    type="number"
                    inputMode="decimal"
                    min={0.01}
                    step={0.01}
                    placeholder="e.g. 972.62"
                    // A blank box is "not given", not 0 — it is optional on a fixed price.
                    {...register('expectedAreaM2', {
                      setValueAs: (value: unknown) => (value === '' ? null : value),
                    })}
                  />
                )}
              </Field>

              {/* Contractors only: a builder's allowance is on their purchase order. */}
              {isContractor && (
                <Field
                  id="book-bags"
                  label="Recycling bags needed"
                  error={errors.bagCount?.message}
                  hint="Leave at 0 if the board is stacked loose."
                >
                  {(control) => (
                    <Input
                      {...control}
                      type="number"
                      inputMode="numeric"
                      min={0}
                      max={200}
                      {...register('bagCount')}
                    />
                  )}
                </Field>
              )}

              <Field
                id="book-service-level"
                label="Urgency"
                hint="Urgent pickups are flagged to the office immediately."
              >
                {(control) => (
                  <Select {...control} {...register('serviceLevel')}>
                    <option value="standard">Standard</option>
                    <option value="urgent">Urgent — needed as soon as possible</option>
                  </Select>
                )}
              </Field>
            </div>

            {watched.serviceLevel === 'urgent' && (
              <Alert variant="warning" title="We will call you about this one">
                <span className="flex items-start gap-2">
                  <ZapIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                  Urgent pickups are highlighted on the allocation board and the office is alerted.
                  Availability depends on the day&apos;s run — we will confirm by phone or text.
                </span>
              </Alert>
            )}
          </CardContent>
        </Card>

        {/*
          ── Site access and contact ─────────────────────────────────
          ⚠️ These seven fields were declared on this form’s schema, given
          defaults, sent in the booking payload and stored on the job — with no
          inputs anywhere. Every pickup booked from the portal reached the driver
          with nobody to call, no gate hours, and `craneAvailable` false — which
          is what sets `freightItem`, so every portal booking was recorded as a
          hand load whether or not there was a crane.

          The driver app is built around them: a "Call site" button, an Access
          panel read before getting out of the truck, Induction and Crane badges,
          and a "No site contact on this job — ring the office" fallback for when
          they are empty. That fallback was the only path a portal booking could
          take, which is the phone call the fields exist to prevent. Nor could the
          office repair it afterwards: a job has no update route at all.

          Asked HERE rather than of the office because the person booking is the
          one standing on the site. Matt’s "four fields, not seventeen" is about
          not asking a supervisor for square metres they cannot know (25:19);
          the contact and access notes are the opposite — they are what only they
          know. All optional, so the short path through this form is unchanged.

          Matt, 7 Dec: gate hours and the induction tick are gone. Induction is
          the CUSTOMER's setting (the office sets it on the customer), and the
          supervisor's own details start in the contact boxes.
        */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Site access and contact</CardTitle>
            <p className="text-xs text-muted-foreground">
              What the driver needs on arrival. All optional — anything left blank simply does not
              show on their screen.
            </p>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field
              id="book-contact-name"
              label="Site contact"
              error={errors.siteContactName?.message}
            >
              {(control) => (
                <Input
                  {...control}
                  placeholder="e.g. Dave Nguyen"
                  {...register('siteContactName')}
                />
              )}
            </Field>

            <Field
              id="book-contact-mobile"
              label="Site contact mobile"
              hint="The number the driver taps to call from site."
              error={errors.siteContactMobile?.message}
            >
              {(control) => (
                <Input
                  {...control}
                  type="tel"
                  inputMode="tel"
                  placeholder="e.g. 0412 345 678"
                  {...register('siteContactMobile')}
                  onChange={(event) => {
                    // What a phone number is typed or pasted with, and nothing
                    // else. The +61 form is converted when it is checked and
                    // saved, not cut off here.
                    event.target.value = event.target.value
                      .replace(/[^\d\s+()-]/g, '')
                      .slice(0, 20);
                    void register('siteContactMobile').onChange(event);
                  }}
                />
              )}
            </Field>

            <Field
              id="book-contact-email"
              label="Site contact email"
              error={errors.siteContactEmail?.message}
            >
              {(control) => (
                <Input
                  {...control}
                  type="email"
                  placeholder="e.g. dave@example.com.au"
                  {...register('siteContactEmail')}
                />
              )}
            </Field>

            <Field
              id="book-access-notes"
              label="Access notes"
              error={errors.accessNotes?.message}
              className="sm:col-span-2"
            >
              {(control) => (
                <Textarea
                  {...control}
                  rows={2}
                  placeholder="Gate code, where to park, which lot to enter from."
                  {...register('accessNotes')}
                />
              )}
            </Field>

            {/* No "Crane on site": Matt, 21 Oct — *"There will never be a crane on site."* */}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Your reference</CardTitle>
            <p className="text-xs text-muted-foreground">
              Optional, unless your account requires a purchase order.
            </p>
          </CardHeader>
          <CardContent className="space-y-4">
            {/*
              One field, not two.
              Matt, 9:08: *"customer reference and purchase order number… either a
              customer gives us a purchase order number or they'll give us a job
              reference number. **They are one and the same.**"* It keeps the PO
              name because that is what has to print on the invoice — 9:56: *"if
              we don't list PO on the invoice, then sometimes I have trouble
              getting paid."*
            */}
            <div className="grid gap-4">
              <Field
                id="book-po"
                label="PO / job reference"
                required={poRequired}
                error={errors.poNumber?.message}
                hint={
                  !isContractor
                    ? 'The number on your purchase order — it prints on the invoice.'
                    : poRequired
                      ? 'Your account requires a PO before we can invoice.'
                      : 'A PO number or your own job reference — whichever you use. It prints as the PO.'
                }
              >
                {(control) => (
                  <Input
                    {...control}
                    className="font-mono"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="e.g. 29916613/096 or Lot 1097"
                    {...register('poNumber')}
                  />
                )}
              </Field>
            </div>

            <Field
              id="book-notes"
              label="Anything the driver should know"
              error={errors.notes?.message}
              hint="Where the pile is, who to call on arrival, access quirks."
            >
              {(control) => (
                <Textarea
                  {...control}
                  rows={3}
                  placeholder="Board is stacked behind the garage. Ring Dave 20 minutes out."
                  {...register('notes')}
                />
              )}
            </Field>
          </CardContent>
        </Card>

        {/* ── M5.2 · W86 — the three certifications ─────────────────────── */}
        <Card className="border-warning/40">
          <CardHeader>
            <CardTitle className="text-base">{wording.title}</CardTitle>
            {wording.intro !== '' && (
              <p className="text-xs text-muted-foreground">{wording.intro}</p>
            )}
          </CardHeader>
          <CardContent className="space-y-3">
            <CertifyRow
              id="cert-ready"
              label={wording.readyLabel}
              hint={wording.readyHint}
              error={errors.jobReady?.message}
              register={register('jobReady')}
            />
            <CertifyRow
              id="cert-access"
              label={wording.accessLabel}
              hint={wording.accessHint}
              error={errors.truckAccessible?.message}
              register={register('truckAccessible')}
            />
            <CertifyRow
              id="cert-clean"
              label={wording.cleanLabel}
              hint={wording.cleanHint}
              error={errors.freeOfContaminants?.message}
              register={register('freeOfContaminants')}
            />
          </CardContent>
        </Card>

        {/* ── The estimate, administrators only ─────────────────────────── */}
        {canSeePricing && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <CircleDollarSignIcon aria-hidden className="size-4 text-muted-foreground" />
                Estimated cost
              </CardTitle>
            </CardHeader>
            <CardContent>
              {quoteDraft === null ? (
                <p className="text-sm text-muted-foreground">
                  {areaRequired
                    ? 'Choose the suburb and enter the square metres for an estimate.'
                    : kgPriced
                      ? 'Choose the suburb and enter the kg for an estimate.'
                      : 'Choose the suburb for an estimate.'}
                </p>
              ) : quote.isPending ? (
                <Spinner label="Pricing" />
              ) : quote.error ? (
                <p className="text-sm text-muted-foreground">
                  We could not price this right now. You can still book — the invoice will use your
                  agreed rates.
                </p>
              ) : quote.data ? (
                <div className="space-y-2">
                  <OutOfAreaNotice outOfArea={quote.data.outOfArea} />
                  <dl className="space-y-1 text-sm">
                    {quote.data.lines.map((line) => (
                      <div key={line.code} className="flex justify-between gap-4">
                        <dt className="min-w-0 truncate text-muted-foreground">
                          {line.description}
                          {line.quantity !== 1 && (
                            <span className="ml-1 text-xs">
                              ({line.quantity.toLocaleString('en-AU')} ×{' '}
                              {formatMoney(line.unitRate)})
                            </span>
                          )}
                        </dt>
                        <dd className="shrink-0 tabular-nums">{formatMoney(line.amount)}</dd>
                      </div>
                    ))}
                    <div className="flex justify-between border-t border-border pt-1.5">
                      <dt className="font-medium">Total inc GST</dt>
                      <dd className="font-display text-lg font-semibold tabular-nums">
                        {formatMoney(quote.data.totalIncGst)}
                      </dd>
                    </div>
                  </dl>
                  {quote.data.caveat !== null && (
                    <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                      <InfoIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
                      {quote.data.caveat}
                    </p>
                  )}
                </div>
              ) : null}
            </CardContent>
          </Card>
        )}

        {/* Sticky on phones so the action is always in thumb reach — this form
            is long, and scrolling back up to submit is the friction M5.1 exists
            to remove. */}
        <div className="sticky bottom-20 z-10 flex flex-wrap items-center justify-end gap-3 rounded-xl border border-border bg-card/95 p-3 backdrop-blur md:static md:border-0 md:bg-transparent md:p-0 md:backdrop-blur-none">
          <Link
            to="/portal"
            className="text-sm text-muted-foreground underline-offset-4 hover:underline"
          >
            Cancel
          </Link>
          <Button type="submit" size="lg" disabled={isSubmitting} className="min-w-40">
            {isSubmitting && <Spinner label="Booking" />}
            <PackageIcon aria-hidden />
            Book pickup
          </Button>
        </div>
      </form>
    </div>
  );
}

/**
 * One certification row.
 *
 * The error sits under its own checkbox rather than in a summary, because with
 * three near-identical confirmations a shared error message cannot tell you
 * which one you missed.
 */
function CertifyRow({
  id,
  label,
  hint,
  error,
  register,
}: {
  id: string;
  label: string;
  hint: string;
  error: string | undefined;
  register: ReturnType<ReturnType<typeof useForm<FormValues>>['register']>;
}) {
  return (
    <div>
      <div className="flex items-start gap-3">
        <Checkbox
          id={id}
          aria-invalid={error !== undefined}
          aria-describedby={error ? `${id}-error` : hint !== '' ? `${id}-hint` : undefined}
          {...register}
        />
        <div className="min-w-0">
          <Label htmlFor={id} className="font-normal">
            {label}
          </Label>
          {hint !== '' && (
            <p id={`${id}-hint`} className="text-xs text-muted-foreground">
              {hint}
            </p>
          )}
        </div>
        {error === undefined && (
          <CheckCircle2Icon aria-hidden className="ml-auto size-4 shrink-0 text-transparent" />
        )}
      </div>
      {error !== undefined && (
        <p
          id={`${id}-error`}
          role="alert"
          className="mt-1 ml-7 text-xs font-medium text-destructive"
        >
          {error}
        </p>
      )}
    </div>
  );
}
