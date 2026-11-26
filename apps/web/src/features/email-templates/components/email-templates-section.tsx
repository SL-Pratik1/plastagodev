import {
  EMAIL_TEMPLATE_GROUPS,
  EMAIL_TEMPLATE_GROUP_LABELS,
  type EmailPreview,
  type EmailTemplate,
  type EmailTemplateKey,
  type EmailTemplateWrite,
} from '@plastago/shared';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ConfirmDialog,
  ErrorState,
  Field,
  Input,
  Skeleton,
  Spinner,
  Textarea,
  cn,
  useToast,
} from '@plastago/ui';
import { RotateCcwIcon, SaveIcon, SendIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { SettingSwitch } from '@/components/setting-switch';
import { describeError } from '@/lib/error-message';
import { formatDateTime } from '@/lib/format';
import { useUnsavedChanges } from '@/lib/use-unsaved-changes';
import { isServiceError } from '@/services/service-error';
import {
  useEmailTemplates,
  usePreviewEmailTemplate,
  useResetEmailTemplate,
  useSaveEmailTemplate,
  useSendTestEmail,
  useSetEmailEnabled,
  useSetEmailKeepCopy,
} from '../queries';

/**
 * Settings → Email templates (Matt, 2 Nov: "Ability to edit all outgoing
 * email templates").
 *
 * Every email the platform sends, grouped by who receives it, each with its
 * subject, its words and its button. The preview is drawn by the server — the
 * same code that sends the email — so what is seen is what goes out.
 */
export function EmailTemplatesSection() {
  const { data, isPending, isError, error, refetch } = useEmailTemplates();
  const [selected, setSelected] = useState<EmailTemplateKey>('job-booked');
  const [dirty, setDirty] = useState(false);
  const [switchTo, setSwitchTo] = useState<EmailTemplateKey | null>(null);

  if (isPending) return <Skeleton className="h-96 w-full" />;
  if (isError) {
    const described = describeError(error);
    return (
      <ErrorState
        title={described.title}
        description={described.detail}
        onRetry={() => void refetch()}
      />
    );
  }

  const template = data.find((candidate) => candidate.key === selected) ?? data[0];
  if (!template) return null;

  const choose = (key: EmailTemplateKey) => {
    if (key === selected) return;
    if (dirty) {
      setSwitchTo(key);
      return;
    }
    setSelected(key);
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[17rem_minmax(0,1fr)]">
      <Card className="h-fit">
        <CardContent className="p-2">
          <nav aria-label="Emails">
            {EMAIL_TEMPLATE_GROUPS.map((group) => {
              const inGroup = data.filter((candidate) => candidate.group === group);
              if (inGroup.length === 0) return null;
              return (
                <div key={group} className="py-1">
                  <p className="px-3 pt-2 pb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                    {EMAIL_TEMPLATE_GROUP_LABELS[group]}
                  </p>
                  <ul>
                    {inGroup.map((candidate) => (
                      <li key={candidate.key}>
                        <button
                          type="button"
                          aria-current={candidate.key === template.key ? 'true' : undefined}
                          onClick={() => {
                            choose(candidate.key);
                          }}
                          className={cn(
                            'focus-ring flex w-full items-center justify-between gap-2 rounded-md px-3 py-1.5 text-left text-sm',
                            candidate.key === template.key
                              ? 'bg-accent font-medium text-accent-foreground'
                              : 'hover:bg-muted',
                          )}
                        >
                          <span className="min-w-0 truncate">{candidate.label}</span>
                          <span className="flex shrink-0 gap-1">
                            {!candidate.enabled && <Badge variant="outline">Off</Badge>}
                            {candidate.edited && <Badge variant="secondary">Edited</Badge>}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </nav>
        </CardContent>
      </Card>

      <TemplateEditor
        // Re-seeded when another email is chosen, and after a save or reset.
        key={`${template.key}:${template.updatedAt ?? 'default'}`}
        template={template}
        onDirtyChange={setDirty}
      />

      <ConfirmDialog
        open={switchTo !== null}
        onCancel={() => {
          setSwitchTo(null);
        }}
        onConfirm={() => {
          if (switchTo) setSelected(switchTo);
          setSwitchTo(null);
          setDirty(false);
        }}
        title="Leave without saving?"
        description={`Your changes to “${template.label}” have not been saved.`}
        confirmLabel="Discard changes"
        tone="destructive"
      />
    </div>
  );
}

type FieldName = 'subject' | 'body' | 'buttonLabel';

function TemplateEditor({
  template,
  onDirtyChange,
}: {
  template: EmailTemplate;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const toast = useToast();
  const save = useSaveEmailTemplate();
  const reset = useResetEmailTemplate();
  const preview = usePreviewEmailTemplate();
  const sendTest = useSendTestEmail();

  const [subject, setSubject] = useState(template.current.subject);
  const [body, setBody] = useState(template.current.body);
  const [buttonLabel, setButtonLabel] = useState(template.current.buttonLabel ?? '');
  const [errors, setErrors] = useState<Partial<Record<FieldName, string>>>({});
  const [shown, setShown] = useState<EmailPreview | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const subjectRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const buttonRef = useRef<HTMLInputElement>(null);
  const lastField = useRef<FieldName>('body');

  const input: EmailTemplateWrite = {
    subject: template.hasSubject ? subject : '',
    body,
    buttonLabel: template.hasButton ? buttonLabel : null,
  };
  const dirty =
    input.subject !== (template.hasSubject ? template.current.subject : '') ||
    input.body !== template.current.body ||
    (input.buttonLabel ?? '') !== (template.current.buttonLabel ?? '');

  useUnsavedChanges(dirty);
  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  /*
   * The preview follows the typing after a pause. A slow answer to an older
   * draft is ignored — only the newest request may draw.
   */
  const latest = useRef(0);
  const previewMutate = preview.mutate;
  const key = template.key;
  useEffect(() => {
    const ticket = latest.current + 1;
    latest.current = ticket;
    const timer = window.setTimeout(() => {
      previewMutate(
        {
          key,
          input: { subject: input.subject, body: input.body, buttonLabel: input.buttonLabel },
        },
        {
          onSuccess: (rendered) => {
            if (latest.current !== ticket) return;
            setShown(rendered);
            setErrors({});
          },
          onError: (caught) => {
            if (latest.current !== ticket) return;
            setErrors(fieldErrorsOf(caught));
          },
        },
      );
    }, 400);
    return () => {
      window.clearTimeout(timer);
    };
  }, [key, input.subject, input.body, input.buttonLabel, previewMutate]);

  /** Drops `{{tag}}` where the cursor was in the last box typed in. */
  const insertTag = (name: string) => {
    const tag = `{{${name}}}`;
    const field =
      lastField.current === 'subject' && template.hasSubject
        ? { ref: subjectRef, value: subject, set: setSubject }
        : lastField.current === 'buttonLabel' && template.hasButton
          ? { ref: buttonRef, value: buttonLabel, set: setButtonLabel }
          : { ref: bodyRef, value: body, set: setBody };
    const element = field.ref.current;
    const start = element?.selectionStart ?? field.value.length;
    const end = element?.selectionEnd ?? start;
    field.set(field.value.slice(0, start) + tag + field.value.slice(end));
    window.requestAnimationFrame(() => {
      element?.focus();
      element?.setSelectionRange(start + tag.length, start + tag.length);
    });
  };

  const submit = async () => {
    try {
      await save.mutateAsync({ key: template.key, input });
      toast.success(`${template.label} saved`, 'Every email of this kind uses it from now on.');
    } catch (caught) {
      const fields = fieldErrorsOf(caught);
      setErrors(fields);
      if (Object.keys(fields).length === 0) {
        const described = describeError(caught);
        toast.error(described.title, described.detail);
      }
    }
  };

  const restore = async () => {
    try {
      await reset.mutateAsync(template.key);
      setConfirmReset(false);
      toast.success(`${template.label} is back to its built-in wording`);
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const test = async () => {
    try {
      const { sentTo } = await sendTest.mutateAsync({ key: template.key, input });
      toast.success('Test email sent', `Sent to ${sentTo}, with sample details.`);
    } catch (caught) {
      const fields = fieldErrorsOf(caught);
      setErrors(fields);
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const required = template.required.map((name) => `{{${name}}}`).join(', ');
  const tagButtons = [
    ...template.tags,
    ...(template.hasButton
      ? [{ name: 'button', label: 'The button', sample: '', optional: false, inSubject: false }]
      : []),
  ];

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <CardTitle className="flex flex-wrap items-center gap-2">
            {template.label}
            {!template.enabled && <Badge variant="warning">Switched off</Badge>}
            {template.edited && <Badge variant="secondary">Edited</Badge>}
          </CardTitle>
          <CardDescription>{template.sentWhen}</CardDescription>
          {template.edited && template.updatedAt && (
            <p className="mt-1 text-xs text-muted-foreground">
              Edited by {template.updatedBy ?? 'someone'} on {formatDateTime(template.updatedAt)}
            </p>
          )}
        </div>
        {/* The footer is part of every email, not one of its own — nothing to keep. */}
        {template.hasSubject && <SendSwitches template={template} />}
      </CardHeader>

      <CardContent className="grid gap-6 xl:grid-cols-2">
        <div className="space-y-4">
          {template.hasSubject && (
            <Field id="et-subject" label="Subject" required error={errors.subject}>
              {(aria) => (
                <Input
                  {...aria}
                  ref={subjectRef}
                  value={subject}
                  onFocus={() => {
                    lastField.current = 'subject';
                  }}
                  onChange={(event) => {
                    setSubject(event.target.value);
                  }}
                />
              )}
            </Field>
          )}

          <Field
            id="et-body"
            label={template.hasSubject ? 'Email' : 'Footer line'}
            required
            error={errors.body}
            hint="A blank line starts a new paragraph. **Two stars** make bold."
          >
            {(aria) => (
              <Textarea
                {...aria}
                ref={bodyRef}
                rows={template.hasSubject ? 14 : 3}
                value={body}
                className="font-mono text-sm"
                onFocus={() => {
                  lastField.current = 'body';
                }}
                onChange={(event) => {
                  setBody(event.target.value);
                }}
              />
            )}
          </Field>

          {template.hasButton && (
            <Field
              id="et-button"
              label="Button"
              error={errors.buttonLabel}
              hint="What the button says. It sits where {{button}} is in the email."
            >
              {(aria) => (
                <Input
                  {...aria}
                  ref={buttonRef}
                  value={buttonLabel}
                  onFocus={() => {
                    lastField.current = 'buttonLabel';
                  }}
                  onChange={(event) => {
                    setButtonLabel(event.target.value);
                  }}
                />
              )}
            </Field>
          )}

          <div className="space-y-2">
            <p className="text-sm font-medium">Details you can drop in</p>
            <div className="flex flex-wrap gap-1.5">
              {tagButtons.map((tag) => (
                <button
                  key={tag.name}
                  type="button"
                  title={tag.label}
                  onClick={() => {
                    insertTag(tag.name);
                  }}
                  className="focus-ring rounded-md border border-border bg-muted/40 px-2 py-1 font-mono text-xs hover:bg-muted"
                >
                  {`{{${tag.name}}}`}
                </button>
              ))}
            </div>
            <ul className="space-y-0.5 text-xs text-muted-foreground">
              {tagButtons.map((tag) => (
                <li key={tag.name}>
                  <span className="font-mono">{`{{${tag.name}}}`}</span> — {tag.label}
                  {tag.optional ? ' (sometimes empty — its paragraph is then left out)' : ''}
                </li>
              ))}
            </ul>
            {required !== '' && (
              <p className="text-xs text-muted-foreground">
                This email must keep {required} — without it, it cannot do its job.
              </p>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void submit()} disabled={!dirty || save.isPending}>
              {save.isPending ? <Spinner label="Saving" /> : <SaveIcon aria-hidden />}
              Save changes
            </Button>
            <Button variant="outline" onClick={() => void test()} disabled={sendTest.isPending}>
              {sendTest.isPending ? <Spinner label="Sending" /> : <SendIcon aria-hidden />}
              Send a test to me
            </Button>
            {template.edited && (
              <Button
                variant="ghost"
                onClick={() => {
                  setConfirmReset(true);
                }}
              >
                <RotateCcwIcon aria-hidden />
                Reset to default
              </Button>
            )}
          </div>
        </div>

        <div className="min-w-0 space-y-2">
          <p className="text-sm font-medium">Preview, with sample details</p>
          {Object.keys(errors).length > 0 && (
            <p role="status" className="text-xs text-destructive">
              Fix the box marked in red to update the preview.
            </p>
          )}
          {template.hasSubject && (
            <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-sm">
              <span className="text-muted-foreground">Subject: </span>
              <span data-testid="email-preview-subject">{shown?.subject ?? '…'}</span>
            </p>
          )}
          {/* Sandboxed: the preview can show the email, and can run nothing. */}
          <iframe
            title="Email preview"
            sandbox=""
            srcDoc={previewDocument(shown?.html ?? '')}
            className="h-[30rem] w-full rounded-md border border-border bg-white"
          />
        </div>
      </CardContent>

      <ConfirmDialog
        open={confirmReset}
        onCancel={() => {
          setConfirmReset(false);
        }}
        onConfirm={() => void restore()}
        title={`Reset “${template.label}” to its built-in wording?`}
        description="Your edit is removed, and every email of this kind goes back to the wording it shipped with."
        confirmLabel="Reset to default"
        tone="destructive"
        pending={reset.isPending}
      />
    </Card>
  );
}

/** The fragment the server rendered, as a page the iframe can show. */
/**
 * "Keep a copy" (Matt, 16 Nov: "a toggle switch for each email notification as
 * to whether to keep a copy of the sent email").
 *
 * Saved the moment it is flipped — a switch, not part of the wording, so it
 * never waits for "Save" and "Reset to default" never undoes it. The copy is
 * Microsoft 365's own, in the Sent Items of the mailbox the email goes from.
 */
function SendSwitches({ template }: { template: EmailTemplate }) {
  const toast = useToast();
  const setEnabled = useSetEmailEnabled();
  const setKeepCopy = useSetEmailKeepCopy();

  const flipEnabled = async (enabled: boolean) => {
    try {
      await setEnabled.mutateAsync({ key: template.key, enabled });
      toast.success(
        enabled ? `"${template.label}" is switched on` : `"${template.label}" is switched off`,
        enabled
          ? 'It is sent again from now on.'
          : 'Nothing is sent while it is off. Each one is logged as skipped.',
      );
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const flipKeepCopy = async (keepCopy: boolean) => {
    try {
      await setKeepCopy.mutateAsync({ key: template.key, keepCopy });
      toast.success(
        keepCopy ? 'A copy will be kept' : 'No copy will be kept',
        keepCopy
          ? `Each "${template.label}" email is saved in the sending mailbox's Sent Items.`
          : `"${template.label}" emails are no longer saved in Sent Items.`,
      );
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <div className="flex flex-col items-end gap-3">
      {/* Matt, 16 Nov: "turn notifications on and off using a toggle switch". */}
      <SettingSwitch
        id={`et-enabled-${template.key}`}
        label="Send this email"
        checked={template.enabled}
        disabled={template.enabledLocked || setEnabled.isPending}
        hint={
          template.enabledLocked
            ? 'Always sent — people need it to sign in or keep their account safe.'
            : template.enabled
              ? 'On. Switch off to stop sending it to everyone.'
              : 'Off — nothing is sent. Each one is logged as skipped.'
        }
        onCheckedChange={(next) => void flipEnabled(next)}
      />
      {/* Matt, 16 Nov: "whether to keep a copy of the sent email". */}
      <SettingSwitch
        id={`et-keep-copy-${template.key}`}
        label="Keep a copy"
        checked={template.keepCopy}
        disabled={template.keepCopyLocked || setKeepCopy.isPending}
        hint={
          template.keepCopyLocked
            ? 'Never kept — it carries a one-time sign-in code or link.'
            : 'Saved in the Sent Items of the mailbox it is sent from.'
        }
        onCheckedChange={(next) => void flipKeepCopy(next)}
      />
    </div>
  );
}

function previewDocument(html: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:16px;background:#ffffff">${html}</body></html>`;
}

function fieldErrorsOf(caught: unknown): Partial<Record<FieldName, string>> {
  if (!isServiceError(caught)) return {};
  const fields: Partial<Record<FieldName, string>> = {};
  for (const name of ['subject', 'body', 'buttonLabel'] as const) {
    const message = caught.fieldErrors[name];
    if (message) fields[name] = message;
  }
  return fields;
}
