import type { EmailTemplate, EmailTemplateKey, EmailTemplateWrite } from '@plastago/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query-keys';
import { useServices } from '@/services/services-context';

/**
 * Email templates (Matt, 2 Nov) — Settings → Email templates.
 *
 * Read when the tab opens and after every save; nothing else needs them.
 */
export function useEmailTemplates() {
  const { emailTemplates } = useServices();
  return useQuery({
    queryKey: queryKeys.emailTemplates.list(),
    queryFn: () => emailTemplates.list(),
    staleTime: 60 * 1000,
  });
}

/** A save or a reset swaps the one template in the cached list, then refetches. */
function useTemplateMutation<TInput>(mutationFn: (input: TInput) => Promise<EmailTemplate>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (saved) => {
      queryClient.setQueryData<EmailTemplate[]>(queryKeys.emailTemplates.list(), (current) =>
        current?.map((template) => (template.key === saved.key ? saved : template)),
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.emailTemplates.all });
    },
  });
}

export function useSaveEmailTemplate() {
  const { emailTemplates } = useServices();
  return useTemplateMutation(
    ({ key, input }: { key: EmailTemplateKey; input: EmailTemplateWrite }) =>
      emailTemplates.save(key, input),
  );
}

/** The "Keep a copy" switch (Matt, 16 Nov). */
export function useSetEmailKeepCopy() {
  const { emailTemplates } = useServices();
  return useTemplateMutation(({ key, keepCopy }: { key: EmailTemplateKey; keepCopy: boolean }) =>
    emailTemplates.setKeepCopy(key, keepCopy),
  );
}

/** The On/Off switch (Matt, 16 Nov). */
export function useSetEmailEnabled() {
  const { emailTemplates } = useServices();
  return useTemplateMutation(({ key, enabled }: { key: EmailTemplateKey; enabled: boolean }) =>
    emailTemplates.setEnabled(key, enabled),
  );
}

export function useResetEmailTemplate() {
  const { emailTemplates } = useServices();
  return useTemplateMutation((key: EmailTemplateKey) => emailTemplates.reset(key));
}

/** The unsaved edit, rendered by the server — the same code that sends it. */
export function usePreviewEmailTemplate() {
  const { emailTemplates } = useServices();
  return useMutation({
    mutationFn: ({ key, input }: { key: EmailTemplateKey; input: EmailTemplateWrite }) =>
      emailTemplates.preview(key, input),
  });
}

export function useSendTestEmail() {
  const { emailTemplates } = useServices();
  return useMutation({
    mutationFn: ({ key, input }: { key: EmailTemplateKey; input: EmailTemplateWrite }) =>
      emailTemplates.sendTest(key, input),
  });
}
