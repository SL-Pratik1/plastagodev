import { zodResolver } from '@hookform/resolvers/zod';
import {
  PasswordLinkTokenSchema,
  STAFF_PASSWORD_MIN_LENGTH,
  StaffPasswordSchema,
} from '@plastago/shared';
import {
  Alert,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Field,
  Input,
  Skeleton,
  Spinner,
  buttonVariants,
  cn,
} from '@plastago/ui';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2Icon, EyeIcon, EyeOffIcon, LinkIcon } from 'lucide-react';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link, useLocation } from 'react-router';
import * as z from 'zod';
import { describeAuthError } from '@/features/auth/auth-messages';
import { queryKeys } from '@/lib/query-keys';
import { isServiceError } from '@/services/service-error';
import { useServices } from '@/services/services-context';

/**
 * Choosing a password from an emailed link (Matt, 2 Nov) — a first one, from
 * an invitation or "Forgot password?", or a replacement.
 *
 * ⚠️ The secret is the URL FRAGMENT (`#…`), which a browser never sends to a
 * server: it stays out of the host's access logs and every `Referer` header.
 * Read here from `location.hash`, checked before the form is shown, so an old
 * link says so at once rather than after a password has been typed twice.
 */
const FormSchema = z
  .object({ password: StaffPasswordSchema, confirm: z.string() })
  .refine((values) => values.password === values.confirm, {
    path: ['confirm'],
    message: 'The two passwords don’t match',
  });
type FormValues = z.infer<typeof FormSchema>;

export function SetPasswordPage() {
  const { auth } = useServices();
  const { hash } = useLocation();
  const token = hash.replace(/^#/, '');
  const wellFormed = PasswordLinkTokenSchema.safeParse(token).success;

  const status = useQuery({
    queryKey: queryKeys.passwordLink(token),
    queryFn: () => auth.passwordLinkStatus(token),
    enabled: wellFormed,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });

  const [done, setDone] = useState(false);

  if (!wellFormed || (status.error && isServiceError(status.error))) {
    const invalid =
      !wellFormed ||
      (isServiceError(status.error) &&
        (status.error.code === 'PASSWORD_LINK_INVALID' || status.error.code === 'NOT_FOUND'));
    return invalid ? <LinkNoLongerWorks /> : <TryAgainLater error={status.error} />;
  }

  if (done) {
    return (
      <Card>
        <CardHeader className="items-center text-center">
          <CheckCircle2Icon className="size-8 text-success" aria-hidden />
          <CardTitle className="text-lg">Password saved</CardTitle>
          <CardDescription>
            Sign in with your email and new password — we’ll email you a code to finish. Any other
            devices you were signed in on have been signed out.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Link to="/auth/sign-in" replace className={cn(buttonVariants({ size: 'lg' }), 'w-full')}>
            Go to sign in
          </Link>
        </CardContent>
      </Card>
    );
  }

  if (!status.data) {
    return (
      <Card className="p-6">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="mt-3 h-4 w-72" />
        <Skeleton className="mt-6 h-11 w-full" />
        <Skeleton className="mt-4 h-11 w-full" />
      </Card>
    );
  }

  return (
    <PasswordForm
      name={status.data.name}
      purpose={status.data.purpose}
      onSave={async (password) => {
        await auth.setPassword({ token, password });
        setDone(true);
      }}
    />
  );
}

function PasswordForm({
  name,
  purpose,
  onSave,
}: {
  name: string;
  purpose: 'set' | 'reset';
  onSave: (password: string) => Promise<void>;
}) {
  const [shown, setShown] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [linkSpent, setLinkSpent] = useState(false);

  const {
    register,
    handleSubmit,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<FormValues>({
    resolver: zodResolver(FormSchema),
    defaultValues: { password: '', confirm: '' },
    mode: 'onTouched',
  });

  const onSubmit = async (values: FormValues) => {
    setFormError(null);
    try {
      await onSave(values.password);
    } catch (error) {
      // The server's own rule — not their email — comes back against the field.
      if (isServiceError(error) && error.fieldErrors.password) {
        setError('password', { type: 'server', message: error.fieldErrors.password });
        return;
      }
      const described = describeAuthError(error);
      if (described.restart) setLinkSpent(true);
      setFormError(described.message);
    }
  };

  if (linkSpent) return <LinkNoLongerWorks />;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-lg">
          {purpose === 'set' ? 'Set your password' : 'Choose a new password'}
        </CardTitle>
        <CardDescription>
          Hello {name}. You’ll use it with your work email to sign in to the console.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(event) => void handleSubmit(onSubmit)(event)}
          className="space-y-5"
          noValidate
        >
          {formError && <Alert variant="destructive">{formError}</Alert>}

          <Field
            id="new-password"
            label="New password"
            required
            error={errors.password?.message}
            hint={`At least ${String(STAFF_PASSWORD_MIN_LENGTH)} characters. A short phrase is easy to remember and hard to guess — e.g. three unrelated words.`}
          >
            {(aria) => (
              <div className="relative">
                <Input
                  {...aria}
                  {...register('password')}
                  type={shown ? 'text' : 'password'}
                  autoComplete="new-password"
                  className="h-11 pr-11"
                />
                <button
                  type="button"
                  onClick={() => {
                    setShown((value) => !value);
                  }}
                  aria-label={shown ? 'Hide passwords' : 'Show passwords'}
                  aria-pressed={shown}
                  className="focus-ring absolute top-1/2 right-1.5 flex size-8 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                >
                  {shown ? (
                    <EyeOffIcon className="size-4" aria-hidden />
                  ) : (
                    <EyeIcon className="size-4" aria-hidden />
                  )}
                </button>
              </div>
            )}
          </Field>

          <Field
            id="confirm-password"
            label="Type it again"
            required
            error={errors.confirm?.message}
          >
            {(aria) => (
              <Input
                {...aria}
                {...register('confirm')}
                type={shown ? 'text' : 'password'}
                autoComplete="new-password"
                className="h-11"
              />
            )}
          </Field>

          <Button type="submit" size="lg" className="w-full" disabled={isSubmitting}>
            {isSubmitting && <Spinner className="text-current" />}
            Save password
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

function LinkNoLongerWorks() {
  return (
    <Card>
      <CardHeader className="items-center text-center">
        <LinkIcon className="size-8 text-muted-foreground" aria-hidden />
        <CardTitle className="text-lg">This link no longer works</CardTitle>
        <CardDescription>
          It has expired, has already been used, or a newer link was sent. Ask for a new one — it
          only takes a minute.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        <Link
          to="/auth/forgot-password"
          replace
          className={cn(buttonVariants({ size: 'lg' }), 'w-full')}
        >
          Email me a new link
        </Link>
        <Link
          to="/auth/sign-in"
          replace
          className={cn(buttonVariants({ variant: 'ghost' }), 'w-full')}
        >
          Back to sign in
        </Link>
      </CardContent>
    </Card>
  );
}

function TryAgainLater({ error }: { error: unknown }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-lg">We couldn’t check this link</CardTitle>
        <CardDescription>{describeAuthError(error).message}</CardDescription>
      </CardHeader>
    </Card>
  );
}
