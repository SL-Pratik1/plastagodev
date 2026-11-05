import { zodResolver } from '@hookform/resolvers/zod';
import { ForgotPasswordSchema, type ForgotPassword } from '@plastago/shared';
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
  Spinner,
} from '@plastago/ui';
import { ArrowLeftIcon, MailCheckIcon } from 'lucide-react';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link } from 'react-router';
import { describeAuthError } from '@/features/auth/auth-messages';
import { useServices } from '@/services/services-context';

/**
 * "Forgot password?" — and how existing office staff set their FIRST one
 * (Matt, 2 Nov; staff create their own — the user's choice, 3 Nov).
 *
 * The answer is the same whatever is typed: "if that is a staff account, a
 * link is on its way". Saying "we don't know that address" would turn this
 * public form into a list of who works at PlastaGo.
 */
export function ForgotPasswordPage() {
  const { auth } = useServices();
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<ForgotPassword>({
    resolver: zodResolver(ForgotPasswordSchema),
    defaultValues: { email: '' },
    mode: 'onTouched',
  });

  const onSubmit = async (values: ForgotPassword) => {
    setFormError(null);
    try {
      await auth.forgotPassword(values);
      setSentTo(values.email);
    } catch (error) {
      setFormError(describeAuthError(error).message);
    }
  };

  if (sentTo) {
    return (
      <Card>
        <CardHeader className="items-center text-center">
          <MailCheckIcon className="size-8 text-primary" aria-hidden />
          <CardTitle className="text-lg">Check your email</CardTitle>
          <CardDescription>
            If <span className="font-medium text-foreground">{sentTo}</span> is a PlastaGo staff
            account, we’ve emailed it a link to set your password. The link works once, for 30
            minutes.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-center text-xs text-muted-foreground">
            Nothing after a few minutes? Check your junk folder, or call the office on 1300 395 438.
          </p>
          <BackToSignIn />
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-lg">Set or reset your password</CardTitle>
        <CardDescription>
          New to the console, or forgotten your password? Enter your work email and we’ll send you a
          link.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(event) => void handleSubmit(onSubmit)(event)}
          className="space-y-5"
          noValidate
        >
          {formError && <Alert variant="destructive">{formError}</Alert>}
          <Field id="forgot-email" label="Work email" required error={errors.email?.message}>
            {(aria) => (
              <Input
                {...aria}
                {...register('email')}
                type="email"
                autoComplete="username"
                autoCapitalize="off"
                spellCheck={false}
                placeholder="you@plastago.com.au"
                className="h-11"
              />
            )}
          </Field>
          <Button type="submit" size="lg" className="w-full" disabled={isSubmitting}>
            {isSubmitting && <Spinner className="text-current" />}
            Email me a link
          </Button>
          <BackToSignIn />
        </form>
      </CardContent>
    </Card>
  );
}

function BackToSignIn() {
  return (
    <Link
      to="/auth/sign-in"
      className="focus-ring flex min-h-11 items-center justify-center gap-1.5 rounded text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
    >
      <ArrowLeftIcon aria-hidden className="size-3.5" />
      Back to sign in
    </Link>
  );
}
