import {
  SMS_TEMPLATE_GROUPS,
  SMS_TEMPLATE_GROUP_LABELS,
  type SmsPreview,
  type SmsTemplate,
  type SmsTemplateKey,
  type SmsTemplateWrite,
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
  usePreviewSmsTemplate,
  useResetSmsTemplate,
  useSaveSmsTemplate,
  useSendTestSms,
  useSetSmsEnabled,
  useSmsTemplates,
} from '../queries';

/**
 * Settings → SMS templates (Matt, 5 Nov: "edit/customize outgoing SMS
 * Templates too").
 *
 * The text-message twin of Email templates: every text the platform sends,
 * grouped by who receives it. The preview is drawn by the server — the same
 * code that sends the text — and says how many SMS it comes to, because each
 * one is billed.
 */
export function SmsTemplatesSection() {
  const { data, isPending, isError, error, refetch } = useSmsTemplates();
  const [selected, setSelected] = useState<SmsTemplateKey>('job-booked');
  const [dirty, setDirty] = useState(false);
  const [switchTo, setSwitchTo] = useState<SmsTemplateKey | null>(null);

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

  const choose = (key: SmsTemplateKey) => {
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
          <nav aria-label="Text messages">
            {SMS_TEMPLATE_GROUPS.map((group) => {
              const inGroup = data.filter((candidate) => candidate.group === group);
              if (inGroup.length === 0) return null;
              return (
                <div key={group} className="py-1">
                  <p className="px-3 pt-2 pb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                    {SMS_TEMPLATE_GROUP_LABELS[group]}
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
        // Re-seeded when another text is chosen, and after a save or reset.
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

function TemplateEditor({
  template,
  onDirtyChange,
}: {
  template: SmsTemplate;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const toast = useToast();
  const save = useSaveSmsTemplate();
  const reset = useResetSmsTemplate();
  const preview = usePreviewSmsTemplate();
  const sendTest = useSendTestSms();

  const [body, setBody] = useState(template.current);
  const [error, setError] = useState<string | undefined>(undefined);
  const [shown, setShown] = useState<SmsPreview | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  const input: SmsTemplateWrite = { body };
  const dirty = body !== template.current;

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
        { key, input: { body } },
        {
          onSuccess: (rendered) => {
            if (latest.current !== ticket) return;
            setShown(rendered);
            setError(undefined);
          },
          onError: (caught) => {
            if (latest.current !== ticket) return;
            setError(bodyErrorOf(caught));
          },
        },
      );
    }, 400);
    return () => {
      window.clearTimeout(timer);
    };
  }, [key, body, previewMutate]);

  /** Drops `{{tag}}` where the cursor is. */
  const insertTag = (name: string) => {
    const tag = `{{${name}}}`;
    const element = bodyRef.current;
    const start = element?.selectionStart ?? body.length;
    const end = element?.selectionEnd ?? start;
    setBody(body.slice(0, start) + tag + body.slice(end));
    window.requestAnimationFrame(() => {
      element?.focus();
      element?.setSelectionRange(start + tag.length, start + tag.length);
    });
  };

  const submit = async () => {
    try {
      await save.mutateAsync({ key: template.key, input });
      toast.success(`${template.label} saved`, 'Every text of this kind uses it from now on.');
    } catch (caught) {
      const message = bodyErrorOf(caught);
      setError(message);
      if (message === undefined) {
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
      toast.success('Test text sent', `Sent to ${sentTo}, with sample details.`);
    } catch (caught) {
      setError(bodyErrorOf(caught));
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const required = template.required.map((name) => `{{${name}}}`).join(', ');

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
        <SmsSendSwitch template={template} />
      </CardHeader>

      <CardContent className="grid gap-6 xl:grid-cols-2">
        <div className="space-y-4">
          <Field
            id="st-body"
            label="Text message"
            required
            error={error}
            hint="Lines are joined with a space. A line whose detail is empty is left out. A blank line starts a new line in the text."
          >
            {(aria) => (
              <Textarea
                {...aria}
                ref={bodyRef}
                rows={6}
                value={body}
                className="font-mono text-sm"
                onChange={(event) => {
                  setBody(event.target.value);
                }}
              />
            )}
          </Field>

          <div className="space-y-2">
            <p className="text-sm font-medium">Details you can drop in</p>
            <div className="flex flex-wrap gap-1.5">
              {template.tags.map((tag) => (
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
              {template.tags.map((tag) => (
                <li key={tag.name}>
                  <span className="font-mono">{`{{${tag.name}}}`}</span> — {tag.label}
                  {tag.optional ? ' (sometimes empty — its line is then left out)' : ''}
                </li>
              ))}
            </ul>
            {required !== '' && (
              <p className="text-xs text-muted-foreground">
                This text must keep {required} — without it, it cannot do its job.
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
              Send a test to my phone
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
          {error !== undefined && (
            <p role="status" className="text-xs text-destructive">
              Fix the text marked in red to update the preview.
            </p>
          )}
          <div className="rounded-xl border border-border bg-muted/30 p-4">
            <p
              data-testid="sms-preview-body"
              // A link has no spaces to break at — `anywhere` stops it running out of the bubble.
              className="max-w-sm rounded-2xl rounded-bl-sm bg-card px-4 py-3 text-sm whitespace-pre-wrap shadow-sm [overflow-wrap:anywhere]"
            >
              {shown?.body ?? '…'}
            </p>
          </div>
          {shown && <SegmentCount preview={shown} />}
          {/*
            The built-in wording of most texts drops the site name when the
            details would make it two SMS. An edit is sent exactly as written,
            so the note changes the moment there is one.
          */}
          {!template.edited && !dirty && template.autoShortens ? (
            <p className="text-xs text-muted-foreground">
              As shipped, this text shortens itself to fit one SMS when the details are long. Once
              you edit it, it is sent exactly as written.
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              An edited text is sent exactly as written. A long site name can make a real text
              longer than this sample.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Curly quotes, dashes and ² are sent as plain ones, so one character never cuts a text
            to 70 characters.
          </p>
        </div>
      </CardContent>

      <ConfirmDialog
        open={confirmReset}
        onCancel={() => {
          setConfirmReset(false);
        }}
        onConfirm={() => void restore()}
        title={`Reset “${template.label}” to its built-in wording?`}
        description="Your edit is removed, and every text of this kind goes back to the wording it shipped with."
        confirmLabel="Reset to default"
        tone="destructive"
        pending={reset.isPending}
      />
    </Card>
  );
}

/** "142 characters · 1 SMS" — and a plain warning when it is more than one. */
/** "Send this text" (Matt, 16 Nov: "turn notifications on and off using a toggle switch"). */
function SmsSendSwitch({ template }: { template: SmsTemplate }) {
  const toast = useToast();
  const setEnabled = useSetSmsEnabled();

  const flip = async (enabled: boolean) => {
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

  return (
    <SettingSwitch
      id={`st-enabled-${template.key}`}
      label="Send this text"
      checked={template.enabled}
      disabled={template.enabledLocked || setEnabled.isPending}
      hint={
        template.enabledLocked
          ? 'Always sent — people need it to sign in.'
          : template.enabled
            ? 'On. Switch off to stop sending it to everyone.'
            : 'Off — nothing is sent. Each one is logged as skipped.'
      }
      onCheckedChange={(next) => void flip(next)}
    />
  );
}

function SegmentCount({ preview }: { preview: SmsPreview }) {
  const many = preview.segments > 1;
  return (
    <p
      data-testid="sms-preview-count"
      className={cn('text-xs', many ? 'font-medium text-warning' : 'text-muted-foreground')}
    >
      {preview.characters} characters · {preview.segments} SMS
      {many ? ' — over 160 characters, so each text is billed as more than one SMS.' : ''}
    </p>
  );
}

function bodyErrorOf(caught: unknown): string | undefined {
  if (!isServiceError(caught)) return undefined;
  return caught.fieldErrors.body;
}
