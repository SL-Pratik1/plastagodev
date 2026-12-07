import {
  DEFAULT_BOOKING_CONFIRMATIONS,
  renderBookingConfirmations,
  type BookingConfirmationSettings,
  type BookingConfirmationWrite,
  type PortalBookingConfirmations,
  type Settings,
} from '@plastago/shared';
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query-keys';
import { useServices } from '@/services/services-context';

/**
 * "Confirm before you book" (client, 7 Dec) — the wording of the three ticks
 * on the customer's booking form.
 *
 * Two audiences: the Super Admin who words it (Settings → Booking form) and
 * the customer who reads it, with their own fees filled in by the API.
 */

/* ── Settings → Booking form (Super Admin) ─────────────────────────────── */

export function useBookingConfirmationSettings() {
  const { bookingConfirmations } = useServices();
  return useQuery({
    queryKey: queryKeys.bookingConfirmations.settings(),
    queryFn: () => bookingConfirmations.get(),
    staleTime: 60 * 1000,
  });
}

/** A save or a reset swaps the cached settings, then refetches everything about the box. */
function useWordingMutation<TInput>(
  mutationFn: (input: TInput) => Promise<BookingConfirmationSettings>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (saved) => {
      queryClient.setQueryData(queryKeys.bookingConfirmations.settings(), saved);
      void queryClient.invalidateQueries({ queryKey: queryKeys.bookingConfirmations.all });
    },
  });
}

export function useSaveBookingConfirmations() {
  const { bookingConfirmations } = useServices();
  return useWordingMutation((input: BookingConfirmationWrite) => bookingConfirmations.save(input));
}

export function useResetBookingConfirmations() {
  const { bookingConfirmations } = useServices();
  return useWordingMutation(() => bookingConfirmations.reset());
}

/* ── The portal ─────────────────────────────────────────────────────────── */

/**
 * The box as the signed-in customer reads it: title, intro, three labels and
 * hints with every `{placeholder}` already filled in from THEIR rate card,
 * plus their futile and contamination fees (ex GST, and as "$120"-style
 * display strings, null when there is no amount to quote).
 *
 * Cached for five minutes: the wording and the fees change rarely, and the
 * dashboard, the job page and the booking form all read it.
 */
export function usePortalBookingConfirmations(): UseQueryResult<PortalBookingConfirmations> {
  const { bookingConfirmations } = useServices();
  return useQuery({
    queryKey: queryKeys.bookingConfirmations.portal(),
    queryFn: () => bookingConfirmations.portal(),
    staleTime: 5 * 60 * 1000,
  });
}

/**
 * The shipped wording with no amounts in it — something to draw while the
 * customer's own box is loading, or if it could not be fetched. Reads "a
 * futile fee applies": never a wrong amount, never "{futileFee}".
 */
export const BOOKING_CONFIRMATIONS_WITHOUT_FEES: PortalBookingConfirmations = {
  ...renderBookingConfirmations(DEFAULT_BOOKING_CONFIRMATIONS, {
    futileFee: null,
    contaminationFee: null,
  }),
  futileFee: null,
  contaminationFee: null,
  futileFeeDisplay: null,
  contaminationFeeDisplay: null,
};

/* ── The console: the standard prices ─────────────────────────────────── */

export interface StandardFees {
  /** Ex GST, from Settings → Pricing → Additional charges. Null: missing, off, or a percentage. */
  futileFee: string | null;
  contaminationFee: string | null;
}

/**
 * The standard futile and contamination prices, for console copy that quotes
 * them ("$120 each"). Read off the settings every staff member can already
 * load, sharing its cache — not a call of its own.
 *
 * `enabled` false for a seat that is never shown money, so it does not load
 * the settings just to throw them away.
 */
export function useStandardFees(enabled = true) {
  const { settings } = useServices();
  return useQuery({
    queryKey: queryKeys.settings.detail(),
    queryFn: () => settings.get(),
    staleTime: 5 * 60 * 1000,
    enabled,
    select: standardFeesOf,
  });
}

function standardFeesOf(settings: Settings): StandardFees {
  const fixedPrice = (code: string): string | null => {
    const service = settings.pricing.additionalServices.find(
      (candidate) => candidate.code === code,
    );
    return service && service.active && service.kind === 'fixed' ? service.value : null;
  };
  return {
    futileFee: fixedPrice('futile-pickup'),
    contaminationFee: fixedPrice('contamination'),
  };
}
