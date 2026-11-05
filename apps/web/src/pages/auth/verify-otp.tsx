import { OTP_CODE_LENGTH, ROLE_LABELS } from '@plastago/shared';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  PinInput,
  Spinner,
  useToast,
} from '@plastago/ui';
import { ArrowLeftIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router';
import { formatCountdown, useCountdown } from '@/lib/use-countdown';
import { FullPageLoader } from '@/components/full-page-loader';
import { leaveForSurface } from '@/config/surfaces';
import { useAuth } from '@/features/auth/auth-context';
import { codeSentHint, codeSentMessage, describeAuthError } from '@/features/auth/auth-messages';
import { signInTarget } from '@/features/auth/route-access';

/**
 * Step 2 of 2 — enter the code.
 *
 * The behaviours here are the ones that decide whether OTP feels slick or
 * tedious, and none of them are visible in a screenshot:
 *
 *  • **Auto-submit on the sixth digit.** Nobody wants to type a code and then
 *    hunt for a button.
 *  • **A visible expiry countdown.** A code that dies silently reads as "I typed
 *    it wrong" and sends the user round the loop again.
 *  • **Resend disabled with the wait shown**, not disabled mysteriously.
 *  • **The code is cleared and refocused after a wrong attempt**, so the next
 *    try starts from an empty field rather than needing six backspaces.
 *  • **"Use a different email or mobile"** — a typo one screen back must not
 *    require a browser Back press.
 *
 * Reloading this page has no challenge to verify against, so it redirects to the
 * start rather than rendering a form that cannot work.
 */
export function VerifyOtpPage() {
  const { challenge, identifier, status, user, verifyCode, resendCode, abandonChallenge } =
    useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();

  const [code, setCode] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [resending, setResending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mustRestart, setMustRestart] = useState(false);
  /** "Trust this PC for 7 days" (Matt, 2 Nov) — offered only after a staff password. */
  const [trustDevice, setTrustDevice] = useState(false);

  const expiresIn = useCountdown(challenge?.expiresAt);
  const resendIn = useCountdown(challenge?.resendAvailableAt);

  const from = (location.state as { from?: string } | null)?.from;

  /*
   * Where this session belongs, once there is one — path and, when that is on
   * another origin, the URL to leave for. Computed unconditionally because it
   * feeds the effect below, and a hook cannot sit behind the early returns.
   */
  const settled = status === 'authenticated' && user ? signInTarget(user.role, from) : null;
  const leaveFor = settled?.href ?? null;

  useEffect(() => {
    if (leaveFor !== null) leaveForSurface(leaveFor);
  }, [leaveFor]);

  /*
   * ── Why this guard checks the SESSION before the challenge ───────────────
   * A successful verification clears the in-flight challenge — it has been
   * spent. So "no challenge" is true in two completely different situations,
   * and they need opposite outcomes:
   *
   *   • never had one (direct visit, or a reload)  → back to sign-in
   *   • just succeeded                             → on to the landing page
   *
   * An earlier version only tested the challenge, so a successful sign-in
   * redirected straight back to the sign-in screen. The user *was* authenticated
   * — they were just looking at the login form, which reads as "the OTP did
   * nothing". Checking `status` first is what separates the two cases.
   */
  if (settled) {
    // A different origin owns this session's landing page — the effect above is
    // already taking the browser there, so hold the loader rather than flashing
    // a route this surface should not render.
    if (settled.href !== null) return <FullPageLoader />;
    return <Navigate to={settled.path} replace />;
  }

  if (!challenge) return <Navigate to="/auth/sign-in" replace />;

  const expired = expiresIn <= 0;
  const afterPassword = challenge.purpose === 'second-factor';

  const submit = async (value: string) => {
    if (value.length !== OTP_CODE_LENGTH || verifying) return;

    setVerifying(true);
    setError(null);

    try {
      const session = await verifyCode(value, { trustDevice: afterPassword && trustDevice });
      const destination = signInTarget(session.user.role, from);

      toast.success(
        `Signed in as ${session.user.name}`,
        `${ROLE_LABELS[session.user.role]} · all times Australia/Sydney`,
      );

      /*
       * The role signed in with belongs on another surface — a driver who used
       * the console's address. A page load, so the toast above will not survive
       * it; that is the right trade. Being on the correct origin matters more
       * than a confirmation they are about to see the run sheet for anyway.
       */
      if (destination.href !== null) {
        leaveForSurface(destination.href);
        return;
      }

      await navigate(destination.path, { replace: true });
    } catch (caught) {
      const described = describeAuthError(caught);
      setError(described.message);
      setMustRestart(described.restart ?? false);
      // Clear so the next attempt starts clean, not six backspaces from here.
      setCode('');
    } finally {
      setVerifying(false);
    }
  };

  const resend = async () => {
    setResending(true);
    setError(null);

    try {
      const reissued = await resendCode();
      setCode('');
      // A toast here IS warranted: the new code arrives out of band, and nothing
      // else on screen changes to confirm the button did anything.
      toast.success('New code sent', codeSentMessage(reissued.channel, reissued.sentTo));
    } catch (caught) {
      const described = describeAuthError(caught);
      setError(described.message);
      setMustRestart(described.restart ?? false);
    } finally {
      setResending(false);
    }
  };

  const startOver = () => {
    abandonChallenge();
    void navigate('/auth/sign-in', { replace: true, state: from ? { from } : null });
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Enter your code</CardTitle>
          <CardDescription>
            {codeSentMessage(challenge.channel, challenge.sentTo)}.{' '}
            {codeSentHint(challenge.channel)}
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-5">
          {/*
            ABOVE the code, not below it: the code submits itself on the sixth
            digit, so a box ticked after typing would be ticked too late.
          */}
          {afterPassword && (
            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3 text-sm">
              <Checkbox
                checked={trustDevice}
                onChange={(event) => {
                  setTrustDevice(event.target.checked);
                }}
                disabled={verifying}
                className="mt-0.5"
              />
              <span>
                <span className="font-medium">Trust this PC for 7 days</span>
                <span className="block text-xs text-muted-foreground">
                  No code here until then — just your password. Don’t tick it on a shared computer.
                </span>
              </span>
            </label>
          )}

          <div className="space-y-2">
            <PinInput
              label={`${String(OTP_CODE_LENGTH)}-digit code`}
              value={code}
              onChange={setCode}
              onComplete={(value) => {
                void submit(value);
              }}
              disabled={verifying || expired || mustRestart}
              invalid={Boolean(error)}
              autoFocus
              describedBy={error ? 'otp-error' : 'otp-expiry'}
            />

            {error ? (
              <p id="otp-error" role="alert" className="text-xs font-medium text-destructive">
                {error}
              </p>
            ) : (
              <p id="otp-expiry" className="text-xs text-muted-foreground" aria-live="polite">
                {expired ? (
                  <span className="font-medium text-warning">
                    This code has expired — send a new one.
                  </span>
                ) : (
                  <>
                    Expires in{' '}
                    <span className="font-medium tabular-nums text-foreground">
                      {formatCountdown(expiresIn)}
                    </span>
                  </>
                )}
              </p>
            )}
          </div>

          {mustRestart ? (
            <Button type="button" size="lg" className="w-full" onClick={startOver}>
              Start again
            </Button>
          ) : (
            <Button
              type="button"
              size="lg"
              className="w-full"
              disabled={code.length !== OTP_CODE_LENGTH || verifying || expired}
              onClick={() => {
                void submit(code);
              }}
            >
              {verifying ? (
                <>
                  <Spinner className="text-current" label="Verifying your code" />
                  Verifying…
                </>
              ) : (
                'Verify and sign in'
              )}
            </Button>
          )}

          <div className="flex flex-col gap-1 border-t border-border pt-2 text-sm sm:flex-row sm:items-center sm:justify-between">
            <button
              type="button"
              onClick={() => void resend()}
              disabled={resending || resendIn > 0}
              className="focus-ring min-h-11 rounded text-left font-medium text-primary underline-offset-4 hover:underline disabled:cursor-not-allowed disabled:text-muted-foreground disabled:no-underline"
            >
              {resending
                ? 'Sending…'
                : resendIn > 0
                  ? `Resend code in ${String(resendIn)}s`
                  : 'Resend code'}
            </button>

            <button
              type="button"
              onClick={startOver}
              className="focus-ring flex min-h-11 items-center gap-1.5 rounded text-left text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              <ArrowLeftIcon aria-hidden className="size-3.5" />
              {afterPassword
                ? 'Back to sign in'
                : `Use a different ${challenge.channel === 'sms' ? 'number' : 'email'}`}
            </button>
          </div>

          {identifier && (
            <p className="text-xs text-muted-foreground">
              Signing in as <span className="font-medium text-foreground">{identifier}</span>
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
