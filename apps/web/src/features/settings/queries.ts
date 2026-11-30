import { DRIVER_LIST_NAMES } from '@plastago/shared';
import type {
  AdditionalServiceCreate,
  AdditionalServiceUpdate,
  DriverListName,
  DriverListWrite,
  InvoiceSendingSetting,
  InvoiceTemplateWrite,
  InvoicingSettings,
  RateCardCreate,
  RateCardServicePricesWrite,
  RateScheduleCreate,
  ZoneCreate,
  ZonePricesSet,
} from '@plastago/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query-keys';
import { useServices } from '@/services/services-context';

export function useSettings() {
  const { settings } = useServices();
  return useQuery({
    queryKey: queryKeys.settings.detail(),
    queryFn: () => settings.get(),
    // Settings change rarely and are read by several tabs; refetching on every
    // tab switch would be pure waste.
    staleTime: 5 * 60 * 1000,
  });
}

/**
 * One mutation per section rather than a single save.
 *
 * Invoicing is the only writable section today, but the seam stays: a single
 * PUT of the whole settings object would make two people editing different
 * sections silently overwrite each other, and pricing is next in line to
 * become editable.
 */
function useSettingsMutation<TInput, TResult>(mutationFn: (input: TInput) => Promise<TResult>) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.settings.all });
      // Settings feed the dashboard's at-risk counts, so it has to re-read.
      void queryClient.invalidateQueries({ queryKey: queryKeys.dashboard.all });
    },
  });
}

/*
 * There is no `useSaveGeneralSettings`, and no `saveGeneral` on the settings
 * service either. The General tab is gone and so is `PUT /settings/general` —
 * see the note in `@plastago/shared`'s settings schema. The SLA still drives
 * every job's target date; it is a seed-time value now rather than a form.
 *
 * There is likewise no `useSaveNotificationSettings`, `useSaveCredentialTypes`
 * or `useTestIntegration`. Those three sections were removed outright: every
 * one of them wrote a value nothing downstream ever read.
 */

export function useSaveInvoicingSettings() {
  const { settings } = useServices();
  return useSettingsMutation((input: InvoicingSettings) => settings.saveInvoicing(input));
}

/** "When a job is completed: Hold for approval / Send automatically" (27 Nov). Super Admin only. */
export function useSetInvoiceSending() {
  const { settings } = useServices();
  return useSettingsMutation((input: InvoiceSendingSetting) => settings.setInvoiceSending(input));
}

/*
 * The invoice logo moved to the brand (2 Nov) — see `features/brands/queries`.
 */

/* ── The certificate signature (M9.5 · F52) ──────────────────────────────── */

export function useUploadCertificateSignature() {
  const { settings } = useServices();
  return useSettingsMutation((file: File) => settings.uploadCertificateSignature(file));
}

export function useRemoveCertificateSignature() {
  const { settings } = useServices();
  return useSettingsMutation(() => settings.removeCertificateSignature());
}

/**
 * A rendered sample of one template.
 *
 * ⚠️ Deliberately NOT invalidating anything. A preview changes no setting — it
 * draws a throwaway document — and refetching the whole settings tree behind a
 * preview would remount the form somebody is still editing.
 */
export function usePreviewTemplate() {
  const { settings } = useServices();
  return useMutation({ mutationFn: (id: string) => settings.previewTemplate(id) });
}

/* ── Pricing (M6.1, M6.2) ────────────────────────────────────────────────── */

/**
 * A pricing write, which invalidates one thing the invoicing writes do not.
 *
 * ⚠️ `queryKeys.lookups.all` as well as settings. Rate cards populate the
 * dropdowns on new-customer, the customers filter and lead conversion, and
 * those are cached for an HOUR — so without this a card created on this screen
 * would be invisible everywhere else for the rest of the session, which reads
 * as the save having silently failed.
 */
function usePricingMutation<TInput, TResult>(mutationFn: (input: TInput) => Promise<TResult>) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.settings.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.lookups.all });
      /*
       * Jobs and quotes too: a new schedule changes what the next booking is
       * priced at, and a stale preview would quote yesterday's rate.
       */
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs.all });
    },
  });
}

/* ── Zones (M6.3) ────────────────────────────────────────────────────────── */

/**
 * ⚠️ All four use `usePricingMutation`, which invalidates `lookups.all` as well
 * as settings. The zone register is cached for an HOUR, so without it a zone
 * added here would be missing from every picker and filter for the rest of the
 * session — which reads as the save having silently failed.
 */
export function useCreateZone() {
  const { settings } = useServices();
  return usePricingMutation((input: ZoneCreate) => settings.createZone(input));
}

export function useRenameZone() {
  const { settings } = useServices();
  return usePricingMutation((input: { id: string; label: string }) =>
    settings.renameZone(input.id, { label: input.label }),
  );
}

export function useReorderZones() {
  const { settings } = useServices();
  return usePricingMutation((zoneIds: readonly string[]) => settings.reorderZones(zoneIds));
}

export function useArchiveZone() {
  const { settings } = useServices();
  return usePricingMutation((id: string) => settings.archiveZone(id));
}

/** A new zone's prices on the cards that have none for it (20 Nov). */
export function useSetZonePrices() {
  const { settings } = useServices();
  return usePricingMutation((input: { id: string; prices: ZonePricesSet }) =>
    settings.setZonePrices(input.id, input.prices),
  );
}

export function useRestoreZone() {
  const { settings } = useServices();
  return usePricingMutation((id: string) => settings.restoreZone(id));
}

export function useCreateRateCard() {
  const { settings } = useServices();
  return usePricingMutation((input: RateCardCreate) => settings.createRateCard(input));
}

export function useRenameRateCard() {
  const { settings } = useServices();
  return usePricingMutation((input: { id: string; label: string }) =>
    settings.renameRateCard(input.id, { label: input.label }),
  );
}

/** A card's own additional-charge prices (Matt, 16 Nov). */
export function useSetRateCardServicePrices() {
  const { settings } = useServices();
  return usePricingMutation((input: { id: string } & RateCardServicePricesWrite) =>
    settings.setRateCardServicePrices(input.id, { prices: input.prices }),
  );
}

/** M6.2 — add a dated version. There is no "edit these rates" counterpart. */
export function useIssueSchedule() {
  const { settings } = useServices();
  return usePricingMutation((input: { id: string; schedule: RateScheduleCreate }) =>
    settings.issueSchedule(input.id, input.schedule),
  );
}

/**
 * Undo a schedule issued with the wrong start date.
 *
 * A pricing mutation, not a settings one: removing a schedule changes what a
 * card charges, and the rate-card dropdowns cached for an hour elsewhere have
 * to hear about it.
 */
export function useDeleteSchedule() {
  const { settings } = useServices();
  return usePricingMutation((input: { id: string; effectiveFrom: string }) =>
    settings.deleteSchedule(input.id, input.effectiveFrom),
  );
}

export function useDeleteRateCard() {
  const { settings } = useServices();
  return usePricingMutation((id: string) => settings.deleteRateCard(id));
}

export function useCreateAdditionalService() {
  const { settings } = useServices();
  return usePricingMutation((input: AdditionalServiceCreate) =>
    settings.createAdditionalService(input),
  );
}

export function useUpdateAdditionalService() {
  const { settings } = useServices();
  return usePricingMutation((input: { code: string; patch: AdditionalServiceUpdate }) =>
    settings.updateAdditionalService(input.code, input.patch),
  );
}

export function useDeleteAdditionalService() {
  const { settings } = useServices();
  return usePricingMutation((code: string) => settings.deleteAdditionalService(code));
}

/** Switch a charge type off or back on (27 Nov). */
export function useSetAdditionalServiceActive() {
  const { settings } = useServices();
  return usePricingMutation((input: { code: string; active: boolean }) =>
    settings.setAdditionalServiceActive(input.code, input.active),
  );
}

/* ── Invoice templates (M7.5) ────────────────────────────────────────────── */

export function useCreateInvoiceTemplate() {
  const { settings } = useServices();
  return useSettingsMutation((input: InvoiceTemplateWrite) =>
    settings.createInvoiceTemplate(input),
  );
}

export function useUpdateInvoiceTemplate() {
  const { settings } = useServices();
  return useSettingsMutation((input: { id: string; body: InvoiceTemplateWrite }) =>
    settings.updateInvoiceTemplate(input.id, input.body),
  );
}

export function useDeleteInvoiceTemplate() {
  const { settings } = useServices();
  return useSettingsMutation((id: string) => settings.deleteInvoiceTemplate(id));
}

/* ── What the driver app asks (Matt, 21 Oct) ─────────────────────────────── */

/**
 * The four driver lists. Also what the office reads a driver's answer back
 * through — a reason or a contamination type is stored as its key.
 */
export function useDriverLists() {
  const { settings } = useServices();
  return useQuery({
    queryKey: queryKeys.settings.driverLists(),
    queryFn: () => settings.driverLists(),
    staleTime: 5 * 60 * 1000,
  });
}

export function useSaveDriverList() {
  const { settings } = useServices();
  return useSettingsMutation((input: { list: DriverListName; write: DriverListWrite }) =>
    settings.saveDriverList(input.list, input.write),
  );
}

/** How many options each driver list has switched on — the Settings sub-tab badges. */
export function useActiveOptionCounts(): Partial<Record<DriverListName, number>> {
  const { data } = useDriverLists();
  if (!data) return {};
  return Object.fromEntries(
    DRIVER_LIST_NAMES.map((name) => [name, data[name].filter((option) => option.active).length]),
  );
}
