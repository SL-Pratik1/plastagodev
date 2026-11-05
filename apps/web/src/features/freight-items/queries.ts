import type { FreightItem, FreightItemWrite } from '@plastago/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { queryKeys } from '@/lib/query-keys';
import { useServices } from '@/services/services-context';

/**
 * Freight items (Matt, 2 Nov) — Create job lists them, the rate cards price
 * the set-price ones, and Settings manages them.
 *
 * One small list, cached for five minutes: items change a few times a year.
 */
export function useFreightItems() {
  const { freightItems } = useServices();
  return useQuery({
    queryKey: queryKeys.freightItems.list(),
    queryFn: () => freightItems.list(),
    staleTime: 5 * 60 * 1000,
  });
}

/** The items a NEW job may be booked as — switched-off ones are not offered. */
export function useActiveFreightItems(): FreightItem[] {
  const { data } = useFreightItems();
  return useMemo(() => (data ?? []).filter((item) => !item.archived), [data]);
}

/**
 * Every write refreshes the list — and settings, whose rate tables name the
 * set-price items as their price columns.
 */
function useFreightItemMutation<TInput>(mutationFn: (input: TInput) => Promise<FreightItem>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (saved) => {
      // Into the cached list at once, so a dialog reopened straight away sees it.
      queryClient.setQueryData<FreightItem[]>(queryKeys.freightItems.list(), (current) =>
        current
          ? current.some((item) => item.id === saved.id)
            ? current.map((item) => (item.id === saved.id ? saved : item))
            : [...current, saved]
          : current,
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.freightItems.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.settings.all });
    },
  });
}

export function useCreateFreightItem() {
  const { freightItems } = useServices();
  return useFreightItemMutation((input: FreightItemWrite) => freightItems.create(input));
}

export function useUpdateFreightItem() {
  const { freightItems } = useServices();
  return useFreightItemMutation(({ id, input }: { id: string; input: FreightItemWrite }) =>
    freightItems.update(id, input),
  );
}

export function useSetFreightItemArchived() {
  const { freightItems } = useServices();
  return useFreightItemMutation(({ id, archived }: { id: string; archived: boolean }) =>
    archived ? freightItems.archive(id) : freightItems.restore(id),
  );
}
