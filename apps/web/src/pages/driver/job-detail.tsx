import {
  CONTAMINATION_EXTENT_LABELS,
  optionLabel,
  DRIVER_TRANSITION_LABELS,
  LOAD_TYPE_LABELS,
  type DriverContamination,
  type DriverJob,
  type DriverTransition,
  type SraDocument,
  type SraUploadState,
} from '@plastago/shared';
import {
  Alert,
  Badge,
  Card,
  CardContent,
  ConfirmDialog,
  Dialog,
  ErrorState,
  Field,
  Skeleton,
  Spinner,
  Textarea,
  buttonVariants,
  useToast,
} from '@plastago/ui';
import {
  CameraIcon,
  CheckCircle2Icon,
  CircleSlashIcon,
  ClipboardCheckIcon,
  ClockIcon,
  FileTextIcon,
  MapPinIcon,
  MessageSquareIcon,
  NavigationIcon,
  PhoneIcon,
  RotateCcwIcon,
  ScaleIcon,
  Share2Icon,
  ShieldAlertIcon,
  TriangleAlertIcon,
  TruckIcon,
  ZapIcon,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ActionButton } from '@/components/driver/action-button';
import { jobPhotos, missingRequiredPhotos } from '@/components/driver/photo-rules';
import {
  useCompleteJob,
  useDriverJob,
  useDriverLists,
  useRunSheet,
  useSendDriverMessage,
  useUnarrive,
  useUpdateStatus,
} from '@/features/driver/queries';
import { todayInSydney } from '@/lib/business-day';
import { serviceErrorCode } from '@/services/service-error';
import { currentPosition } from '@/lib/geolocation';
import { cachedDriverLists } from '@/offline/driver-lists-cache';
import { formatBags, formatBookedArea, formatExpectedLoad } from '@/components/driver/area';
import { formatItemCount, formatTime } from '@/lib/format';
import { useHideSupportBubble } from '@/components/support/use-hide-support-bubble';

/**
 * One job (M4.1) and its status actions (M4.2).
 *
 * ── One screen, not two ───────────────────────────────────────────────────
 * §13.2 lists "job detail" and "status actions" separately, and on a desktop they
 * would be. On a phone on site they are not: the driver needs the address, the
 * gate code and the button in the same thumb reach, because the sequence is
 * *read → act*, once, standing at a fence. Splitting them would add a navigation
 * between reading the gate code and tapping Arrived.
 *
 * ── The action is always singular ─────────────────────────────────────────
 * Exactly one primary button, decided by the status. A grid of every possible
 * transition is how a driver taps Complete before Arrived — which silently
 * destroys the on-site duration the Extra Load Time charge is computed from
 * (M6.7).
 */
export function DriverJobDetailPage() {
  const { jobId } = useParams();
  const { data: job, error, isPending, refetch } = useDriverJob(jobId);

  if (error) {
    // "Out of coverage" only when that is what happened — a job that is gone
    // or not yours said it too, and sent drivers looking for signal.
    const code = serviceErrorCode(error);
    const noSignal = code === 'OFFLINE' || code === 'TIMEOUT';
    return (
      <ErrorState
        title={noSignal ? 'Could not open this job' : 'This job is not on your run'}
        description={
          noSignal
            ? 'You may be out of coverage. Go back to your run and try again.'
            : 'It may have been moved to another driver or cancelled. Go back to your run sheet.'
        }
        onRetry={() => void refetch()}
      />
    );
  }

  if (isPending || !job) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-40 w-full rounded-xl" />
        <Skeleton className="h-16 w-full rounded-xl" />
      </div>
    );
  }

  return <JobScreen key={job.jobId} job={job} />;
}

/** The single next action for a status. `null` when the job is finished. */
function nextTransition(job: DriverJob): DriverTransition | null {
  switch (job.status) {
    case 'assigned':
      return 'in-transit';
    case 'in-transit':
      return 'arrived';
    case 'arrived':
      return 'completed';
    default:
      return null;
  }
}

function JobScreen({ job }: { job: DriverJob }) {
  const toast = useToast();
  const navigate = useNavigate();

  // The support bubble sat over the right-hand end of the full-width action
  // buttons below; this screen has its own "Message the office".
  useHideSupportBubble();

  const updateStatus = useUpdateStatus();
  const advancing = useRef(false);
  const completeJob = useCompleteJob();
  const unarrive = useUnarrive();
  const [unarriveOpen, setUnarriveOpen] = useState(false);
  const sendMessage = useSendDriverMessage();

  const [completeOpen, setCompleteOpen] = useState(false);
  const [note, setNote] = useState('');
  const [messageOpen, setMessageOpen] = useState(false);
  const [messageBody, setMessageBody] = useState('');

  const transition = nextTransition(job);
  // Today's sheet carries the pre-start state (with one done offline laid over
  // it). Not yet loaded is NOT "missing" — a driver is never blocked by a read
  // that has not arrived.
  const { data: today } = useRunSheet(todayInSydney());
  const preStartMissing = today !== undefined && today.preStartCompletedAt === null;
  const finished = ['completed', 'admin-complete'].includes(job.status);
  const failed = job.status === 'futile' || job.status === 'cancelled';

  // One item per unmet rule: a single slot, or a group read as one —
  // "site closed or cars on site" — so either photo unblocks Complete (7 Dec).
  const missingPhotos = missingRequiredPhotos(job.photos, job.requiredPhotos);
  // What the Photos screen lists — not the exception reports' own evidence.
  const checklistPhotoCount = jobPhotos(job.photos).length;
  const needsWeights = job.weightsRecordedAt === null;
  const riskFormDone = job.riskAssessmentDoneAt !== null;
  const needsRiskForm = job.riskAssessmentRequired && !riskFormDone;

  /*
   * What has to be true before "Complete job" can be tapped.
   *
   * Blocked, not warned. Every item here is evidence that defends a charge or a
   * legal obligation, and "the driver meant to go back and do it" is exactly how
   * a contamination charge becomes undisputable-in-theory and unpaid in fact.
   */
  const completionBlockers = [
    needsRiskForm ? 'the site risk assessment' : null,
    needsWeights ? 'what you collected' : null,
    missingPhotos.length > 0
      ? `${String(missingPhotos.length)} required photo${missingPhotos.length === 1 ? '' : 's'}`
      : null,
  ].filter((item): item is string => item !== null);

  const advance = async (to: DriverTransition) => {
    /*
     * One tap, one status. The button only greys out once the save starts, and
     * the location fix before it can take 2.5 s — a double tap in that gap
     * queued the same "Start driving" twice and showed two toasts.
     */
    if (advancing.current) return;
    advancing.current = true;

    // Position is best-effort and never blocks: a driver in a basement car park
    // still has to be able to move the job on (M4.2).
    const position = await currentPosition();

    try {
      await updateStatus.mutateAsync({
        jobId: job.jobId,
        input: { transition: to, occurredAt: new Date().toISOString(), position },
      });

      // M4.8b — arriving is what pops the risk assessment. Matt described the
      // sequence precisely, and the form appearing on its own is the mechanism.
      if (to === 'arrived' && job.riskAssessmentRequired) {
        // The customer's own name — this used to say "Domaine" on every job.
        toast.info(
          'Site risk assessment required',
          `${job.accountName} require it before you start.`,
        );
        await navigate(`/driver/jobs/${job.jobId}/risk-assessment`);
        return;
      }

      /*
       * No word about GPS. It used to add "No GPS fix — the time is still
       * recorded" whenever the phone gave no position — every tap, for a
       * driver who does not share location, and it read as a fault. Matt
       * asked for location to stop mattering (21 Oct); the position is still
       * saved whenever the phone offers one.
       */
      toast.success(to === 'arrived' ? 'On site — clock started' : DRIVER_TRANSITION_LABELS[to]);
    } catch {
      toast.error('Could not save that', 'Try again — nothing was lost.');
    } finally {
      advancing.current = false;
    }
  };

  const complete = async () => {
    const position = await currentPosition();
    try {
      await completeJob.mutateAsync({
        jobId: job.jobId,
        input: { occurredAt: new Date().toISOString(), position, note: note.trim() },
      });
      setCompleteOpen(false);
      setNote('');
      toast.success('Job complete', 'Queued for the office. You can keep working.');
      await navigate('/driver');
    } catch {
      toast.error('Could not save that', 'Try again — nothing was lost.');
    }
  };

  /*
   * "Unarrive" (Matt, 21 Oct): arrived, then could not do the job — no futile,
   * no charge, just stop the clock. The job leaves this run, so the driver
   * goes back to their sheet.
   */
  const doUnarrive = async () => {
    const position = await currentPosition();
    try {
      await unarrive.mutateAsync({
        jobId: job.jobId,
        input: { occurredAt: new Date().toISOString(), position },
      });
      setUnarriveOpen(false);
      toast.success('Arrival undone', 'No charge. The job went back to the office to plan again.');
      await navigate('/driver');
    } catch {
      toast.error('Could not save that', 'Try again — nothing was lost.');
    }
  };

  const send = async () => {
    if (messageBody.trim().length === 0) return;
    try {
      await sendMessage.mutateAsync({ jobId: job.jobId, body: messageBody.trim() });
      setMessageBody('');
      setMessageOpen(false);
      toast.success('Sent to the office', 'They will see it against this job.');
    } catch {
      toast.error('Could not send that', 'It stays on this phone — try again.');
    }
  };

  /*
   * Navigation stays inside the app (I3).
   *
   * This used to be a link straight out to Google Maps, which ended the run: the
   * phone was in another application, and the photo prompts and weight capture
   * were behind an app switch. The map now lives on its own screen here, and the
   * hand-off to the phone's maps app is offered there rather than being the only
   * option.
   */
  const navigateHref = `/driver/jobs/${job.jobId}/navigate`;

  return (
    <div className="space-y-4">
      <Link
        to="/driver"
        className="focus-ring -my-3 inline-flex min-h-11 items-center rounded text-sm text-muted-foreground underline-offset-4"
      >
        ← Run sheet
      </Link>

      <header className="space-y-1.5">
        <p className="text-xs text-muted-foreground">
          Job {job.sequence} · #{job.jobNumber}
        </p>
        <h1 className="font-display text-lg leading-tight font-semibold">{job.siteName}</h1>
        <p className="text-sm text-muted-foreground">
          {job.addressLine}, {job.suburb} {job.postcode}
        </p>
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {job.urgent && (
            <Badge variant="warning">
              <ZapIcon aria-hidden className="size-3" />
              Urgent
            </Badge>
          )}
          {job.lotNumber !== null && <Badge variant="outline">Lot {job.lotNumber}</Badge>}
          {job.inductionRequired && <Badge variant="secondary">Induction</Badge>}
          {job.craneAvailable && <Badge variant="secondary">Crane on site</Badge>}
        </div>
      </header>

      {/* ── Navigate and call, the two things needed on approach ──────── */}
      <div className="grid grid-cols-2 gap-2">
        <Link to={navigateHref} className={`${buttonVariants({ size: 'lg' })} min-h-14`}>
          <NavigationIcon aria-hidden />
          Navigate
        </Link>
        {job.siteContactMobile !== null ? (
          <a
            href={`tel:${job.siteContactMobile}`}
            className={`${buttonVariants({ variant: 'outline', size: 'lg' })} min-h-14`}
          >
            <PhoneIcon aria-hidden />
            {job.siteContactName ?? 'Call site'}
          </a>
        ) : (
          <a
            href="tel:1300395438"
            className={`${buttonVariants({ variant: 'outline', size: 'lg' })} min-h-14`}
          >
            <PhoneIcon aria-hidden />
            Office
          </a>
        )}
      </div>

      {job.siteContactMobile === null && (
        <p className="text-xs text-muted-foreground">
          No site contact on this job — ring the office if you need someone on site.
        </p>
      )}

      {/* ── What the driver needs to read before getting out ──────────── */}
      <Card>
        <CardContent className="space-y-3 py-4 text-sm">
          {job.accessNotes ? (
            <p className="rounded-lg bg-muted p-3 leading-snug">
              <span className="block text-xs font-semibold text-muted-foreground uppercase">
                Access
              </span>
              {job.accessNotes}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">No access notes on this site.</p>
          )}

          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
            <div>
              <dt className="text-xs text-muted-foreground">Expected</dt>
              {/* A hook bin is counted, not measured (6 Nov). */}
              <dd className="font-medium">
                {/* Per kg (30 Nov): the kg it was booked at, not an m² it usually lacks. */}
                {job.setPriceItem ? formatItemCount(job) : formatExpectedLoad(job)}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Load</dt>
              <dd className="font-medium">
                {job.loadType === 'bagged'
                  ? formatBags(job.collectedBagCount, job.bagCount)
                  : 'Hand load'}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Customer</dt>
              <dd className="font-medium break-words">{job.accountName}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Builder</dt>
              <dd className="truncate font-medium">{job.builderName || '—'}</dd>
            </div>
            {job.gateHours !== null && (
              <div className="col-span-2">
                <dt className="text-xs text-muted-foreground">Gate hours</dt>
                <dd className="font-medium">{job.gateHours}</dd>
              </div>
            )}
            {job.poNumber !== null && (
              <div className="col-span-2">
                <dt className="text-xs text-muted-foreground">Their reference</dt>
                <dd className="font-medium">{job.poNumber}</dd>
              </div>
            )}
          </dl>

          {job.notes && (
            <p className="border-t border-border pt-3 text-sm leading-snug">{job.notes}</p>
          )}

          {job.arrivedAt !== null && (
            <p className="flex items-center gap-1.5 border-t border-border pt-3 text-xs text-muted-foreground">
              <ClockIcon aria-hidden className="size-3.5 shrink-0" />
              {/* Sydney time on any phone (30 Nov) — these read the phone's own clock. */}
              On site since {formatTime(job.arrivedAt)}
            </p>
          )}
        </CardContent>
      </Card>

      {/* ── Messages from the office (M8.6 · W102) ────────────────────── */}
      {job.messages.length > 0 && (
        <Card>
          <CardContent className="space-y-2 py-4">
            {job.messages.map((message) => (
              <div
                key={message.id}
                className={
                  message.fromDriver
                    ? 'ml-6 rounded-lg border border-primary/30 bg-primary/5 p-2.5'
                    : 'rounded-lg border border-border p-2.5'
                }
              >
                <p className="text-sm leading-snug">{message.body}</p>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  {message.fromDriver ? 'You' : message.author} · {formatTime(message.at)}
                </p>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {/* ── M4.8b — the driver's own copy of the assessment PDF ───────── */}
      {job.riskAssessment?.document != null && (
        <SraDocumentCard
          document={job.riskAssessment.document}
          uploadState={job.riskAssessment.uploadState}
          accountName={job.accountName}
        />
      )}

      {/* ── M4.8b — the form the builder demands before work starts ───── */}
      {needsRiskForm && (
        <Alert variant="warning" title="Site risk assessment required here">
          <p>
            {job.accountName} require the risk assessment on their portal before you start. It takes
            about a minute and works with no signal.
          </p>
          <Link
            to={`/driver/jobs/${job.jobId}/risk-assessment`}
            className={buttonVariants({ size: 'sm' })}
          >
            <ShieldAlertIcon aria-hidden />
            Fill it in
          </Link>
        </Alert>
      )}

      {/* ── The single next action ────────────────────────────────────── */}
      {!finished && !failed && (
        <div className="space-y-2">
          {transition === 'in-transit' && preStartMissing ? (
            /*
             * M4.8a — the pre-start blocks the run. It was only a banner on the
             * run sheet, so a driver could start driving without one. Blocked
             * here in the web app only: the server stays permissive because the
             * Flutter driver app shares it (decided 29 Oct).
             */
            <>
              <ActionButton
                label={DRIVER_TRANSITION_LABELS[transition]}
                hint="Do today's pre-start check first — it is a legal requirement"
                icon={TruckIcon}
                disabled
                onClick={() => undefined}
              />
              <Link
                to="/driver/pre-start"
                className={`${buttonVariants({ size: 'lg' })} min-h-14 w-full text-base`}
              >
                <ClipboardCheckIcon aria-hidden />
                Do the pre-start check
              </Link>
            </>
          ) : (
            transition !== null &&
            transition !== 'completed' && (
              <ActionButton
                label={DRIVER_TRANSITION_LABELS[transition]}
                hint={
                  transition === 'arrived'
                    ? 'Starts the on-site clock and, where needed, the risk form'
                    : undefined
                }
                icon={transition === 'arrived' ? MapPinIcon : TruckIcon}
                pending={updateStatus.isPending}
                onClick={() => void advance(transition)}
              />
            )
          )}

          {job.status === 'arrived' && (
            <>
              <ActionButton
                label="Photos"
                hint={
                  missingPhotos.length === 0
                    ? `${String(checklistPhotoCount)} taken — all required shots done`
                    : `${String(missingPhotos.length)} still needed: ${missingPhotos.map((rule) => rule.label.toLowerCase()).join(', ')}`
                }
                icon={CameraIcon}
                tone={missingPhotos.length === 0 ? 'neutral' : 'warning'}
                onClick={() => void navigate(`/driver/jobs/${job.jobId}/photos`)}
              />

              <ActionButton
                label={needsWeights ? 'Enter what you collected' : 'Weights recorded'}
                hint={
                  needsWeights
                    ? 'Bags, and a crane-scale weight for each bag if it is bagged'
                    : job.craneScaleKg !== null
                      ? `${String(job.collectedBagCount ?? job.bagCount)} bags · ${String(job.craneScaleKg)} kg weighed`
                      : job.loadType === 'bagged'
                        ? `${String(job.collectedBagCount ?? job.bagCount)} bags · not weighed`
                        : `${String(job.collectedBagCount ?? job.bagCount)} bags · hand load, weight worked out at tip-off`
                }
                icon={ScaleIcon}
                tone={needsWeights ? 'warning' : 'neutral'}
                onClick={() => void navigate(`/driver/jobs/${job.jobId}/weights`)}
              />

              {/*
               * M4.8b — available on every job, not only the flagged ones.
               *
               * Matt, 1:07:26: *"it needs to be an option that we won't say, oh,
               * this site needs this or that site needs this. It just needs to be
               * an option that the driver can always fill one out if necessary."*
               * The `riskAssessmentRequired` flag still drives the automatic
               * prompt on arrival and the completion blocker — it just no longer
               * decides whether the driver can reach the form at all.
               */}
              <ActionButton
                label={riskFormDone ? 'Risk assessment done' : 'Site risk assessment'}
                hint={
                  riskFormDone
                    ? 'Filled in for this site — tap to look at it'
                    : job.riskAssessmentRequired
                      ? `${job.accountName} require it before you start`
                      : 'Optional here — fill one in if the site warrants it'
                }
                icon={ShieldAlertIcon}
                tone={needsRiskForm ? 'warning' : 'neutral'}
                onClick={() => void navigate(`/driver/jobs/${job.jobId}/risk-assessment`)}
              />

              <ActionButton
                label="Complete job"
                hint={
                  completionBlockers.length > 0
                    ? `Still needed: ${completionBlockers.join(', ')}`
                    : 'Everything captured — send it to the office'
                }
                icon={CheckCircle2Icon}
                disabled={completionBlockers.length > 0}
                onClick={() => {
                  setCompleteOpen(true);
                }}
              />
            </>
          )}

          {/* The exception branches. Available from the moment the driver is en
              route, because "site closed" is discovered on arrival, not before. */}
          {(job.status === 'in-transit' || job.status === 'arrived') && (
            <div className="grid grid-cols-2 gap-2 pt-1">
              <ActionButton
                label="Can't collect"
                icon={CircleSlashIcon}
                tone="danger"
                onClick={() => void navigate(`/driver/jobs/${job.jobId}/futile`)}
              />
              {/*
                ⚠️ One contamination report per job. This button used to stay
                after the report was made — the phone had no way to know — and a
                driver filed the same load eleven times.
              */}
              {job.contamination === null ? (
                <ActionButton
                  label="Contaminated"
                  icon={TriangleAlertIcon}
                  tone="warning"
                  onClick={() => void navigate(`/driver/jobs/${job.jobId}/contamination`)}
                />
              ) : (
                <ContaminationReported report={job.contamination} />
              )}
            </div>
          )}

          {job.status === 'arrived' && (
            <button
              type="button"
              onClick={() => {
                setUnarriveOpen(true);
              }}
              className="focus-ring flex w-full items-center justify-center gap-2 rounded-lg py-2 text-sm text-muted-foreground underline-offset-4 hover:underline"
            >
              <RotateCcwIcon aria-hidden className="size-4" />
              Unarrive — I can&apos;t do this job
            </button>
          )}
        </div>
      )}

      <ConfirmDialog
        open={unarriveOpen}
        onCancel={() => {
          setUnarriveOpen(false);
        }}
        onConfirm={() => void doUnarrive()}
        title="Unarrive this job?"
        description="Your arrival is cleared and the clock stops. Nothing is charged. The job comes off your run and goes back to the office to plan again."
        confirmLabel="Unarrive"
        pending={unarrive.isPending}
      />

      {finished && (
        <Alert variant="success" title="Job complete">
          Sent to the office with your photos, times and position. Nothing else to do here.
        </Alert>
      )}

      {job.status === 'futile' && (
        <Alert variant="destructive" title="Marked as could not collect">
          The office will review it. A futile fee applies to the customer either way.
        </Alert>
      )}

      <button
        type="button"
        onClick={() => {
          setMessageOpen(true);
        }}
        className="focus-ring flex min-h-12 w-full items-center justify-center gap-2 rounded-xl border border-border text-sm font-medium text-muted-foreground"
      >
        <MessageSquareIcon aria-hidden className="size-4" />
        Message the office about this job
      </button>

      {/* ── M4.10 — a plain note on completion (F41 is out of scope) ──── */}
      <Dialog
        open={completeOpen}
        onClose={() => {
          setCompleteOpen(false);
        }}
        title={`Complete job #${String(job.jobNumber)}?`}
        description="This goes to the office with your photos, times and position."
        footer={
          <>
            <button
              type="button"
              className="focus-ring min-h-12 rounded-lg px-4 text-sm text-muted-foreground"
              onClick={() => {
                setCompleteOpen(false);
              }}
              disabled={completeJob.isPending}
            >
              Not yet
            </button>
            <button
              type="button"
              className={`${buttonVariants({ size: 'lg' })} min-h-12`}
              onClick={() => void complete()}
              disabled={completeJob.isPending}
            >
              {completeJob.isPending && <Spinner label="Saving" />}
              Complete job
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <dl className="space-y-1 text-sm">
            <div className="flex justify-between">
              <dt className="text-muted-foreground">Collected</dt>
              <dd className="font-medium">
                {job.capturedAreaM2 === null ? '—' : formatBookedArea(job.capturedAreaM2)}
              </dd>
            </div>
            {job.craneScaleKg !== null && (
              <div className="flex justify-between">
                <dt className="text-muted-foreground">Crane scale</dt>
                <dd className="font-medium">{job.craneScaleKg} kg</dd>
              </div>
            )}
            {/*
             * The per-bag breakdown behind that total (Matt, 06:34). Absent on
             * a hand load and on anything weighed before per-bag capture
             * shipped, which is why it is conditional rather than always shown
             * as an empty row.
             */}
            {job.bagWeights.length > 0 && (
              <div className="flex justify-between gap-3">
                <dt className="text-muted-foreground">Each bag</dt>
                <dd className="text-right font-medium tabular-nums">
                  {job.bagWeights.map((kg) => `${String(kg)} kg`).join(' · ')}
                </dd>
              </div>
            )}
            <div className="flex justify-between">
              <dt className="text-muted-foreground">Load</dt>
              <dd className="font-medium">{LOAD_TYPE_LABELS[job.loadType].split(' —')[0]}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-muted-foreground">Photos</dt>
              <dd className="font-medium">{job.photos.length}</dd>
            </div>
          </dl>

          <Field
            id="complete-note"
            label="Anything worth recording?"
            hint="Optional. Extra time, access problems, anything the office should know."
          >
            {(control) => (
              <Textarea
                {...control}
                rows={3}
                maxLength={1000}
                value={note}
                placeholder="Bag was half buried in mud — needed 20 extra minutes."
                onChange={(event) => {
                  setNote(event.target.value);
                }}
              />
            )}
          </Field>
        </div>
      </Dialog>

      <Dialog
        open={messageOpen}
        onClose={() => {
          setMessageOpen(false);
        }}
        title="Message the office"
        description="It lands on this job, so whoever picks it up has the context."
        footer={
          <>
            <button
              type="button"
              className="focus-ring min-h-12 rounded-lg px-4 text-sm text-muted-foreground"
              onClick={() => {
                setMessageOpen(false);
              }}
              disabled={sendMessage.isPending}
            >
              Cancel
            </button>
            <button
              type="button"
              className={`${buttonVariants({ size: 'lg' })} min-h-12`}
              onClick={() => void send()}
              disabled={sendMessage.isPending || messageBody.trim().length === 0}
            >
              {sendMessage.isPending && <Spinner label="Sending" />}
              Send
            </button>
          </>
        }
      >
        <Field id="driver-message" label="What do you need to tell them?">
          {(control) => (
            <Textarea
              {...control}
              rows={4}
              maxLength={500}
              value={messageBody}
              placeholder="Gate is locked and nobody is answering. Waiting out front."
              onChange={(event) => {
                setMessageBody(event.target.value);
              }}
            />
          )}
        </Field>
      </Dialog>
    </div>
  );
}

/**
 * Where the Contaminated button was, once the job's report has been made.
 *
 * Deliberately NOT a button — not even a disabled one. A control that looks
 * tappable and does nothing reads as the app being broken, and this is a fact
 * about the job: it was reported, and here is what was said. A correction goes
 * to the office through the message button below.
 */
function ContaminationReported({ report }: { report: DriverContamination }) {
  const types = (useDriverLists().data ?? cachedDriverLists()).contaminationTypes;
  // Sydney time on any phone (30 Nov), like the rest of the driver app.
  const at = formatTime(report.reportedAt);
  const what = [
    // A switched-off type keeps its wording (21 Oct); a key never listed shows as itself.
    report.type === null ? null : (optionLabel(types, report.type) ?? report.type),
    report.extent === null ? null : CONTAMINATION_EXTENT_LABELS[report.extent].split(' —')[0],
  ].filter((part): part is string => part !== null && part !== undefined);

  return (
    <div
      role="status"
      className="flex min-h-16 w-full items-center gap-3 rounded-xl border border-warning/50 bg-warning/10 px-4 py-3 text-left"
    >
      <CheckCircle2Icon aria-hidden className="size-6 shrink-0 text-warning" />
      <span className="min-w-0 flex-1">
        <span className="block text-base leading-tight font-semibold">Contamination reported</span>
        <span className="mt-0.5 block text-xs leading-snug text-muted-foreground">
          {[...what, at].join(' · ')}
        </span>
      </span>
    </div>
  );
}

/**
 * The driver's copy of the site risk assessment PDF (M4.8b).
 *
 * ── Why the driver gets a copy at all ─────────────────────────────────────
 * Matt, 1:03:25: *"once it generates the PDF, just attaches it to that job and
 * **gives the driver a copy** he can upload onto the builder's site."* Some
 * builders only accept the assessment through their own portal, and the person
 * standing at that portal is the driver, not the office. Filing it against the
 * job without handing over a copy would solve the office's half and leave the
 * driver exactly where they started.
 *
 * ── Why "Share" and not "Download" ────────────────────────────────────────
 * The next thing that happens to this file is an upload into somebody else's web
 * form, from the same phone. The share sheet is what hands a file to another app;
 * a download drops it into a folder the driver then has to go and find.
 *
 * The upload state is shown alongside because the two destinations can disagree
 * — the office copy can still be queued while the driver already has theirs —
 * and a driver who has been told the upload failed knows to do it by hand.
 */
function SraDocumentCard({
  document: file,
  uploadState,
  accountName,
}: {
  document: SraDocument;
  uploadState: SraUploadState;
  accountName: string;
}) {
  const toast = useToast();
  const preparing = file.generatedAt === null;

  const share = () => {
    // Real build: fetch the blob and hand it to `navigator.share({ files })`,
    // falling back to an object-URL download where the API is absent.
    toast.info(
      'Not wired up in this build',
      `The real app opens the share sheet with ${file.fileName}.`,
    );
  };

  return (
    <Card>
      <CardContent className="flex items-start gap-3 py-3">
        <FileTextIcon aria-hidden className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">Your copy of the risk assessment</p>
          <p className="truncate text-xs text-muted-foreground">
            {preparing
              ? 'Preparing the PDF…'
              : `${file.fileName} · ${String(file.pageCount)} pages`}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {uploadState === 'uploaded'
              ? `Already on ${accountName}'s portal.`
              : uploadState === 'failed'
                ? `It did not reach ${accountName}'s portal — upload this copy yourself.`
                : `Queued for ${accountName}'s portal. Upload this copy if they want it now.`}
          </p>
        </div>
        <button
          type="button"
          onClick={share}
          disabled={preparing}
          className={`${buttonVariants({ variant: uploadState === 'failed' ? 'default' : 'outline', size: 'sm' })} shrink-0`}
        >
          <Share2Icon aria-hidden />
          Share
        </button>
      </CardContent>
    </Card>
  );
}
