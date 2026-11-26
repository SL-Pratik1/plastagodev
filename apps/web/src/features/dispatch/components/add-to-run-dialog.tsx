import { RUN_STATUS_LABELS, type Run } from '@plastago/shared';
import {
  Alert,
  Button,
  DatePicker,
  Dialog,
  Field,
  Input,
  Skeleton,
  Spinner,
  useToast,
} from '@plastago/ui';
import { PlusIcon, TruckIcon } from 'lucide-react';
import { useState } from 'react';
import { todayInSydney } from '@/lib/business-day';
import { describeError } from '@/lib/error-message';
import { formatDate } from '@/lib/format';
import { useAddJobToRun, useAllocationBoard, useCreateRun, useDeleteRun } from '../queries';

const NEW_RUN = 'new';

/** Why a run cannot take this job, or null when it can. The server holds the same rules. */
function whyNot(run: Run, readyDate: string): string | null {
  if (run.status === 'assigned') {
    return `With ${run.driverName ?? 'a driver'} — unassign it in Dispatch to change its stops`;
  }
  if (run.status !== 'planning') {
    return `${RUN_STATUS_LABELS[run.status]} — its stops are fixed`;
  }
  if (run.date < readyDate) return `Before this job is ready (${formatDate(readyDate)})`;
  return null;
}

/**
 * "Add to run" on the job page (Matt, 16 Nov: "Ability to add a job to a run
 * from the job card").
 *
 * The same move as dragging the job onto a run in Dispatch, with the same
 * rules: only a run still being planned takes new stops (one with a driver is
 * unassigned in Dispatch first), and the job goes on as the last stop. A new
 * run can be started here too — it starts without a driver, as on the board.
 *
 * Runs are listed whatever their date, like the board (Matt, 21 Oct), but one
 * dated before the job is ready is not offered.
 */
export function AddToRunDialog({
  job,
  open,
  onClose,
}: {
  job: { id: string; jobNumber: number; readyDate: string };
  open: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const today = todayInSydney();
  const board = useAllocationBoard(today);
  const addJob = useAddJobToRun();
  const createRun = useCreateRun();
  const deleteRun = useDeleteRun();

  const [choice, setChoice] = useState('');
  const [name, setName] = useState('');
  const [date, setDate] = useState(job.readyDate > today ? job.readyDate : today);
  const [error, setError] = useState<string | null>(null);

  const runs = (board.data?.runs ?? [])
    .filter((run) => run.status !== 'closed')
    .sort((a, b) => a.date.localeCompare(b.date) || a.runNumber - b.runNumber);
  const pending = addJob.isPending || createRun.isPending;

  const close = () => {
    setChoice('');
    setName('');
    setError(null);
    onClose();
  };

  const submit = async () => {
    if (choice === '') {
      setError('Choose a run, or start a new one');
      return;
    }

    try {
      if (choice === NEW_RUN) {
        if (name.trim() === '') {
          setError('Name the run — dispatch and drivers both call it by name');
          return;
        }
        if (date < job.readyDate) {
          setError(`Pick ${formatDate(job.readyDate)} or later — the job is not ready before then`);
          return;
        }
        const run = await createRun.mutateAsync({
          name: name.trim(),
          date,
          driverId: null,
          jobIds: [],
        });
        try {
          await addJob.mutateAsync({ runId: run.id, jobId: job.id });
        } catch (caught) {
          // Never leave an empty run behind for a job that did not go on it.
          await deleteRun.mutateAsync(run.id).catch(() => undefined);
          throw caught;
        }
        toast.success(
          `Job #${String(job.jobNumber)} is on new run ${String(run.runNumber)}`,
          `${run.name}, ${formatDate(run.date)}. Give it a driver in Dispatch.`,
        );
      } else {
        const run = runs.find((candidate) => candidate.id === choice);
        if (!run) return;
        await addJob.mutateAsync({ runId: run.id, jobId: job.id });
        toast.success(
          `Job #${String(job.jobNumber)} added to run ${String(run.runNumber)}`,
          `${run.name}, ${formatDate(run.date)} — the last stop for now.`,
        );
      }
      close();
    } catch (caught) {
      const described = describeError(caught);
      setError(described.detail ?? described.title);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      title={`Add job #${String(job.jobNumber)} to a run`}
      description="It goes on as the last stop. Reorder or optimise the run in Dispatch."
      footer={
        <>
          <Button variant="outline" onClick={close} className="w-full sm:w-auto">
            Cancel
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={pending || board.isPending}
            className="w-full sm:w-auto"
          >
            {pending && <Spinner className="text-current" />}
            {choice === NEW_RUN ? 'Start run and add' : 'Add to run'}
          </Button>
        </>
      }
    >
      <div className="space-y-3 py-2">
        {error && <Alert variant="destructive" title={error} />}

        {board.isPending ? (
          <div className="space-y-2">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : (
          <div role="radiogroup" aria-label="Runs" className="max-h-80 space-y-2 overflow-y-auto">
            {runs.length === 0 && (
              <p className="text-sm text-muted-foreground">No runs yet — start one below.</p>
            )}
            {runs.map((run) => {
              const reason = whyNot(run, job.readyDate);
              const checked = choice === run.id;
              return (
                <label
                  key={run.id}
                  className={`flex gap-3 rounded-lg border p-3 transition-colors ${
                    reason
                      ? 'cursor-not-allowed border-border opacity-60'
                      : checked
                        ? 'cursor-pointer border-primary bg-primary/5'
                        : 'cursor-pointer border-border hover:bg-muted/50'
                  } focus-within:ring-2 focus-within:ring-ring/50`}
                >
                  <input
                    type="radio"
                    name="add-to-run"
                    className="sr-only"
                    value={run.id}
                    checked={checked}
                    disabled={reason !== null}
                    onChange={() => {
                      setChoice(run.id);
                      setError(null);
                    }}
                  />
                  <TruckIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium">
                      Run {run.runNumber} · {run.name}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {formatDate(run.date)} · {run.stops.length} stop
                      {run.stops.length === 1 ? '' : 's'} · {run.driverName ?? 'No driver yet'}
                    </span>
                    {reason && (
                      <span className="block text-xs text-muted-foreground">{reason}</span>
                    )}
                  </span>
                </label>
              );
            })}

            <label
              className={`flex cursor-pointer gap-3 rounded-lg border p-3 transition-colors focus-within:ring-2 focus-within:ring-ring/50 ${
                choice === NEW_RUN
                  ? 'border-primary bg-primary/5'
                  : 'border-border hover:bg-muted/50'
              }`}
            >
              <input
                type="radio"
                name="add-to-run"
                className="sr-only"
                value={NEW_RUN}
                checked={choice === NEW_RUN}
                onChange={() => {
                  setChoice(NEW_RUN);
                  setError(null);
                }}
              />
              <PlusIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0">
                <span className="block text-sm font-medium">Start a new run</span>
                <span className="block text-xs text-muted-foreground">
                  Without a driver yet — give it one in Dispatch.
                </span>
              </span>
            </label>
          </div>
        )}

        {choice === NEW_RUN && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_11rem]">
            <Field id="add-to-run-name" label="Run name" required>
              {(aria) => (
                <Input
                  {...aria}
                  value={name}
                  maxLength={60}
                  placeholder="e.g. Sydney South AM"
                  onChange={(event) => {
                    setName(event.target.value);
                    setError(null);
                  }}
                />
              )}
            </Field>
            <Field id="add-to-run-date" label="Date" required>
              {(aria) => (
                <DatePicker
                  {...aria}
                  value={date}
                  min={job.readyDate}
                  onValueChange={(next) => {
                    setDate(next);
                    setError(null);
                  }}
                />
              )}
            </Field>
          </div>
        )}
      </div>
    </Dialog>
  );
}
