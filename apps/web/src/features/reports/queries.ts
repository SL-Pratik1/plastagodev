import type { PickupReportEmailWrite, PickupVolumeFilters, ReportFilters } from '@plastago/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query-keys';
import { useServices } from '@/services/services-context';
import type { ListQuery } from '@/services/types';

/**
 * Reports are expensive and rarely change within a session, so they cache for
 * five minutes and are keyed on their full filter set. `enabled` gates each one
 * on its tab being open — running all four on mount would make the first paint
 * four times slower for no benefit.
 */
const REPORT_CACHE = { staleTime: 5 * 60 * 1000 } as const;

/**
 * Matt's Pickup Volumes report (2 Nov). `keepPreviousData` because ticking one
 * more customer re-runs it: the last report stays on screen, marked as
 * refreshing, rather than the whole tab blinking back to a skeleton.
 */
export function usePickupVolumeReport(filters: PickupVolumeFilters, enabled: boolean) {
  const { reports } = useServices();
  return useQuery({
    queryKey: queryKeys.reports.pickupVolumes(filters),
    queryFn: () => reports.pickupVolumes(filters),
    enabled,
    placeholderData: keepPreviousData,
    ...REPORT_CACHE,
  });
}

/* ── The monthly pickup report email (Matt, 16 Nov) ─────────────────────── */

export function usePickupReportEmail(accountId: string) {
  const { reports } = useServices();
  return useQuery({
    queryKey: queryKeys.reports.pickupReportEmail(accountId),
    queryFn: () => reports.pickupReportEmail(accountId),
  });
}

export function useSavePickupReportEmail(accountId: string) {
  const { reports } = useServices();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: PickupReportEmailWrite) => reports.savePickupReportEmail(accountId, input),
    onSuccess: (saved) => {
      queryClient.setQueryData(queryKeys.reports.pickupReportEmail(accountId), saved);
    },
  });
}

/** Refreshes the card either way — a failed send is listed too. */
export function useSendPickupReportEmail(accountId: string) {
  const { reports } = useServices();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => reports.sendPickupReportEmail(accountId),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.reports.pickupReportEmail(accountId) }),
  });
}

export function useMonthlyVolumeReport(filters: ReportFilters, enabled: boolean) {
  const { reports } = useServices();
  return useQuery({
    queryKey: queryKeys.reports.monthlyVolume(filters),
    queryFn: () => reports.monthlyVolume(filters),
    enabled,
    ...REPORT_CACHE,
  });
}

export function useZoneVolumeReport(filters: ReportFilters, enabled: boolean) {
  const { reports } = useServices();
  return useQuery({
    queryKey: queryKeys.reports.zoneVolume(filters),
    queryFn: () => reports.zoneVolume(filters),
    enabled,
    ...REPORT_CACHE,
  });
}

export function useFinancialReport(filters: ReportFilters, enabled: boolean) {
  const { reports } = useServices();
  return useQuery({
    queryKey: queryKeys.reports.financial(filters),
    queryFn: () => reports.financial(filters),
    enabled,
    ...REPORT_CACHE,
  });
}

export function useCertificates(query: ListQuery, enabled: boolean) {
  const { reports } = useServices();
  return useQuery({
    queryKey: queryKeys.reports.certificates(query),
    queryFn: () => reports.certificates(query),
    enabled,
    placeholderData: (previous) => previous,
  });
}

export function useIssueCertificate() {
  const { reports } = useServices();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => reports.issueCertificate(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.reports.all }),
  });
}

/**
 * The office's own preview of the document.
 *
 * Not invalidating anything: minting a link changes nothing about the
 * certificate, and a refetch here would only flicker the table.
 */
export function useCertificatePdf() {
  const { reports } = useServices();
  return useMutation({ mutationFn: (id: string) => reports.certificatePdf(id) });
}

export function useResendCertificate() {
  const { reports } = useServices();
  return useMutation({ mutationFn: (id: string) => reports.resendCertificate(id) });
}

/** A sample certificate on one brand (2 Nov) — renders on demand, changes nothing. */
export function usePreviewCertificate() {
  const { reports } = useServices();
  return useMutation({ mutationFn: (brandId: string) => reports.previewCertificate(brandId) });
}
