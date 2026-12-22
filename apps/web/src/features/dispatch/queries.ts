import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CreateRunInput } from '@plastago/shared';
import { LIVE_REFRESH } from '@/lib/live-refresh';
import { queryKeys } from '@/lib/query-keys';
import { useServices } from '@/services/services-context';

/**
 * Allocation and dispatch (M3).
 *
 * ── Every mutation here invalidates three domains ─────────────────────────
 * Dispatch, jobs and the dashboard are three views of one fact. The board
 * moving a stop, the jobs grid showing a driver name and the dashboard's
 * unallocated counter must agree, and they only do if all three are dropped
 * together.
 *
 * ── And none of them is optimistic ────────────────────────────────────────
 * Every write below can legitimately fail — the driver may be over capacity,
 * the job may already be on another run, the run may have left the yard. A card
 * that jumps and then jumps back is worse than one that waits 400 ms and lands
 * once.
 */

export function useAllocationBoard(date: string) {
  const { dispatch } = useServices();
  return useQuery({
    queryKey: queryKeys.dispatch.board(date),
    queryFn: () => dispatch.board(date),
    placeholderData: (previous) => previous,
    ...LIVE_REFRESH,
  });
}

/** One run's sheet. A driver working a morning and an afternoon has two. */
export function useRunSheet(runId: string | null) {
  const { dispatch } = useServices();
  return useQuery({
    queryKey: queryKeys.dispatch.runSheet(runId ?? 'none'),
    queryFn: () => dispatch.runSheet(runId ?? ''),
    enabled: Boolean(runId),
    ...LIVE_REFRESH,
  });
}

/**
 * A run's weighbridge docket photo, as a link signed NOW (Matt's Sortd ticket,
 * Dec). The board's own copy of the link expires a quarter of an hour after
 * it was signed, and a board left open over lunch would hand out a dead one —
 * so the run is read again at the moment of the click. Null: no photo.
 */
export function useFreshDocketUrl() {
  const { dispatch } = useServices();
  const queryClient = useQueryClient();
  return async (runId: string): Promise<string | null> => {
    const sheet = await queryClient.fetchQuery({
      queryKey: queryKeys.dispatch.runSheet(runId),
      queryFn: () => dispatch.runSheet(runId),
      staleTime: 0,
    });
    return sheet.tipOff?.docketPhotoUrl ?? null;
  };
}

export function useMapPins(date: string) {
  const { dispatch } = useServices();
  return useQuery({
    queryKey: queryKeys.dispatch.map(date),
    queryFn: () => dispatch.mapPins(date),
    placeholderData: (previous) => previous,
    ...LIVE_REFRESH,
  });
}

/**
 * The live driver map (25 Nov). Re-read every 15 seconds — phones send every
 * 30, so a new position shows within about half a ping. Paused while the tab
 * is hidden, like every live view.
 */
export function useLiveDrivers() {
  const { dispatch } = useServices();
  return useQuery({
    queryKey: queryKeys.dispatch.liveDrivers(),
    queryFn: () => dispatch.liveDrivers(),
    placeholderData: (previous) => previous,
    refetchInterval: 15_000,
    refetchOnWindowFocus: true,
  });
}

export function useDrivers() {
  const { dispatch } = useServices();
  return useQuery({
    queryKey: queryKeys.dispatch.drivers(),
    queryFn: () => dispatch.drivers(),
    staleTime: 5 * 60 * 1000,
  });
}

/** Shared by every dispatch write — see the note at the top of this file. */
function useDispatchInvalidation() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.dispatch.all });
    void queryClient.invalidateQueries({ queryKey: queryKeys.jobs.all });
    void queryClient.invalidateQueries({ queryKey: queryKeys.dashboard.all });
  };
}

/* ── Building a run ─────────────────────────────────────────────────────── */

export function useCreateRun() {
  const { dispatch } = useServices();
  const invalidate = useDispatchInvalidation();

  return useMutation({
    mutationFn: (input: CreateRunInput) => dispatch.createRun(input),
    onSuccess: invalidate,
  });
}

export function useRenameRun() {
  const { dispatch } = useServices();
  const invalidate = useDispatchInvalidation();

  return useMutation({
    mutationFn: ({ runId, name }: { runId: string; name: string }) =>
      dispatch.renameRun(runId, name),
    onSuccess: invalidate,
  });
}

export function useDeleteRun() {
  const { dispatch } = useServices();
  const invalidate = useDispatchInvalidation();

  return useMutation({
    mutationFn: (runId: string) => dispatch.deleteRun(runId),
    onSuccess: invalidate,
  });
}

export function useAddJobToRun() {
  const { dispatch } = useServices();
  const invalidate = useDispatchInvalidation();

  return useMutation({
    mutationFn: ({ runId, jobId }: { runId: string; jobId: string }) =>
      dispatch.addJobToRun(runId, jobId),
    onSuccess: invalidate,
  });
}

export function useRemoveJobFromRun() {
  const { dispatch } = useServices();
  const invalidate = useDispatchInvalidation();

  return useMutation({
    mutationFn: ({ runId, jobId }: { runId: string; jobId: string }) =>
      dispatch.removeJobFromRun(runId, jobId),
    onSuccess: invalidate,
  });
}

/** The run's planned date (21 Oct). Returns the run under its new date. */
export function useSetRunDate() {
  const { dispatch } = useServices();
  const invalidate = useDispatchInvalidation();

  return useMutation({
    mutationFn: ({ runId, date }: { runId: string; date: string }) =>
      dispatch.setRunDate(runId, date),
    onSuccess: invalidate,
  });
}

export function useReorderRun() {
  const { dispatch } = useServices();
  const invalidate = useDispatchInvalidation();

  return useMutation({
    mutationFn: ({ runId, jobIds }: { runId: string; jobIds: readonly string[] }) =>
      dispatch.reorderRun(runId, jobIds),
    onSuccess: invalidate,
  });
}

/**
 * I11 — Google Route Optimization.
 *
 * Slower than the other writes on purpose: it is a network call to Google in
 * the real build, and a spinner that resolves instantly trains the allocator to
 * expect something the shipped version cannot deliver.
 */
export function useOptimiseRun() {
  const { dispatch } = useServices();
  const invalidate = useDispatchInvalidation();

  return useMutation({
    mutationFn: (runId: string) => dispatch.optimiseRun(runId),
    onSuccess: invalidate,
  });
}

/* ── Staffing it ────────────────────────────────────────────────────────── */

export function useAssignRun() {
  const { dispatch } = useServices();
  const invalidate = useDispatchInvalidation();

  return useMutation({
    mutationFn: ({ runId, driverId }: { runId: string; driverId: string }) =>
      dispatch.assignRun(runId, driverId),
    onSuccess: invalidate,
  });
}

export function useUnassignRun() {
  const { dispatch } = useServices();
  const invalidate = useDispatchInvalidation();

  return useMutation({
    mutationFn: (runId: string) => dispatch.unassignRun(runId),
    onSuccess: invalidate,
  });
}
