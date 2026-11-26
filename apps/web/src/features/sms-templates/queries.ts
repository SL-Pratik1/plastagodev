import type { SmsTemplate, SmsTemplateKey, SmsTemplateWrite } from '@plastago/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query-keys';
import { useServices } from '@/services/services-context';

/**
 * SMS templates (Matt, 5 Nov) — Settings → SMS templates.
 *
 * Read when the tab opens and after every save; nothing else needs them.
 */
export function useSmsTemplates() {
  const { smsTemplates } = useServices();
  return useQuery({
    queryKey: queryKeys.smsTemplates.list(),
    queryFn: () => smsTemplates.list(),
    staleTime: 60 * 1000,
  });
}

/** A save or a reset swaps the one template in the cached list, then refetches. */
function useTemplateMutation<TInput>(mutationFn: (input: TInput) => Promise<SmsTemplate>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (saved) => {
      queryClient.setQueryData<SmsTemplate[]>(queryKeys.smsTemplates.list(), (current) =>
        current?.map((template) => (template.key === saved.key ? saved : template)),
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.smsTemplates.all });
    },
  });
}

export function useSaveSmsTemplate() {
  const { smsTemplates } = useServices();
  return useTemplateMutation(
    ({ key, input }: { key: SmsTemplateKey; input: SmsTemplateWrite }) =>
      smsTemplates.save(key, input),
  );
}

/** The On/Off switch (Matt, 16 Nov). */
export function useSetSmsEnabled() {
  const { smsTemplates } = useServices();
  return useTemplateMutation(({ key, enabled }: { key: SmsTemplateKey; enabled: boolean }) =>
    smsTemplates.setEnabled(key, enabled),
  );
}

export function useResetSmsTemplate() {
  const { smsTemplates } = useServices();
  return useTemplateMutation((key: SmsTemplateKey) => smsTemplates.reset(key));
}

/** The unsaved edit, rendered by the server — the same code that sends it. */
export function usePreviewSmsTemplate() {
  const { smsTemplates } = useServices();
  return useMutation({
    mutationFn: ({ key, input }: { key: SmsTemplateKey; input: SmsTemplateWrite }) =>
      smsTemplates.preview(key, input),
  });
}

export function useSendTestSms() {
  const { smsTemplates } = useServices();
  return useMutation({
    mutationFn: ({ key, input }: { key: SmsTemplateKey; input: SmsTemplateWrite }) =>
      smsTemplates.sendTest(key, input),
  });
}
