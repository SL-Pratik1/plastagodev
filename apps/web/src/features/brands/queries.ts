import type { Brand, BrandWrite } from '@plastago/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { queryKeys } from '@/lib/query-keys';
import type { BrandImageSlot } from '@/services/types';
import { useServices } from '@/services/services-context';

/**
 * Brands (2 Nov) — read by every picker and every screen that names a brand.
 *
 * One small list, cached for five minutes: brands change a few times a year,
 * and a customer grid naming the brand on every row must not refetch it.
 */
export function useBrands() {
  const { brands } = useServices();
  return useQuery({
    queryKey: queryKeys.brands.list(),
    queryFn: () => brands.list(),
    staleTime: 5 * 60 * 1000,
  });
}

/** The brands a NEW customer, staff member or template may be put on. */
export function useActiveBrands(): Brand[] {
  const { data } = useBrands();
  return useMemo(() => (data ?? []).filter((brand) => brand.active), [data]);
}

/**
 * id → brand, for screens that only hold the id.
 *
 * `nameOf` falls back to "—" rather than the raw id: an ObjectId on a badge
 * tells the office nothing, and the list is still loading for a moment.
 */
export function useBrandLookup() {
  const { data } = useBrands();
  return useMemo(() => {
    const byId = new Map((data ?? []).map((brand) => [brand.id, brand]));
    return {
      byId,
      nameOf: (id: string) => byId.get(id)?.name ?? '—',
      /**
       * The prefix that brand's invoices print — for `formatInvoiceNumber`.
       * Each brand has its own (2 Nov); the number is one shared counter.
       */
      prefixOf: (brandId: string | null | undefined) =>
        (brandId ? byId.get(brandId)?.invoicePrefix : undefined) ?? '',
    };
  }, [data]);
}

/**
 * Every brand write refreshes the list — and settings, because the invoice
 * templates screen names each template's brand.
 */
function useBrandMutation<TInput>(mutationFn: (input: TInput) => Promise<Brand>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (saved) => {
      /*
       * ⚠️ The saved brand goes into the cached list AT ONCE, before the
       * refetch. "Add brand" opens the new brand for its images straight away,
       * and a dialog that mounted before the list knew the brand seeded its
       * form blank — found in QA, one Save away from wiping the new brand.
       */
      queryClient.setQueryData<Brand[]>(queryKeys.brands.list(), (current) =>
        current
          ? current.some((brand) => brand.id === saved.id)
            ? current.map((brand) => (brand.id === saved.id ? saved : brand))
            : [...current, saved]
          : current,
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.brands.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.settings.all });
    },
  });
}

export function useCreateBrand() {
  const { brands } = useServices();
  return useBrandMutation((input: BrandWrite) => brands.create(input));
}

export function useUpdateBrand() {
  const { brands } = useServices();
  return useBrandMutation(({ id, input }: { id: string; input: BrandWrite }) =>
    brands.update(id, input),
  );
}

export function useArchiveBrand() {
  const { brands } = useServices();
  return useBrandMutation((id: string) => brands.archive(id));
}

export function useRestoreBrand() {
  const { brands } = useServices();
  return useBrandMutation((id: string) => brands.restore(id));
}

export function useUploadBrandImage() {
  const { brands } = useServices();
  return useBrandMutation(({ id, slot, file }: { id: string; slot: BrandImageSlot; file: File }) =>
    brands.uploadImage(id, slot, file),
  );
}

export function useRemoveBrandImage() {
  const { brands } = useServices();
  return useBrandMutation(({ id, slot }: { id: string; slot: BrandImageSlot }) =>
    brands.removeImage(id, slot),
  );
}
