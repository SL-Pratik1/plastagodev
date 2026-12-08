import {
  ACCOUNT_TYPES,
  ACCOUNT_TYPE_DESCRIPTIONS,
  ACCOUNT_TYPE_LABELS,
  AccountDraftSchema,
  AccountTypeSchema,
  CAPTURE_MODES,
  CAPTURE_MODE_LABELS,
  CERTIFICATE_DELIVERIES,
  CERTIFICATE_DELIVERY_LABELS,
  CERTIFICATE_TYPES,
  CERTIFICATE_TYPE_LABELS,
  PO_POLICIES,
  PO_POLICY_LABELS,
  type AccountType,
} from '@plastago/shared';
import {
  Alert,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  Field,
  Input,
  Select,
  Spinner,
  Textarea,
  useToast,
} from '@plastago/ui';
import { zodResolver } from '@hookform/resolvers/zod';
import { BuildingIcon } from 'lucide-react';
import { useEffect } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import * as z from 'zod';
import { Link, useNavigate } from 'react-router';
import { PageHeader } from '@/components/page-header';
import { useActiveBrands } from '@/features/brands/queries';
import { useCreateCustomer } from '@/features/customers/queries';
import { useRateCardOptions, useSelectableZones } from '@/features/lookups/queries';
import { normaliseAbnInput } from '@/lib/format';
import { describeError } from '@/lib/error-message';
import { isServiceError } from '@/services/service-error';

/**
 * Create an account directly, with no lead behind it.
 *
 * ── Why this screen exists ────────────────────────────────────────────────
 * Matt, 6:10: *"we also need the ability to create customer accounts manually
 * without going through the lead and invite process. For the larger builders
 * like Clarendon Homes, they won't go through… we'll just create the account for
 * them and give them the details."*
 *
 * The lead queue was built to stop enquiries being typed straight in as jobs. It
 * was never meant to be the only door into the customer list, and for the
 * accounts that matter most it is the wrong door: the relationship was
 * negotiated in a meeting months ago, and inventing a lead so it can be closed
 * the same minute is paperwork that describes nothing.
 *
 * ── Why the invitation is OFF by default here ─────────────────────────────
 * That is the difference between this screen and the conversion. Matt, 6:36:
 * *"they won't go through create your own account — we'll just create the
 * account for them."* A builder whose terms were signed in a contract does not
 * need the self-serve onboarding, and sending it would ask them to accept
 * conditions their legal team already negotiated.
 */
/**
 * The form's schema: the API's, plus the two fields that must be CHOSEN.
 *
 * ── Why these two open empty ──────────────────────────────────────────────
 * Both used to be pre-filled — the rate card as `default`, the type as
 * `builder` — and both are decisions nothing later asks about again. A rate
 * card is what every invoice on the account is computed from, so an unnoticed
 * default is a pricing incident that surfaces a month later as an invoice nobody
 * can explain. The type decides whether the customer gets site supervisors and
 * which booking form they see (Matt, 21:55).
 *
 * The conversion dialog has always forced both. This is the same rule, so the
 * two doors into the customer list cannot produce differently-configured
 * accounts.
 */
const CustomerFormSchema = AccountDraftSchema.extend({
  accountType: z.literal('').or(AccountTypeSchema),
  rateCardId: z.string(),
  /*
   * Overridden to a plain string so '' is representable in the form.
   *
   * ⚠️ It used to default to Sydney, because a constant was lying around to
   * default to. The same argument the file already makes for `accountType` and
   * `rateCardId` applies here: the zone decides the service charge and the
   * per-m² rate on every invoice, so an unnoticed default is a pricing incident
   * that surfaces a month later as an invoice nobody can explain.
   *
   * It also solves the ordering problem outright — '' is valid before the zone
   * list loads and after, so `defaultValues` never has to wait on a fetch.
   */
  primaryZoneId: z.string(),
  // '' until the brands load — and the message below is the office's, not "24-character hex".
  brandId: z.string(),
}).superRefine((values, ctx) => {
  if (values.brandId === '') {
    ctx.addIssue({
      code: 'custom',
      path: ['brandId'],
      message: 'Choose the brand this customer trades with.',
    });
  }
  if (values.primaryZoneId === '') {
    ctx.addIssue({
      code: 'custom',
      path: ['primaryZoneId'],
      message: 'Choose the primary zone. The service charge and the per-m² rate both vary by zone.',
    });
  }

  if (values.accountType === '') {
    ctx.addIssue({
      code: 'custom',
      path: ['accountType'],
      message:
        'Choose builder or contractor. It decides whether they get site supervisors and which booking form they see.',
    });
  }

  if (values.rateCardId === '') {
    ctx.addIssue({
      code: 'custom',
      path: ['rateCardId'],
      message: 'Choose the rate card. Every invoice for this customer is priced from it.',
    });
  }
});

type CustomerForm = z.input<typeof CustomerFormSchema>;

export function AdminCustomerCreatePage() {
  const toast = useToast();
  const navigate = useNavigate();
  const create = useCreateCustomer();

  /*
   * The rate cards, loaded (M6.1).
   *
   * Falling back to an empty list rather than gating the page on a spinner: the
   * rest of this form is usable while seven rows arrive, and the server refuses
   * a card that does not exist anyway — so an empty dropdown fails safe instead
   * of silently assigning the default.
   */
  const rateCards = useRateCardOptions().data ?? [];
  /* Live zones only: a new customer is never assigned to a retired one. */
  const zones = useSelectableZones();

  const activeBrands = useActiveBrands();

  const {
    register,
    handleSubmit,
    control,
    getFieldState,
    formState: { errors, isSubmitting },
    setError,
    setValue,
  } = useForm<CustomerForm, unknown, z.output<typeof CustomerFormSchema>>({
    resolver: zodResolver(CustomerFormSchema),
    mode: 'onTouched',
    defaultValues: {
      customerCode: '',
      legalName: '',
      abn: '',
      // Empty, not 'builder' — see `CustomerFormSchema`.
      accountType: '',
      // Filled in from the first trading brand once the brands load — see below.
      brandId: '',
      // Empty, not 'default' — see `CustomerFormSchema`.
      rateCardId: '',
      poPolicy: 'not-required',
      captureMode: 'area-only',
      paymentTermsDays: 7,
      primaryZoneId: '',
      accountsContactName: '',
      accountsContactEmail: '',
      sendInvitation: false,
      notes: '',
      receivesCertificates: false,
      certificateDelivery: 'email',
      // One box, comma-separated — the schema splits it into the list.
      certificateEmails: '',
      certificateType: 'm2-and-kg',
    },
  });

  // `useWatch` rather than `watch` — the latter re-renders on every keystroke
  // in the form, and the React Compiler skips a component that calls it.
  const accountType = useWatch({ control, name: 'accountType' });
  const sendInvitation = useWatch({ control, name: 'sendInvitation' });
  const receivesCertificates = useWatch({ control, name: 'receivesCertificates' });
  const certificateDelivery = useWatch({ control, name: 'certificateDelivery' });
  const brandId = useWatch({ control, name: 'brandId' });

  /*
   * A brand's payment terms are the STARTING value for its new customers
   * (2 Nov) — so choosing a brand fills them in, unless somebody has already
   * typed this customer's own. Each customer can still differ, as before.
   */
  const applyBrand = (id: string) => {
    const brand = activeBrands.find((candidate) => candidate.id === id);
    if (brand && !getFieldState('paymentTermsDays').isDirty) {
      setValue('paymentTermsDays', brand.paymentTermsDays);
    }
  };

  /*
   * The first trading brand, once the list has loaded. With one brand the
   * picker is hidden and this IS the choice; with several it is a sensible
   * start. Only while nothing is chosen, so a pick is never overwritten.
   */
  const firstBrand = activeBrands[0];
  useEffect(() => {
    if (brandId !== '' || !firstBrand) return;
    setValue('brandId', firstBrand.id);
    if (!getFieldState('paymentTermsDays').isDirty) {
      setValue('paymentTermsDays', firstBrand.paymentTermsDays);
    }
  }, [brandId, firstBrand, setValue, getFieldState]);

  const submit = handleSubmit(async (values) => {
    try {
      /*
       * The cast is safe: `CustomerFormSchema` has already rejected `''`, so by
       * the time the resolver hands values over, the type has been chosen.
       */
      const receivesCertificates = values.receivesCertificates ?? false;
      const { account, welcome } = await create.mutateAsync({
        ...values,
        accountType: values.accountType as AccountType,
        receivesCertificates,
        // Only kept when ticked — an unticked box should not save a hidden address.
        certificateEmails: receivesCertificates ? values.certificateEmails : [],
      });

      /*
       * ⚠️ What the send ACTUALLY did, never what was asked for.
       *
       * This used to announce "an onboarding link is on its way" whenever the
       * box was ticked — and nothing was ever sent, because the endpoint did not
       * send it. A cheerful message over a failed provider is how a customer
       * ends up waiting for an email nobody knows never left.
       */
      if (welcome === null) {
        toast.success(
          `${account.name} created as ${account.code}`,
          'No invitation sent — their terms are handled off-system.',
        );
      } else if (welcome.outcome === 'sent' || welcome.outcome === 'duplicate') {
        toast.success(
          `${account.name} created as ${account.code}`,
          `Onboarding link emailed to ${welcome.toMasked ?? 'their accounts contact'}.`,
        );
      } else {
        toast.warning(
          `${account.name} created as ${account.code}, but the invitation did not send`,
          `${welcome.detail ?? 'The email did not go out'} — tell them their customer code by phone; they can sign in as soon as they have it.`,
        );
      }

      await navigate(`/admin/customers/${account.id}`);
    } catch (caught) {
      if (isServiceError(caught) && Object.keys(caught.fieldErrors).length > 0) {
        for (const [field, message] of Object.entries(caught.fieldErrors)) {
          setError(field as keyof CustomerForm, { type: 'server', message });
        }
        return;
      }
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  });

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageHeader
        title="New customer"
        description="For an account we already have a relationship with. Enquiries belong in the lead queue."
        actions={
          <Link
            to="/admin/queues/leads"
            className="text-sm text-primary underline underline-offset-4"
          >
            This is an enquiry →
          </Link>
        }
      />

      <form onSubmit={(event) => void submit(event)} className="space-y-6" noValidate>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <BuildingIcon aria-hidden className="size-4 text-muted-foreground" />
              The business
            </CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field
              id="cc-code"
              label="Customer code"
              required
              error={errors.customerCode?.message}
              hint="Three letters then three digits — CLA001. It appears on every invoice."
            >
              {(aria) => (
                <Input
                  {...aria}
                  className="font-mono"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="NEW001"
                  {...register('customerCode', {
                    /*
                     * ⚠️ The VALUE, not a text-transform.
                     *
                     * This field used to carry `uppercase` as a CSS class, so a
                     * typed "abc001" showed as ABC001 and was submitted as
                     * abc001 — rejected by a rule the screen appeared to be
                     * meeting. Stripping punctuation as well means a pasted
                     * "BEL-001" arrives as BEL001 rather than as an error.
                     */
                    onChange: (event: { target: { value: string } }) => {
                      setValue(
                        'customerCode',
                        event.target.value
                          .toUpperCase()
                          .replace(/[^A-Z0-9]/g, '')
                          .slice(0, 6),
                      );
                    },
                  })}
                />
              )}
            </Field>

            <Field
              id="cc-name"
              label="Registered company name"
              required
              error={errors.legalName?.message}
            >
              {(aria) => (
                <Input {...aria} placeholder="Clarendon Homes" {...register('legalName')} />
              )}
            </Field>

            <Field id="cc-abn" label="ABN" required error={errors.abn?.message}>
              {(aria) => (
                <Input
                  {...aria}
                  inputMode="numeric"
                  className="font-mono"
                  placeholder="61004213771"
                  {...register('abn', {
                    // Digits only, capped at eleven — the resolver still decides
                    // whether the number passes the ATO checksum.
                    onChange: (event: { target: { value: string } }) => {
                      setValue('abn', normaliseAbnInput(event.target.value));
                    },
                  })}
                />
              )}
            </Field>

            <Field
              id="cc-zone"
              label="Primary zone"
              required
              error={errors.primaryZoneId?.message}
              hint="Where most of their work is. Each job is still zoned by its own address."
            >
              {(aria) => (
                <Select {...aria} {...register('primaryZoneId')} disabled={zones.length === 0}>
                  <option value="" disabled>
                    Choose a zone…
                  </option>
                  {zones.map((zone) => (
                    <option key={zone.value} value={zone.value}>
                      {zone.label}
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            {/*
              Builder or contractor decides whether they get site supervisors and
              whether their booking form asks for area and bags (Matt, 21:55). It
              is the first thing to get right, not a detail.
            */}
            <Field
              id="cc-type"
              label="Type"
              required
              error={errors.accountType?.message}
              hint={
                accountType
                  ? ACCOUNT_TYPE_DESCRIPTIONS[accountType]
                  : 'Decides site supervisors and which booking form they get.'
              }
            >
              {(aria) => (
                <Select {...aria} {...register('accountType')}>
                  <option value="" disabled>
                    Choose builder or contractor…
                  </option>
                  {ACCOUNT_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {ACCOUNT_TYPE_LABELS[type]}
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            {/*
              Matt, 6 Nov: the FREIGHT ITEM decides the brand on an invoice and
              certificate, not the customer — one customer can have both. So
              the customer is no longer asked: every new one is saved on the
              business's own brand (the first trading one, set above), which
              only supplies their starting payment terms. Shown only if that
              ever fails, so an error never sits on a hidden field.
            */}
            {errors.brandId && (
              <Field id="cc-brand" label="Brand" required error={errors.brandId?.message}>
                {(aria) => (
                  <Select
                    {...aria}
                    {...register('brandId', {
                      onChange: (event: { target: { value: string } }) => {
                        applyBrand(event.target.value);
                      },
                    })}
                  >
                    {brandId === '' && <option value="">Choose a brand</option>}
                    {activeBrands.map((brand) => (
                      <option key={brand.id} value={brand.id}>
                        {brand.name}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Commercial terms</CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {/*
              A wrong rate card is a pricing incident, not a typo — every invoice
              on the account is computed from it. Nothing here is defaulted
              silently for that reason.
            */}
            <Field
              id="cc-rate-card"
              label="Rate card"
              required
              error={errors.rateCardId?.message}
              hint="Every invoice for this customer is priced from it."
            >
              {(aria) => (
                <Select {...aria} {...register('rateCardId')}>
                  <option value="" disabled>
                    Choose a rate card…
                  </option>
                  {/*
                    Loaded, not hardcoded. Rate cards are records an
                    administrator creates on the Pricing tab, so a card added
                    this morning has to be selectable this afternoon — a
                    compile-time list could only ever offer the ones that
                    shipped.
                  */}
                  {rateCards.map((card) => (
                    <option key={card.value} value={card.value}>
                      {card.label}
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            <Field
              id="cc-terms"
              label="Payment terms"
              required
              error={errors.paymentTermsDays?.message}
              hint="Days. Starts at the brand's standard terms."
            >
              {(aria) => (
                <Input
                  {...aria}
                  type="number"
                  min={0}
                  max={90}
                  {...register('paymentTermsDays', { valueAsNumber: true })}
                />
              )}
            </Field>

            <Field id="cc-po" label="PO policy" required error={errors.poPolicy?.message}>
              {(aria) => (
                <Select {...aria} {...register('poPolicy')}>
                  {PO_POLICIES.map((policy) => (
                    <option key={policy} value={policy}>
                      {PO_POLICY_LABELS[policy]}
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            <Field
              id="cc-capture"
              label="What the customer sees"
              required
              error={errors.captureMode?.message}
              hint="Drivers weigh every bagged job. m² and kg shows those weights to this customer, and certificates need it. A job charged per kg always shows its kg."
            >
              {(aria) => (
                <Select {...aria} {...register('captureMode')}>
                  {CAPTURE_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {CAPTURE_MODE_LABELS[mode]}
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            {/* Matt, 21 Oct — certificates go "only to certain customers". */}
            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3 sm:col-span-2">
              <Checkbox
                id="cc-certificates"
                className="mt-0.5"
                {...register('receivesCertificates')}
              />
              <span>
                <span className="block text-sm font-medium">Receives certificates</span>
                <span className="block text-xs text-muted-foreground">
                  A Certificate of Recycling is issued after each crane-weighed pickup. Needs m² +
                  kg above.
                </span>
              </span>
            </label>

            {receivesCertificates && (
              <>
                {/* Matt, 16 Nov — "2 different types of recycling certificates". */}
                <Field
                  id="cc-certificate-type"
                  label="Certificate shows"
                  error={errors.certificateType?.message}
                  hint="A certificate covering a pickup with no m² — a hook bin, say — shows kg only."
                  className="sm:col-span-2"
                >
                  {(aria) => (
                    <Select {...aria} {...register('certificateType')}>
                      {CERTIFICATE_TYPES.map((type) => (
                        <option key={type} value={type}>
                          {CERTIFICATE_TYPE_LABELS[type]}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>

                {/* Matt, 2 Nov — some customers only want them in the portal. */}
                <Field
                  id="cc-certificate-delivery"
                  label="How certificates reach them"
                  error={errors.certificateDelivery?.message}
                  className="sm:col-span-2"
                >
                  {(aria) => (
                    <Select {...aria} {...register('certificateDelivery')}>
                      {CERTIFICATE_DELIVERIES.map((delivery) => (
                        <option key={delivery} value={delivery}>
                          {CERTIFICATE_DELIVERY_LABELS[delivery]}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>

                <Field
                  id="cc-certificate-email"
                  label="Certificates emailed to"
                  required={certificateDelivery === 'email'}
                  error={errors.certificateEmails?.message}
                  hint={
                    certificateDelivery === 'email'
                      ? 'Separate several with commas. Often a sustainability or ESG mailbox, not accounts.'
                      : 'Optional — used only if you resend one. Separate several with commas.'
                  }
                  className="sm:col-span-2"
                >
                  {(aria) => (
                    <Input
                      {...aria}
                      inputMode="email"
                      placeholder="esg@company.com.au, site@company.com.au"
                      {...register('certificateEmails')}
                    />
                  )}
                </Field>
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Accounts contact</CardTitle>
            <CardDescription>
              Gets their invoices. Add more people, and who gets the pickup emails, on the
              customer’s Contacts tab afterwards.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field
              id="cc-contact-name"
              label="Who handles their invoices"
              error={errors.accountsContactName?.message}
            >
              {(aria) => (
                <Input {...aria} placeholder="Marcus Webb" {...register('accountsContactName')} />
              )}
            </Field>

            <Field
              id="cc-contact-email"
              label="Invoices emailed to"
              error={errors.accountsContactEmail?.message}
            >
              {(aria) => (
                <Input
                  {...aria}
                  type="email"
                  inputMode="email"
                  placeholder="ap@company.com.au"
                  {...register('accountsContactEmail')}
                />
              )}
            </Field>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Terms and conditions</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {/*
              Off by default, and that is the whole point of this screen.
              Matt, 6:36: *"they won't go through create your own account — we'll
              just create the account for them and give them the details."*
            */}
            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3">
              <Checkbox id="cc-invite" className="mt-0.5" {...register('sendInvitation')} />
              <span>
                <span className="block text-sm font-medium">Email them the onboarding link</span>
                <span className="block text-xs text-muted-foreground">
                  On first sign-in they complete their company details and the director’s guarantee,
                  and sign the terms and conditions. Leave this off for a customer already covered
                  by a signed contract. Needs an accounts contact email above — there is nowhere
                  else to send it.
                </span>
              </span>
            </label>

            {!sendInvitation && (
              <Alert variant="neutral" title="Recorded as agreed off-system">
                The account opens ready to trade. Nothing will chase them for a director&rsquo;s
                guarantee, because you are saying one already exists.
              </Alert>
            )}

            <Field id="cc-notes" label="Notes" error={errors.notes?.message}>
              {(aria) => (
                <Textarea
                  {...aria}
                  rows={3}
                  placeholder="Anything the office should know about this account."
                  {...register('notes')}
                />
              )}
            </Field>
          </CardContent>
        </Card>

        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={isSubmitting}>
            {isSubmitting ? <Spinner label="Creating" /> : null}
            Create account
          </Button>
          <Link
            to="/admin/customers"
            className="text-sm text-muted-foreground underline underline-offset-4"
          >
            Cancel
          </Link>
        </div>
      </form>
    </div>
  );
}
