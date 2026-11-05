import { zodResolver } from '@hookform/resolvers/zod';
import {
  AuthIdentifierSchema,
  PasswordSignInSchema,
  ROLE_LABELS,
  channelForIdentifier,
  type PasswordSignIn,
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
  Spinner,
  useToast,
} from '@plastago/ui';
import { ArrowRightIcon, EyeIcon, EyeOffIcon, MailIcon, SmartphoneIcon } from 'lucide-react';
import { useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { Link, useLocation, useNavigate } from 'react-router';
import * as z from 'zod';
import { CURRENT_SURFACE, leaveForSurface } from '@/config/surfaces';
import { useAuth } from '@/features/auth/auth-context';
import { describeAuthError } from '@/features/auth/auth-messages';
import { signInTarget } from '@/features/auth/route-access';

/**
 * Step 1 — who are you (§9 A1/A2), and, for office staff, your password.
 *
 * ── Two ways in (Matt, 2 Nov) ──────────────────────────────────────────────
 * Office staff sign in to the console with their email and a PASSWORD, then a
 * code we email them (*"username and password with an email code 2FA"*).
 * Customers and drivers keep the code alone. So the console opens on the
 * password form, with a way across for a customer who has landed there; the
 * portal and the driver app open on the code form, as they always have. The
 * development build, which serves every surface, starts on the password form.
 */
const STAFF_FIRST = CURRENT_SURFACE === 'admin' || CURRENT_SURFACE === 'all';

export function SignInPage() {
  const [withCode, setWithCode] = useState(!STAFF_FIRST);

  return withCode ? (
    <CodeSignIn
      onUsePassword={
        STAFF_FIRST
          ? () => {
              setWithCode(false);
            }
          : undefined
      }
    />
  ) : (
    <PasswordSignInForm
      onUseCode={() => {
        setWithCode(true);
      }}
    />
  );
}

/* ── Office staff: email + password, then the emailed code ──────────────── */

function PasswordSignInForm({ onUseCode }: { onUseCode: () => void }) {
  const { signInWithPassword } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const [showPassword, setShowPassword] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Carried by RequireAuth so a deep link survives the round trip through here.
  const from = (location.state as { from?: string } | null)?.from;

  const {
    register,
    handleSubmit,
    setError,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<PasswordSignIn>({
    resolver: zodResolver(PasswordSignInSchema),
    defaultValues: { email: '', password: '' },
    mode: 'onTouched',
  });

  const onSubmit = async (values: PasswordSignIn) => {
    setFormError(null);
    try {
      const session = await signInWithPassword(values.email, values.password);

      // The usual case: the code is on its way.
      if (!session) {
        await navigate('/auth/verify', { state: from ? { from } : null });
        return;
      }

      // A PC trusted in the last 7 days — straight in.
      const destination = signInTarget(session.user.role, from);
      toast.success(
        `Signed in as ${session.user.name}`,
        `${ROLE_LABELS[session.user.role]} · trusted PC, no code needed`,
      );
      if (destination.href !== null) {
        leaveForSurface(destination.href);
        return;
      }
      await navigate(destination.path, { replace: true });
    } catch (error) {
      const described = describeAuthError(error);
      // A wrong password is retyped, not edited.
      setValue('password', '');
      if (described.field === 'password') {
        setError('password', { type: 'server', message: described.message });
      } else {
        setFormError(described.message);
      }
    }
  };

  return (
    <div className="space-y-5">
      <Card className="p-1.5 shadow-[0_1px_2px_rgb(16_24_16/0.04),0_12px_32px_-8px_rgb(16_24_16/0.12)]">
        <CardHeader className="gap-1.5 p-5 pb-4">
          <CardTitle className="text-xl tracking-tight">Sign in</CardTitle>
          <CardDescription className="text-[0.9375rem]">
            Your work email and password, then a code we email you.
          </CardDescription>
        </CardHeader>

        <CardContent>
          <form
            onSubmit={(event) => void handleSubmit(onSubmit)(event)}
            className="space-y-5"
            noValidate
          >
            {formError && <Alert variant="destructive">{formError}</Alert>}

            <Field id="email" label="Email" required error={errors.email?.message}>
              {(aria) => (
                <Input
                  {...aria}
                  {...register('email')}
                  type="email"
                  autoComplete="username"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder="you@plastago.com.au"
                  className="h-11 text-[0.9375rem]"
                />
              )}
            </Field>

            <Field id="password" label="Password" required error={errors.password?.message}>
              {(aria) => (
                <div className="relative">
                  <Input
                    {...aria}
                    {...register('password')}
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    enterKeyHint="go"
                    className="h-11 pr-11 text-[0.9375rem]"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setShowPassword((shown) => !shown);
                    }}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    aria-pressed={showPassword}
                    className="focus-ring absolute top-1/2 right-1.5 flex size-8 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                  >
                    {showPassword ? (
                      <EyeOffIcon className="size-4" aria-hidden />
                    ) : (
                      <EyeIcon className="size-4" aria-hidden />
                    )}
                  </button>
                </div>
              )}
            </Field>

            <Button type="submit" size="lg" className="w-full" disabled={isSubmitting}>
              {isSubmitting ? (
                <>
                  <Spinner className="text-current" label="Checking your password" />
                  Checking…
                </>
              ) : (
                <>
                  Continue
                  <ArrowRightIcon aria-hidden />
                </>
              )}
            </Button>

            <div className="flex flex-col items-start gap-0.5 border-t border-border pt-3 text-sm">
              <Link
                to="/auth/forgot-password"
                className="focus-ring min-h-11 content-center rounded font-medium text-primary underline-offset-4 hover:underline"
              >
                Forgot password, or new here?
              </Link>
              <button
                type="button"
                onClick={onUseCode}
                className="focus-ring min-h-11 rounded text-left text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
              >
                Customer or driver? Use a code
              </button>
            </div>
          </form>
        </CardContent>
      </Card>

      <TroubleSigningIn />
    </div>
  );
}

/* ── Customers and drivers: one field, then the code ────────────────────── */

/**
 * ── Why one field for both email and mobile ────────────────────────────────
 * The screen cannot know the user's role yet, and the role is what decides the
 * channel (email for customer admins, SMS for site supervisors and drivers).
 * Two tabs would make the user classify themselves before they have been
 * identified — and a supervisor who picks wrong gets a dead end. One field
 * that accepts either, with the channel echoed back live as they type, removes
 * the question entirely.
 *
 * No toast on success: the next screen opens saying "we've texted a code to
 * •••• ••• 678". A toast would repeat, on top of, information already on screen.
 */
const CodeFormSchema = z.object({ identifier: AuthIdentifierSchema });
type CodeFormValues = z.infer<typeof CodeFormSchema>;

function CodeSignIn({ onUsePassword }: { onUsePassword: (() => void) | undefined }) {
  const { requestCode } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  // Carried by RequireAuth so a deep link survives the round trip through here.
  const from = (location.state as { from?: string } | null)?.from;

  const {
    register,
    handleSubmit,
    control,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<CodeFormValues>({
    resolver: zodResolver(CodeFormSchema),
    defaultValues: { identifier: '' },
    // Validate when the field is left, then live once it has been touched:
    // errors while someone is still typing their email are just noise.
    mode: 'onTouched',
  });

  // `useWatch` rather than `watch()`: the latter returns a fresh function each
  // render, which the React Compiler cannot memoise — so it bails out of
  // optimising the whole component. This subscribes to one field and returns a
  // value.
  const identifier = useWatch({ control, name: 'identifier' });
  const channel = identifier.trim() ? channelForIdentifier(identifier) : null;
  /*
   * ⚠️ The number pad only once what is typed is digits. Keying the keyboard
   * off `channel` meant "p" — no "@" yet, so "sms" — swapped an office user
   * onto the phone pad after one letter of their email address.
   */
  const typingNumber = /^[\d\s()+-]+$/.test(identifier.trim());

  const onSubmit = async (values: CodeFormValues) => {
    try {
      await requestCode(values.identifier);
      await navigate('/auth/verify', { state: from ? { from } : null });
    } catch (error) {
      // Every failure at this step belongs to the one field on this screen — a
      // code-related message cannot arise before a code has been issued. The
      // verify screen handles those.
      setError('identifier', { type: 'server', message: describeAuthError(error).message });
    }
  };

  return (
    <div className="space-y-5">
      {/*
        This card is the only object on its half of the screen, so it carries a
        deeper shadow than the app default — a dashboard tiles eight cards and
        needs restraint, a sign-in panel is meant to float.
      */}
      <Card className="p-1.5 shadow-[0_1px_2px_rgb(16_24_16/0.04),0_12px_32px_-8px_rgb(16_24_16/0.12)]">
        <CardHeader className="gap-1.5 p-5 pb-4">
          <CardTitle className="text-xl tracking-tight">Sign in</CardTitle>
          <CardDescription className="text-[0.9375rem]">
            We’ll send you a one-time code. No password to remember.
          </CardDescription>
        </CardHeader>

        <CardContent>
          <form
            onSubmit={(event) => void handleSubmit(onSubmit)(event)}
            className="space-y-5"
            noValidate
          >
            <Field
              id="identifier"
              label="Email or mobile number"
              required
              error={errors.identifier?.message}
              hint={
                channel === 'sms'
                  ? 'We’ll text your code.'
                  : channel === 'email'
                    ? 'We’ll email your code.'
                    : 'Use your email, or your mobile if you work on site.'
              }
            >
              {/* Named `aria` to avoid shadowing `control` from useForm above. */}
              {(aria) => (
                <div className="relative">
                  <Input
                    {...aria}
                    {...register('identifier')}
                    type="text"
                    // `username` rather than `email`: the field takes both, and
                    // telling the password manager it is an email makes it offer
                    // the wrong autofill to a supervisor entering a mobile.
                    autoComplete="username"
                    inputMode={typingNumber ? 'tel' : 'email'}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    enterKeyHint="send"
                    // Short enough not to be cut off at iPhone width.
                    placeholder="Email or 0412 345 678"
                    // Taller than the app's 36px default. This is the single
                    // field on the screen and the first thing anyone touches on
                    // a phone, where 36px is below the comfortable tap target.
                    className="h-11 pr-10 text-[0.9375rem]"
                  />
                  {channel && (
                    <span
                      aria-hidden
                      className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-muted-foreground"
                    >
                      {channel === 'sms' ? (
                        <SmartphoneIcon className="size-4" />
                      ) : (
                        <MailIcon className="size-4" />
                      )}
                    </span>
                  )}
                </div>
              )}
            </Field>

            <Button type="submit" size="lg" className="w-full" disabled={isSubmitting}>
              {isSubmitting ? (
                <>
                  <Spinner className="text-current" label="Sending your code" />
                  Sending code…
                </>
              ) : (
                <>
                  Send code
                  <ArrowRightIcon aria-hidden />
                </>
              )}
            </Button>

            {onUsePassword && (
              <div className="border-t border-border pt-3 text-sm">
                <button
                  type="button"
                  onClick={onUsePassword}
                  className="focus-ring min-h-11 rounded text-left text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                >
                  Office staff? Sign in with your password
                </button>
              </div>
            )}
          </form>
        </CardContent>
      </Card>

      <TroubleSigningIn />
    </div>
  );
}

function TroubleSigningIn() {
  return (
    <p className="text-center text-xs text-muted-foreground">
      Trouble signing in? Call the office on{' '}
      <a href="tel:1300395438" className="font-medium text-foreground underline underline-offset-4">
        1300 395 438
      </a>
    </p>
  );
}
