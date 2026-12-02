import type { InvoiceChargeAdd, InvoiceLineChange, InvoiceLineRemove } from '@plastago/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query-keys';
import { useServices } from '@/services/services-context';
import type { ListQuery } from '@/services/types';

export function useInvoiceList(query: ListQuery) {
  const { invoices } = useServices();
  return useQuery({
    queryKey: queryKeys.invoices.list(query),
    queryFn: () => invoices.list(query),
    placeholderData: (previous) => previous,
  });
}

/**
 * The Invoices page's tab badges (27 Nov): waiting for approval, and awaiting a
 * PO. Refetched on an interval as well as after every invoice write, like the
 * queue badges — invoices arrive when a driver completes a job somewhere else.
 */
export function useInvoiceCounts() {
  const { invoices } = useServices();
  return useQuery({
    queryKey: queryKeys.invoices.counts(),
    queryFn: () => invoices.counts(),
    refetchInterval: 60_000,
    staleTime: 15_000,
  });
}

export function useInvoice(id: string | undefined) {
  const { invoices } = useServices();
  return useQuery({
    queryKey: queryKeys.invoices.detail(id ?? 'none'),
    queryFn: () => invoices.get(id ?? ''),
    enabled: Boolean(id),
  });
}

/**
 * Invoice mutations invalidate four domains, because an invoice is never only
 * an invoice.
 *
 * The awaiting-PO **queue**, the dashboard **tile** and the invoice **row** are
 * three views of one fact (M7.3, M9.4). Recording the PO that releases an
 * invoice has to empty the queue row and shrink the nav badge — invalidating
 * only `invoices` left the row sitting there with a PO printed beside it, which
 * is exactly how a queue stops being trusted.
 */
function useInvoiceMutation<TInput, TResult>(
  mutationFn: (input: TInput) => Promise<TResult>,
  options: { refreshOnRefusal?: boolean } = {},
) {
  const queryClient = useQueryClient();
  const refresh = () => {
    for (const queryKey of [
      queryKeys.invoices.all,
      queryKeys.queues.all,
      queryKeys.jobs.all,
      queryKeys.dashboard.all,
      queryKeys.notifications.all,
    ]) {
      void queryClient.invalidateQueries({ queryKey });
    }
  };

  return useMutation({
    mutationFn,
    onSuccess: refresh,
    // A refusal like "somebody changed this charge a moment ago" means the page is stale.
    onError: options.refreshOnRefusal ? refresh : undefined,
  });
}

/**
 * M7.1 — raise the invoice for a finished job.
 *
 * Goes through `useInvoiceMutation` like every other write here, and the jobs
 * invalidation is the part that matters on this one: the job's own invoice
 * badge is what the office reads to know the work is billed, and it changes as
 * a result of this call.
 */
export function useRaiseInvoiceForJob() {
  const { invoices } = useServices();
  return useInvoiceMutation((jobId: string) => invoices.raiseForJob(jobId));
}

export function useSendInvoices() {
  const { invoices } = useServices();
  return useInvoiceMutation((ids: readonly string[]) => invoices.send(ids));
}

export function useApproveInvoices() {
  const { invoices } = useServices();
  return useInvoiceMutation((ids: readonly string[]) => invoices.approve(ids));
}

export function useRecordPo() {
  const { invoices } = useServices();
  return useInvoiceMutation(({ id, poNumber }: { id: string; poNumber: string }) =>
    invoices.recordPo(id, poNumber),
  );
}

export function useRetryXero() {
  const { invoices } = useServices();
  return useInvoiceMutation((id: string) => invoices.retryXero(id));
}

/** Re-reads the invoice afterwards, so its email history shows the new attempt. */
export function useResendInvoice() {
  const { invoices } = useServices();
  return useInvoiceMutation((id: string) => invoices.resend(id));
}

/* ── Changing an unsent invoice (Matt, 16 Nov) ───────────────────────────── */

/** Every one refreshes the invoice, its job and the queues — a change to money. */
export function useChangeInvoiceLine() {
  const { invoices } = useServices();
  return useInvoiceMutation(
    ({ id, lineId, input }: { id: string; lineId: string; input: InvoiceLineChange }) =>
      invoices.changeLine(id, lineId, input),
  );
}

export function useAddInvoiceCharge() {
  const { invoices } = useServices();
  return useInvoiceMutation(({ id, input }: { id: string; input: InvoiceChargeAdd }) =>
    invoices.addCharge(id, input),
  );
}

/**
 * Takes the charge off the job as well (Matthew, 1 Dec) — the job page's
 * charges and totals refresh with the invoice, as they do from the job card.
 * Refreshed on a refusal too, like the job card's: the charge may have been
 * changed or removed by somebody else meanwhile.
 */
export function useRemoveInvoiceLine() {
  const { invoices } = useServices();
  return useInvoiceMutation(
    ({ id, lineId, input }: { id: string; lineId: string; input: InvoiceLineRemove }) =>
      invoices.removeLine(id, lineId, input),
    { refreshOnRefusal: true },
  );
}

/**
 * A PDF request changes nothing, so it does not invalidate anything — the
 * rendering happens server-side and the file arrives by another route (§6A.6).
 */
export function useRequestInvoicePdf() {
  const { invoices } = useServices();
  return useMutation({ mutationFn: (ids: readonly string[]) => invoices.requestPdf(ids) });
}
