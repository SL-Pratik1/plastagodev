import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query-keys';
import { useServices } from '@/services/services-context';

/**
 * The job's photos behind an invoice's public link (Matt, 2 Nov).
 *
 * The image links inside are signed and short-lived, so the page is fetched
 * fresh on each visit rather than kept: an hour-old cached response would show
 * a page of broken images.
 */
export function usePublicJobPhotos(token: string) {
  const { publicPhotos } = useServices();
  return useQuery({
    queryKey: queryKeys.publicPhotos.view(token),
    queryFn: () => publicPhotos.view(token),
    staleTime: 0,
    gcTime: 0,
  });
}
