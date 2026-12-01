import { zodResolver } from '@hookform/resolvers/zod';
import { hasAtMostTwoDecimals, type PortalJob } from '@plastago/shared';
import {
  Alert,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  DatePicker,
  ErrorState,
  Field,
  Input,
  Select,
  Skeleton,
  Spinner,
  Textarea,
  useToast,
} from '@plastago/ui';
import { SaveIcon } from 'lucide-react';
import { useForm } from 'react-hook-form';
import { Link, useNavigate, useParams } from 'react-router';
import * as z from 'zod';
import { usePortalEditJob, usePortalJob, usePortalScope } from '@/features/portal/queries';
import { todayInSydney } from '@/lib/business-day';
import { describeError } from '@/lib/error-message';
import { formatDate, formatItemCount } from '@/lib/format';
import { isServiceError } from '@/services/service-error';
import { useNow } from '@/lib/use-now';
import { useHideSupportBubble } from '@/components/support/use-hide-support-bubble';

/**
 * Edit a pickup (M5.4 · F38, W97).
 *
 * ── Why this is a separate screen from booking ────────────────────────────
 * §13.2 lists "edit pickup" as its own screen, and the two really are different:
 * booking asks for a promise about readiness, editing does not re-ask for it.
 * Making someone re-tick three certifications to move a date by a day would
 * train them to tick without reading — which would quietly destroy the value of
 * the certification on the bookings where it matters.
 *
 * ── The guard is the server's flag, checked again on arrival ───────────────
 * A pickup is editable until it is on a run sheet. Someone can open this screen
 * from a bookmark, or leave it open while the office allocates the job — so the
 * `editable` flag is re-read here and the form refuses rather than submitting
 * into a conflict.
 */
/** Done with — nothing about it can be changed, by edit or by request. */
const FINISHED_STATUSES: ReadonlySet<PortalJob['status']> = new Set<PortalJob['status']>([
  'completed',
  'admin-complete',
  'futile',
  'cancelled',
]);

const FormSchema = z.object({
  readyDate: z.string().min(1, 'Tell us the date the board will be ready'),
  /*
   * The booking form's rule (Matt, 21 Oct): exact, and asked of everyone not
   * on a fixed price. `null` is what a fixed-price pickup sends.
   */
  expectedAreaM2: z.coerce
    .number()
    .positive('Enter the exact square metres')
    .max(100000, 'That is larger than any job on record — check the figure')
    .refine(hasAtMostTwoDecimals, 'At most two decimal places, e.g. 972.62')
    .nullable(),
  /**
   * The booking form's kg (1 Dec live QA): asked only where the pickup is
   * charged per kg — see `kgPriced`. The edit had no box for it.
   */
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
});

type FormValues = z.input<typeof FormSchema>;

export function PortalJobEditPage() {
  const { jobId } = useParams();
  const { data: job, error, isPending, refetch } = usePortalJob(jobId);

  if (error) {
    const described = describeError(error);
    return (
      <ErrorState
        title={described.title}
        description={described.detail}
        onRetry={described.retryable ? () => void refetch() : undefined}
      />
    );
  }

  if (isPending || !job) {
    return (
      <div className="space-y-5">
        <Skeleton className="h-7 w-56" />
        <Card className="p-5">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="mt-4 h-56 w-full" />
        </Card>
      </div>
    );
  }

  return <EditForm job={job} />;
}

function EditForm({ job }: { job: PortalJob }) {
  const toast = useToast();
  const navigate = useNavigate();
  // The sticky "Save" bar sits where the support bubble does on a phone.
  useHideSupportBubble('phone');
  const now = useNow(300_000);
  const scope = usePortalScope();
  const edit = usePortalEditJob();

  const today = todayInSydney(now);
  const poRequired = scope.data?.poRequired ?? false;
  // As booked: bags asked for means the bagged item, which may be priced differently (16 Nov).
  const fixedPrice = (
    job.bagCount > 0
      ? (scope.data?.baggedFixedPriceZoneIds ?? [])
      : (scope.data?.fixedPriceZoneIds ?? [])
  ).includes(job.zoneId);
  // Charged per kg (16 Nov): the m² is not what prices it, and the kg is the office's to set.
  const kgPriced = (
    job.bagCount > 0
      ? (scope.data?.baggedKgPricedZoneIds ?? [])
      : (scope.data?.kgPricedZoneIds ?? [])
  ).includes(job.zoneId);

  const {
    register,
    handleSubmit,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<FormValues>({
    resolver: zodResolver(FormSchema),
    mode: 'onTouched',
    defaultValues: {
      readyDate: job.readyDate,
      expectedAreaM2: job.expectedAreaM2,
      expectedWeightKg: job.expectedWeightKg,
      bagCount: job.bagCount,
      serviceLevel: job.serviceLevel,

      poNumber: job.poNumber ?? '',
      notes: job.notes,
    },
  });

  // Re-checked on arrival: the office may have allocated this job while the
  // customer sat on the previous screen.
  if (!job.editable) {
    return (
      <div className="space-y-5">
        <h1 className="font-display text-xl font-semibold tracking-tight">
          Pickup #{job.jobNumber}
        </h1>
        {/* The reason that is true for THIS pickup — a finished one said "scheduled". */}
        {FINISHED_STATUSES.has(job.status) ? (
          <Alert variant="info" title="This pickup is finished">
            It can no longer be changed. If something about it is wrong, call the office on 1300 395
            438.
          </Alert>
        ) : (
          <Alert variant="info" title="This pickup can no longer be edited here">
            It is scheduled with a driver now. Open the pickup and use{' '}
            <strong>Request a change</strong> — the office will confirm what is possible.
          </Alert>
        )}
        <Link
          to={`/portal/jobs/${job.id}`}
          className="text-sm text-primary underline underline-offset-4"
        >
          Back to the pickup
        </Link>
      </div>
    );
  }

  /*
   * Required unless the price is fixed; asked of everyone either way (23 Oct).
   * ⚠️ Never of a set-price item — a hook bin the office booked is COUNTED,
   * not measured (6 Nov). Asking its m² stopped the customer saving any edit.
   */
  const areaRequired = !fixedPrice && !kgPriced && !job.setPriceItem;

  const submit = handleSubmit(async (values) => {
    if (poRequired && values.poNumber.trim().length === 0) {
      setError('poNumber', { message: 'Your account requires a purchase order number' });
      return;
    }
    if (areaRequired && !values.expectedAreaM2) {
      setError('expectedAreaM2', { message: 'Enter the exact square metres, e.g. 972.62' });
      return;
    }
    if (kgPriced && !job.setPriceItem && !values.expectedWeightKg) {
      setError('expectedWeightKg', { message: 'Enter the kg — this pickup is charged per kg' });
      return;
    }

    try {
      await edit.mutateAsync({
        id: job.id,
        input: {
          readyDate: values.readyDate,
          expectedAreaM2: Number(values.expectedAreaM2) > 0 ? Number(values.expectedAreaM2) : null,
          // Sent only where it prices the pickup; otherwise the stored kg stands.
          ...(kgPriced && !job.setPriceItem
            ? {
                expectedWeightKg:
                  Number(values.expectedWeightKg) > 0 ? Number(values.expectedWeightKg) : null,
              }
            : {}),
          bagCount: Number(values.bagCount),
          serviceLevel: values.serviceLevel,

          poNumber: values.poNumber,
          notes: values.notes,
        },
      });
      toast.success(
        `Pickup #${String(job.jobNumber)} updated`,
        values.readyDate !== job.readyDate
          ? `Ready date moved to ${formatDate(values.readyDate)}.`
          : undefined,
      );
      await navigate(`/portal/jobs/${job.id}`);
    } catch (caught) {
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
      <Link
        to={`/portal/jobs/${job.id}`}
        className="focus-ring inline-block rounded text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
      >
        ← Pickup #{job.jobNumber}
      </Link>

      <header>
        <h1 className="font-display text-xl font-semibold tracking-tight">Edit pickup</h1>
        <p className="text-sm text-muted-foreground">
          {job.siteName}, {job.suburb} — not yet scheduled with a driver, so you can change it
          directly.
        </p>
      </header>

      <form onSubmit={(event) => void submit(event)} noValidate className="space-y-5">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">The pickup</CardTitle>
            <p className="text-xs text-muted-foreground">
              The site cannot be changed — book a new pickup if it is for somewhere else.
            </p>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field
                id="edit-ready-date"
                label="When will it be ready?"
                required
                error={errors.readyDate?.message}
                hint="Moving this restarts the five-business-day collection window."
              >
                {(control) => <DatePicker {...control} min={today} {...register('readyDate')} />}
              </Field>

              {job.setPriceItem ? (
                /* The office's item and count — shown, not editable here (6 Nov). */
                <div className="text-sm">
                  <p className="font-medium">What we collect</p>
                  <p className="mt-1">{formatItemCount(job)}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Set by the office. Call 1300 395 438 to change how many.
                  </p>
                </div>
              ) : (
                <>
                  {/* Charged per kg here: the kg, required — as on the booking form (1 Dec). */}
                  {kgPriced && (
                    <Field
                      id="edit-kg"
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
                  <Field
                    id="edit-area"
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
                        // A blank box is "not given", not 0 — it is optional on a fixed price.
                        {...register('expectedAreaM2', {
                          setValueAs: (value: unknown) => (value === '' ? null : value),
                        })}
                      />
                    )}
                  </Field>
                </>
              )}

              <Field id="edit-bags" label="Recycling bags" error={errors.bagCount?.message}>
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

              <Field id="edit-service-level" label="Urgency">
                {(control) => (
                  <Select {...control} {...register('serviceLevel')}>
                    <option value="standard">Standard</option>
                    <option value="urgent">Urgent — needed as soon as possible</option>
                  </Select>
                )}
              </Field>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">References and notes</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {/*
                One field, not two.
                Matt, 9:08: *"customer reference and purchase order number… they
                are one and the same, we don't need both."* Named as the PO
                because that is what has to print on the invoice to get paid
                (9:56).
              */}
              <Field
                id="edit-po"
                label="PO / job reference"
                required={poRequired}
                error={errors.poNumber?.message}
                hint={
                  poRequired
                    ? 'Required on this account before we can invoice.'
                    : 'Whichever your accounts team quotes — it prints as the PO.'
                }
              >
                {(control) => (
                  <Input
                    {...control}
                    className="font-mono"
                    autoComplete="off"
                    spellCheck={false}
                    {...register('poNumber')}
                  />
                )}
              </Field>
            </div>

            <Field
              id="edit-notes"
              label="Anything the driver should know"
              error={errors.notes?.message}
            >
              {(control) => <Textarea {...control} rows={3} {...register('notes')} />}
            </Field>
          </CardContent>
        </Card>

        <div className="sticky bottom-20 z-10 flex flex-wrap items-center justify-end gap-3 rounded-xl border border-border bg-card/95 p-3 backdrop-blur md:static md:border-0 md:bg-transparent md:p-0 md:backdrop-blur-none">
          <Link
            to={`/portal/jobs/${job.id}`}
            className="text-sm text-muted-foreground underline-offset-4 hover:underline"
          >
            Discard changes
          </Link>
          <Button type="submit" size="lg" disabled={isSubmitting} className="min-w-36">
            {isSubmitting && <Spinner label="Saving" />}
            <SaveIcon aria-hidden />
            Save changes
          </Button>
        </div>
      </form>
    </div>
  );
}
