import type { XeroCustomerLink, XeroInvoiceStatus } from '@plastago/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query-keys';
import { useServices } from '@/services/services-context';

/**
 * The Xero connection (I1 · M7.8).
 *
 * ── Why the status is polled at all ───────────────────────────────────────
 * A Xero connection can stop working without anybody touching PlastaGo: the
 * grant is revoked from inside Xero, or the sixty-day refresh window lapses.
 * A page that only ever reads on mount would keep showing "Connected" to
 * somebody looking at it precisely because they suspect it is not.
 *
 * Polling is slow — a minute — because the state changes on the order of
 * days and the page is usually left open on a second monitor.
 */
const POLL_MS = 60_000;

export function useXeroStatus() {
  const { xero } = useServices();

  return useQuery({
    queryKey: queryKeys.xero.status(),
    queryFn: () => xero.status(),
    refetchInterval: POLL_MS,
    /*
     * The most valuable refetch of all: somebody who has just come back from
     * the Xero consent screen in another tab, or who has switched away to
     * revoke the grant and switched back to check.
     */
    refetchOnWindowFocus: true,
  });
}

/**
 * Starts the handshake, then navigates the whole window to Xero.
 *
 * ── Why `window.location.assign` and not a fetch-follow or a popup ────────
 * Xero's consent screen is a full third-party login. It cannot render inside
 * an XHR response, and a popup is blocked in exactly the case that matters —
 * an administrator clicking Connect for the first time, on a browser with
 * default settings. Replacing the window is what actually works, and it is
 * also what a user expects when they are about to be asked for a password
 * belonging to somebody other than us.
 *
 * The URL is pinned to `login.xero.com` in the service layer, so this cannot
 * become an open redirect.
 */
export function useConnectXero() {
  const { xero } = useServices();

  return useMutation({
    mutationFn: () => xero.beginConnect(),
    onSuccess: ({ authorizeUrl }) => {
      window.location.assign(authorizeUrl);
    },
  });
}

/**
 * "Send invoices as: Draft / Approved" (25 Nov). The answer IS the page's new
 * status — written straight into the cache, so the byline updates at once.
 */
export function useSetXeroInvoiceStatus() {
  const { xero } = useServices();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (invoiceStatus: XeroInvoiceStatus) => xero.setInvoiceStatus(invoiceStatus),
    onSuccess: (status) => {
      queryClient.setQueryData(queryKeys.xero.status(), status);
    },
  });
}

export function useDisconnectXero() {
  const { xero } = useServices();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: () => xero.disconnect(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.xero.all });
    },
  });
}

/* ── Customer ↔ Xero contact (27 Nov) ────────────────────────────────────── */

/**
 * One customer's link — the customer card and the invoice page.
 *
 * Cheap: the API answers from PlastaGo alone, never from Xero. Refetched on
 * focus, because the usual reason to come back to this tab is having just
 * archived or merged a contact in Xero in another one.
 */
export function useXeroContactLink(accountId: string | undefined, enabled = true) {
  const { xero } = useServices();

  return useQuery({
    queryKey: queryKeys.xero.contactLink(accountId ?? ''),
    queryFn: () => xero.contactLink(accountId ?? ''),
    enabled: enabled && Boolean(accountId),
    refetchOnWindowFocus: true,
  });
}

/**
 * The link picker's list. Each search text and page is its own cache entry,
 * so paging back is instant; `placeholderData` keeps the previous list on
 * screen while the next one loads, rather than flashing an empty state.
 */
export function useXeroContactSearch(search: string, page: number, enabled: boolean) {
  const { xero } = useServices();

  return useQuery({
    queryKey: queryKeys.xero.contacts(search, page),
    queryFn: () => xero.searchContacts({ search, page }),
    enabled,
    staleTime: 30_000,
    retry: false,
    placeholderData: (previous) => previous,
  });
}

/** The Customers banner. */
export function useXeroLinkSummary() {
  const { xero } = useServices();

  return useQuery({
    queryKey: queryKeys.xero.linkSummary(),
    queryFn: () => xero.linkSummary(),
    refetchOnWindowFocus: true,
  });
}

/**
 * After a link changes, everything that shows one is stale: this customer's
 * card, the banner's counts, the picker's "Also linked to" notes, and the
 * Customers grid's Xero column.
 */
async function afterLinkChange(
  queryClient: ReturnType<typeof useQueryClient>,
  link: XeroCustomerLink,
): Promise<void> {
  queryClient.setQueryData(queryKeys.xero.contactLink(link.accountId), link);
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.xero.linkSummary() }),
    queryClient.invalidateQueries({ queryKey: [...queryKeys.xero.all, 'contacts'] }),
    queryClient.invalidateQueries({ queryKey: queryKeys.customers.all }),
  ]);
}

export function useLinkXeroContact(accountId: string) {
  const { xero } = useServices();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (contactId: string) => xero.linkContact(accountId, contactId),
    onSuccess: (link) => afterLinkChange(queryClient, link),
  });
}

export function useUnlinkXeroContact(accountId: string) {
  const { xero } = useServices();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: () => xero.unlinkContact(accountId),
    onSuccess: (link) => afterLinkChange(queryClient, link),
  });
}
