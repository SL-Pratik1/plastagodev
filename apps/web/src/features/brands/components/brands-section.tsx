import { zodResolver } from '@hookform/resolvers/zod';
import {
  BrandWriteSchema,
  standardCertificateOutcome,
  type Brand,
  type BrandWrite,
  type BrandWriteInput,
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
  Skeleton,
  Spinner,
  Switch,
  Textarea,
  useToast,
} from '@plastago/ui';
import {
  ArchiveIcon,
  EyeIcon,
  ImageIcon,
  PenLineIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
  UploadIcon,
} from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { usePreviewCertificate } from '@/features/reports/queries';
import { describeError } from '@/lib/error-message';
import { isServiceError } from '@/services/service-error';
import type { BrandImageSlot } from '@/services/types';
import {
  useArchiveBrand,
  useBrands,
  useCreateBrand,
  useRemoveBrandImage,
  useRestoreBrand,
  useUpdateBrand,
  useUploadBrandImage,
} from '../queries';

/**
 * Settings → Brands (Matt, 2 Nov).
 *
 * *"Brand information should contain Company Name, Logo, Brand Colour, ABN,
 * Address, Phone, Email, Bank Account information, Invoice Prefix, Payment
 * Terms, Payment Terms wording and Footer Text."* Each brand's documents print
 * its own set; nothing here is shared between brands except the invoice NUMBER,
 * which comes from one counter for the whole business.
 *
 * ⚠️ A brand is archived, never deleted: old jobs and invoices point at it.
 */
export function BrandsSection() {
  const { data, error, isPending, refetch } = useBrands();
  /** `'new'` while adding, a brand id while editing, null when closed. */
  const [editing, setEditing] = useState<string | null>(null);
  const [archiving, setArchiving] = useState<Brand | null>(null);
  const toast = useToast();
  const archive = useArchiveBrand();
  const restore = useRestoreBrand();
  const previewCertificate = usePreviewCertificate();

  if (error) {
    const described = describeError(error);
    return (
      <Card>
        <ErrorState
          title={described.title}
          description={described.detail}
          onRetry={() => void refetch()}
        />
      </Card>
    );
  }

  if (isPending) {
    return (
      <Card className="p-5">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="mt-4 h-32 w-full" />
      </Card>
    );
  }

  /*
   * The dialog reads the brand from the LIVE list, not from a copy taken when
   * it opened — so an image uploaded inside it shows at once. Its form fields
   * are seeded once, on mount, and never reset by that refresh.
   */
  const editingBrand =
    editing === null || editing === 'new' ? null : data.find((b) => b.id === editing);

  const submitArchive = async () => {
    if (!archiving) return;
    try {
      await archive.mutateAsync(archiving.id);
      toast.success(`${archiving.name} archived`, 'It is no longer offered for freight items.');
      setArchiving(null);
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const showCertificatePreview = async (brand: Brand) => {
    /*
     * The tab is reserved DURING the click, before the await — opening it once
     * the render is back is what a popup blocker silently refuses. The same
     * trap the invoice template preview documents.
     */
    const reserved = window.open('', '_blank');
    try {
      const rendered = await previewCertificate.mutateAsync(brand.id);
      if (reserved) {
        reserved.opener = null;
        reserved.location.href = rendered.url;
      } else {
        toast.error('The preview could not be opened', 'Allow pop-ups for this site, then retry.');
      }
    } catch (caught) {
      reserved?.close();
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const submitRestore = async (brand: Brand) => {
    try {
      await restore.mutateAsync(brand.id);
      toast.success(`${brand.name} restored`);
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle>Brands</CardTitle>
          <CardDescription>
            Each brand prints its own logo, company details, bank account, invoice prefix and
            payment terms on its invoices and certificates.
          </CardDescription>
        </div>
        <Button
          size="sm"
          onClick={() => {
            setEditing('new');
          }}
        >
          <PlusIcon aria-hidden />
          Add brand
        </Button>
      </CardHeader>

      <CardContent className="p-0">
        <ul className="divide-y divide-border">
          {data.map((brand) => (
            <li
              key={brand.id}
              className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 items-center gap-3">
                <span className="flex size-12 shrink-0 items-center justify-center rounded-md border border-border bg-muted/30 p-1">
                  {brand.logoUrl ? (
                    <img
                      src={brand.logoUrl}
                      alt=""
                      className="max-h-full max-w-full object-contain"
                    />
                  ) : (
                    <span
                      aria-hidden
                      className="size-6 rounded-full"
                      style={{ backgroundColor: brand.colour }}
                    />
                  )}
                </span>
                <span className="min-w-0">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{brand.name}</span>
                    {!brand.active && <Badge variant="outline">Archived</Badge>}
                  </span>
                  <span className="block truncate text-sm text-muted-foreground">
                    {brand.companyName || 'No company name yet'}
                    {' · '}
                    {brand.invoicePrefix === ''
                      ? 'plain invoice numbers'
                      : `invoices ${brand.invoicePrefix}-…`}
                    {' · '}
                    {/* Matt, 6 Nov: the freight item, not the customer, picks the brand. */}
                    {brand.freightItemCount === 1
                      ? '1 freight item'
                      : `${String(brand.freightItemCount)} freight items`}
                  </span>
                </span>
              </div>

              <div className="flex shrink-0 flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setEditing(brand.id);
                  }}
                >
                  <PenLineIcon aria-hidden />
                  Edit
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={previewCertificate.isPending}
                  onClick={() => void showCertificatePreview(brand)}
                  aria-label={`Preview a ${brand.name} certificate`}
                >
                  <EyeIcon aria-hidden />
                  Preview certificate
                </Button>
                {brand.active ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setArchiving(brand);
                    }}
                  >
                    <ArchiveIcon aria-hidden />
                    Archive
                  </Button>
                ) : (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={restore.isPending}
                    onClick={() => void submitRestore(brand)}
                  >
                    <RotateCcwIcon aria-hidden />
                    Restore
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      </CardContent>

      {/* Waits for its brand: a form seeded before the brand is known would open blank. */}
      {(editing === 'new' || editingBrand) && (
        <BrandFormDialog
          key={editing}
          brand={editingBrand ?? null}
          onClose={() => {
            setEditing(null);
          }}
          onCreated={(created) => {
            /*
             * Only when an image did NOT upload: the brand is saved, so its own
             * window — where each image uploads on its own — takes the retry.
             */
            setEditing(created.id);
          }}
        />
      )}

      <ConfirmDialog
        open={archiving !== null}
        onCancel={() => {
          setArchiving(null);
        }}
        onConfirm={() => void submitArchive()}
        title={`Archive ${archiving?.name ?? 'this brand'}?`}
        description="It will no longer be offered for freight items, staff or templates. Its jobs and invoices keep it, and you can restore it at any time."
        confirmLabel="Archive brand"
        pending={archive.isPending}
      />
    </Card>
  );
}

/* ── The form ────────────────────────────────────────────────────────────── */

/**
 * A new brand's payment wording, as real text rather than a placeholder.
 *
 * ⚠️ It was the placeholder: grey text in an empty box reads as filled in, so a
 * brand was saved believing its invoices said this — and they printed nothing.
 */
const STANDARD_PAYMENT_WORDING =
  'Payment due within {days} days of the invoice date. Please quote the invoice number as your reference.';

const EMPTY: BrandWriteInput = {
  name: '',
  companyName: '',
  abn: '',
  address: '',
  phone: '',
  email: '',
  colour: '#1a4d3a',
  invoicePrefix: '',
  paymentTermsDays: 7,
  paymentTermsText: STANDARD_PAYMENT_WORDING,
  footerText: '',
  bankAccountName: '',
  bankBsb: '',
  bankAccount: '',
  showGbcaBadge: false,
  certificateOutcomeText: '',
};

function valuesOf(brand: Brand): BrandWriteInput {
  return {
    name: brand.name,
    companyName: brand.companyName,
    abn: brand.abn,
    address: brand.address,
    phone: brand.phone,
    email: brand.email,
    colour: brand.colour,
    invoicePrefix: brand.invoicePrefix,
    paymentTermsDays: brand.paymentTermsDays,
    paymentTermsText: brand.paymentTermsText,
    footerText: brand.footerText,
    bankAccountName: brand.bankAccountName,
    bankBsb: brand.bankBsb,
    bankAccount: brand.bankAccount,
    showGbcaBadge: brand.showGbcaBadge,
    certificateOutcomeText: brand.certificateOutcomeText,
  };
}

interface BrandFormDialogProps {
  /** Null while adding. */
  brand: Brand | null;
  onClose: () => void;
  onCreated: (brand: Brand) => void;
}

function BrandFormDialog({ brand, onClose, onCreated }: BrandFormDialogProps) {
  const toast = useToast();
  const create = useCreateBrand();
  const update = useUpdateBrand();
  const upload = useUploadBrandImage();
  /** Images picked while ADDING — held here until the brand exists to take them. */
  const [pending, setPending] = useState<PendingImages>(NO_PENDING);

  const {
    register,
    control,
    handleSubmit,
    setError,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<BrandWriteInput, unknown, BrandWrite>({
    resolver: zodResolver(BrandWriteSchema),
    // Seeded ONCE, on mount — see the note on the live brand in the section above.
    defaultValues: brand ? valuesOf(brand) : EMPTY,
    mode: 'onTouched',
  });

  const prefix = useWatch({ control, name: 'invoicePrefix' }).trim();
  const colour = useWatch({ control, name: 'colour' });
  // The standard outcome wording is written in the brand's name, as it is typed.
  const name = useWatch({ control, name: 'name' });

  /** Adding only — an existing brand's images upload on their own, in `BrandImageField`. */
  const choosePending = async (slot: BrandImageSlot, file: File) => {
    const problem = imageProblem(file);
    if (problem) {
      toast.error(problem.title, problem.detail);
      return;
    }
    try {
      const previewUrl = await readAsDataUrl(file);
      setPending((current) => ({ ...current, [slot]: { file, previewUrl } }));
      // Choosing the badge is choosing to print it. The switch below turns it off.
      if (slot === 'gbca-badge') setValue('showGbcaBadge', true, { shouldDirty: true });
    } catch {
      toast.error('That image could not be read', 'Choose it again, or try another file.');
    }
  };

  const dropPending = (slot: BrandImageSlot) => {
    setPending((current) => ({ ...current, [slot]: null }));
    // No badge, nothing to print — the server would refuse the switch on.
    if (slot === 'gbca-badge') setValue('showGbcaBadge', false, { shouldDirty: true });
  };

  const onSubmit = async (values: BrandWrite) => {
    let created: Brand;
    try {
      if (brand) {
        await update.mutateAsync({ id: brand.id, input: values });
        toast.success(`${values.name} saved`, 'The next invoice and certificate will use it.');
        onClose();
        return;
      }
      /*
       * Created with the badge OFF: the server refuses it on before the image
       * exists, and the image cannot exist before the brand does. It is turned
       * on below, once the badge has landed.
       */
      created = await create.mutateAsync({ ...values, showGbcaBadge: false });
    } catch (caught) {
      // Field errors land on their fields — a name or prefix clash is server-only.
      if (isServiceError(caught) && Object.keys(caught.fieldErrors).length > 0) {
        for (const [field, message] of Object.entries(caught.fieldErrors)) {
          setError(field as keyof BrandWriteInput, { type: 'server', message });
        }
        return;
      }
      const described = describeError(caught);
      toast.error(described.title, described.detail);
      return;
    }

    /*
     * ⚠️ From here the brand EXISTS. Nothing below may report "not added" —
     * a retry of the whole form would trip over its own name and prefix.
     */
    const failed: BrandImageSlot[] = [];
    for (const slot of IMAGE_SLOTS) {
      const image = pending[slot];
      if (!image) continue;
      try {
        await upload.mutateAsync({ id: created.id, slot, file: image.file });
      } catch {
        failed.push(slot);
      }
    }

    let badgeSwitchFailed = false;
    if (values.showGbcaBadge && pending['gbca-badge'] && !failed.includes('gbca-badge')) {
      try {
        await update.mutateAsync({ id: created.id, input: values });
      } catch {
        badgeSwitchFailed = true;
      }
    }

    if (failed.length === 0 && !badgeSwitchFailed) {
      toast.success(`${created.name} added`, 'The next invoice and certificate will use it.');
      onClose();
      return;
    }

    const nouns = failed.map((slot) => IMAGE_COPY[slot].noun);
    toast.warning(
      `${created.name} added — but not everything saved`,
      nouns.length > 0
        ? `The ${nouns.join(' and ')} did not upload. Upload ${nouns.length === 1 ? 'it' : 'them'} again here.`
        : 'The GBCA badge did not switch on. Switch it on here and save.',
    );
    onCreated(created);
  };

  // An existing brand's badge is uploaded; a new one's is only chosen so far.
  const hasBadge = brand ? brand.gbcaBadgeUrl !== null : pending['gbca-badge'] !== null;

  return (
    <Dialog
      open
      onClose={isSubmitting ? () => undefined : onClose}
      title={brand ? `Edit ${brand.name}` : 'Add a brand'}
      description="What this brand's invoices and certificates print. A blank field is left off the page."
      size="lg"
      dismissible={!isSubmitting}
      footer={
        <>
          <Button
            variant="outline"
            onClick={onClose}
            disabled={isSubmitting}
            className="w-full sm:w-auto"
          >
            Cancel
          </Button>
          <Button
            form="brand-form"
            type="submit"
            disabled={isSubmitting}
            className="w-full sm:w-auto"
          >
            {isSubmitting && <Spinner className="text-current" />}
            {brand ? 'Save changes' : 'Add brand'}
          </Button>
        </>
      }
    >
      <div className="space-y-6 py-2">
        {/*
          The images first. An existing brand's upload on their own, straight to
          storage, and take effect the moment they land — they do not wait for
          "Save changes". A NEW brand's are only chosen here, and upload when
          "Add brand" has made somewhere to put them.
        */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {brand
            ? IMAGE_SLOTS.map((slot) => <BrandImageField key={slot} brand={brand} slot={slot} />)
            : IMAGE_SLOTS.map((slot) => (
                <ImageSlotBox
                  key={slot}
                  title={IMAGE_COPY[slot].title}
                  alt={`The chosen ${IMAGE_COPY[slot].noun}`}
                  url={pending[slot]?.previewUrl ?? null}
                  empty={IMAGE_COPY[slot].emptyNew}
                  note="Uploads when you add the brand."
                  disabled={isSubmitting}
                  onChoose={(file) => void choosePending(slot, file)}
                  onRemove={() => {
                    dropPending(slot);
                  }}
                />
              ))}
        </div>

        <form
          id="brand-form"
          onSubmit={(event) => void handleSubmit(onSubmit)(event)}
          className="space-y-6"
          noValidate
        >
          <fieldset className="space-y-4">
            <legend className="text-sm font-semibold">Company</legend>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field id="brand-name" label="Brand name" required error={errors.name?.message}>
                {(aria) => <Input {...aria} {...register('name')} placeholder="e.g. EasyLift" />}
              </Field>
              <Field
                id="brand-company"
                label="Company name"
                error={errors.companyName?.message}
                hint="The legal entity on a tax invoice."
              >
                {(aria) => (
                  <Input
                    {...aria}
                    {...register('companyName')}
                    placeholder="e.g. EasyLift Pty Ltd"
                  />
                )}
              </Field>
              <Field
                id="brand-abn"
                label="ABN"
                error={errors.abn?.message}
                hint="Required on a tax invoice. Without it a customer can refuse to pay."
              >
                {(aria) => <Input {...aria} {...register('abn')} placeholder="11 digits" />}
              </Field>
              <Field id="brand-colour" label="Brand colour" error={errors.colour?.message}>
                {(aria) => (
                  <span className="flex items-center gap-2">
                    <Controller
                      control={control}
                      name="colour"
                      render={({ field }) => (
                        <input
                          type="color"
                          aria-label="Pick the brand colour"
                          value={/^#[0-9a-fA-F]{6}$/.test(field.value) ? field.value : '#1a4d3a'}
                          onChange={field.onChange}
                          className="h-9 w-12 shrink-0 cursor-pointer rounded-md border border-border bg-transparent p-1"
                        />
                      )}
                    />
                    <Input {...aria} {...register('colour')} className="font-mono" maxLength={7} />
                    <span className="sr-only">Current colour {colour}</span>
                  </span>
                )}
              </Field>
            </div>
            <Field id="brand-address" label="Address" error={errors.address?.message}>
              {(aria) => (
                <Input
                  {...aria}
                  {...register('address')}
                  placeholder="Street, suburb, state and postcode"
                />
              )}
            </Field>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field id="brand-phone" label="Phone" error={errors.phone?.message}>
                {(aria) => (
                  <Input {...aria} {...register('phone')} placeholder="e.g. 1300 000 000" />
                )}
              </Field>
              <Field id="brand-email" label="Email" error={errors.email?.message}>
                {(aria) => (
                  <Input
                    {...aria}
                    type="email"
                    {...register('email')}
                    placeholder="e.g. accounts@company.com.au"
                  />
                )}
              </Field>
            </div>
          </fieldset>

          <fieldset className="space-y-4">
            <legend className="text-sm font-semibold">Invoices</legend>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field
                id="brand-prefix"
                label="Invoice prefix"
                error={errors.invoicePrefix?.message}
                hint={
                  prefix === ''
                    ? 'Leave blank for plain numbers, e.g. 104312.'
                    : `Invoices will read ${prefix}-104312.`
                }
              >
                {(aria) => (
                  <Input
                    {...aria}
                    {...register('invoicePrefix')}
                    maxLength={8}
                    placeholder="e.g. PGE"
                    className="font-mono"
                    autoComplete="off"
                    spellCheck={false}
                  />
                )}
              </Field>
              <Field
                id="brand-terms-days"
                label="Payment terms (days)"
                required
                error={errors.paymentTermsDays?.message}
                hint="The starting value for a new customer of this brand."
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
            </div>
            <Field
              id="brand-terms-text"
              label="Payment terms wording"
              error={errors.paymentTermsText?.message}
              hint="Write {days} where the number of days goes — each invoice fills in that customer’s own payment terms, so it always matches the due date."
            >
              {(aria) => (
                <Textarea
                  {...aria}
                  rows={2}
                  {...register('paymentTermsText')}
                  placeholder="Left blank, the invoice prints no payment wording."
                />
              )}
            </Field>
            <Field
              id="brand-footer"
              label="Footer text"
              error={errors.footerText?.message}
              hint="One line, at the foot of every page."
            >
              {(aria) => (
                <Input
                  {...aria}
                  {...register('footerText')}
                  placeholder="One line, e.g. the company name and what it does"
                />
              )}
            </Field>
          </fieldset>

          <fieldset className="space-y-4">
            <legend className="text-sm font-semibold">Bank account</legend>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <Field
                id="brand-bank-name"
                label="Account name"
                error={errors.bankAccountName?.message}
              >
                {(aria) => (
                  <Input
                    {...aria}
                    {...register('bankAccountName')}
                    placeholder="The name the account is held in"
                  />
                )}
              </Field>
              <Field id="brand-bsb" label="BSB" error={errors.bankBsb?.message}>
                {(aria) => <Input {...aria} {...register('bankBsb')} placeholder="e.g. 062-000" />}
              </Field>
              <Field id="brand-account" label="Account number" error={errors.bankAccount?.message}>
                {(aria) => <Input {...aria} {...register('bankAccount')} />}
              </Field>
            </div>
          </fieldset>

          <fieldset className="space-y-2">
            <legend className="text-sm font-semibold">GBCA member badge</legend>
            <Controller
              control={control}
              name="showGbcaBadge"
              render={({ field }) => (
                <div className="flex items-start gap-3">
                  <Switch
                    id="brand-gbca"
                    checked={field.value}
                    disabled={!hasBadge && !field.value}
                    onCheckedChange={field.onChange}
                    aria-label="Show the GBCA member badge"
                  />
                  <label htmlFor="brand-gbca" className="text-sm">
                    Show the GBCA badge on invoices and certificates
                    <span className="block text-xs text-muted-foreground">
                      {hasBadge
                        ? `Prints the badge ${brand ? 'uploaded' : 'chosen'} above.`
                        : `${brand ? 'Upload' : 'Choose'} this year’s badge above first.`}
                    </span>
                  </label>
                </div>
              )}
            />
            {errors.showGbcaBadge?.message && (
              <p className="text-sm text-destructive">{errors.showGbcaBadge.message}</p>
            )}
          </fieldset>

          <fieldset className="space-y-2">
            <legend className="text-sm font-semibold">Certificates</legend>
            <Field
              id="brand-outcome"
              label="Material & recycling outcome"
              error={errors.certificateOutcomeText?.message}
              hint="Start a line with - for a bullet, and put **two stars** around words to make them bold. Leave it blank to print the standard wording shown."
            >
              {(aria) => (
                <Textarea
                  {...aria}
                  rows={7}
                  {...register('certificateOutcomeText')}
                  placeholder={standardCertificateOutcome(name.trim() || 'this brand')}
                />
              )}
            </Field>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                // A starting point to edit, rather than a blank box to retype it into.
                setValue(
                  'certificateOutcomeText',
                  standardCertificateOutcome(name.trim() || 'this brand'),
                  { shouldDirty: true, shouldValidate: true },
                );
              }}
            >
              Start from the standard wording
            </Button>
          </fieldset>
        </form>
      </div>
    </Dialog>
  );
}

/* ── The two images ──────────────────────────────────────────────────────── */

const IMAGE_SLOTS: readonly BrandImageSlot[] = ['logo', 'gbca-badge'];

const IMAGE_COPY: Record<
  BrandImageSlot,
  {
    title: string;
    /** In a sentence — "The logo and GBCA badge did not upload." */
    noun: string;
    empty: string;
    /** While adding, nothing is uploaded yet — only chosen. */
    emptyNew: string;
    removeTitle: string;
    removeBody: string;
    done: string;
  }
> = {
  logo: {
    title: 'Logo',
    noun: 'logo',
    empty: 'No logo — documents print the company name instead.',
    emptyNew: 'Optional. Without one, documents print the company name.',
    removeTitle: 'Remove the logo?',
    removeBody:
      'Invoices and certificates will print the company name as text. Documents already sent keep the logo they were drawn with.',
    done: 'It will appear on the next invoice and certificate.',
  },
  'gbca-badge': {
    title: 'GBCA badge',
    noun: 'GBCA badge',
    empty: 'No badge uploaded. Upload this year’s, then switch it on below.',
    emptyNew: 'Optional. Only if this brand is a GBCA member.',
    removeTitle: 'Remove the GBCA badge?',
    removeBody:
      'The badge will be switched off and no longer printed. Documents already sent keep it.',
    done: 'Switch it on below if it is not already.',
  },
};

/** A picked image, held in the browser until the brand exists to upload it to. */
interface PendingImage {
  file: File;
  /** A data URL: nothing to revoke, and the file is at most 2 MB. */
  previewUrl: string;
}

type PendingImages = Record<BrandImageSlot, PendingImage | null>;

const NO_PENDING: PendingImages = { logo: null, 'gbca-badge': null };

/**
 * Why a file cannot go on a document, or null.
 *
 * Checked here as well as on the server, so the message comes at the button.
 * PNG or JPEG only, because the PDF renderer embeds those two and nothing else.
 */
function imageProblem(file: File): { title: string; detail: string } | null {
  if (!['image/png', 'image/jpeg', 'image/jpg'].includes(file.type)) {
    return { title: 'That file type cannot be printed', detail: 'Use a PNG or a JPEG.' };
  }
  if (file.size > 2 * 1024 * 1024) {
    return {
      title: 'That image is too large',
      detail: 'Keep it under 2 MB — it goes on every document.',
    };
  }
  return null;
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('The image could not be read'));
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error('The image could not be read'));
    };
    reader.readAsDataURL(file);
  });
}

interface ImageSlotBoxProps {
  title: string;
  alt: string;
  /** What shows in the box — null for the empty icon. */
  url: string | null;
  empty: string;
  /** When the image takes effect — "Saves at once." or "Uploads when you add the brand." */
  note: string;
  disabled?: boolean;
  uploading?: boolean;
  removing?: boolean;
  onChoose: (file: File) => void;
  onRemove: () => void;
  /** Drawn inside the box — the remove confirmation, so it never takes a grid cell. */
  children?: ReactNode;
}

/** One image slot as drawn — the same box whether the brand is new or saved. */
function ImageSlotBox({
  title,
  alt,
  url,
  empty,
  note,
  disabled = false,
  uploading = false,
  removing = false,
  onChoose,
  onRemove,
  children,
}: ImageSlotBoxProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <div className="flex items-center gap-3 rounded-lg border border-border p-3">
      <span className="flex size-20 shrink-0 items-center justify-center rounded-md border border-border bg-muted/30 p-1.5">
        {url === null ? (
          <ImageIcon className="size-7 text-muted-foreground/50" aria-hidden />
        ) : (
          <img src={url} alt={alt} className="max-h-full max-w-full object-contain" />
        )}
      </span>

      <span className="flex min-w-0 flex-col gap-1.5">
        <span className="text-sm font-medium">{title}</span>
        {url === null && <span className="text-xs text-muted-foreground">{empty}</span>}
        <span className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled || uploading}
            onClick={() => {
              inputRef.current?.click();
            }}
          >
            {uploading ? <Spinner className="text-current" /> : <UploadIcon aria-hidden />}
            {url === null ? 'Upload' : 'Replace'}
          </Button>
          {url !== null && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled || removing}
              onClick={onRemove}
            >
              <Trash2Icon aria-hidden />
              Remove
            </Button>
          )}
        </span>
        <span className="text-xs text-muted-foreground">PNG or JPEG, up to 2 MB. {note}</span>
      </span>

      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg"
        className="sr-only"
        aria-label={`Choose the ${title.toLowerCase()} file`}
        onChange={(event) => {
          const file = event.target.files?.[0];
          // Cleared so picking the SAME file again still fires a change.
          event.target.value = '';
          if (file) onChoose(file);
        }}
      />

      {children}
    </div>
  );
}

/**
 * A SAVED brand's image slot — upload, replace, remove.
 *
 * ⚠️ Does NOT save with the form: the bytes go straight to storage and the
 * brand changes the moment they land, so a Cancel on the form cannot undo it —
 * and the copy says so rather than implying otherwise.
 */
function BrandImageField({ brand, slot }: { brand: Brand; slot: BrandImageSlot }) {
  const toast = useToast();
  const upload = useUploadBrandImage();
  const remove = useRemoveBrandImage();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const copy = IMAGE_COPY[slot];
  const url = slot === 'logo' ? brand.logoUrl : brand.gbcaBadgeUrl;

  const choose = async (file: File) => {
    const problem = imageProblem(file);
    if (problem) {
      toast.error(problem.title, problem.detail);
      return;
    }

    try {
      await upload.mutateAsync({ id: brand.id, slot, file });
      toast.success(`${copy.title} updated`, copy.done);
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const submitRemove = async () => {
    try {
      await remove.mutateAsync({ id: brand.id, slot });
      setConfirmRemove(false);
      toast.success(`${copy.title} removed`);
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <ImageSlotBox
      title={copy.title}
      alt={`${brand.name} ${copy.noun} as it prints`}
      url={url}
      empty={copy.empty}
      note="Saves at once."
      uploading={upload.isPending}
      removing={remove.isPending}
      onChoose={(file) => void choose(file)}
      onRemove={() => {
        setConfirmRemove(true);
      }}
    >
      <ConfirmDialog
        open={confirmRemove}
        onCancel={() => {
          setConfirmRemove(false);
        }}
        onConfirm={() => void submitRemove()}
        title={copy.removeTitle}
        description={copy.removeBody}
        confirmLabel={`Remove ${copy.noun}`}
        tone="destructive"
        pending={remove.isPending}
      />
    </ImageSlotBox>
  );
}
