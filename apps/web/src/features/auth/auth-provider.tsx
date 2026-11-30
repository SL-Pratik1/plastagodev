import type { OtpChallenge, Role, Session } from '@plastago/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { CURRENT_SURFACE } from '@/config/surfaces';
import { clearDrafts } from '@/lib/use-draft';
import { clearReadSnapshots, isNoSignal, savedSession, saveSession } from '@/offline/snapshots';
import { ServiceError, serviceErrorCode } from '@/services/service-error';
import { useServices } from '@/services/services-context';
import { AuthContext, type AuthContextValue, type AuthStatus } from './auth-context';
import { can, type Capability } from './permissions';

/**
 * Only the driver app works with no signal, so only it keeps the session on
 * the device. The portal and console behave exactly as before.
 */
const KEEPS_SESSION_OFFLINE = CURRENT_SURFACE === 'driver';

/**
 * Session state for every surface in this app.
 *
 * Plain `useState` rather than TanStack Query, deliberately. The session is not
 * cached server data that a screen renders — it is the precondition for routing,
 * and route guards need to read it synchronously during render. Putting it in
 * the query cache adds an invalidation dance for no benefit, and makes
 * "am I signed in?" answerable only after a subscription resolves.
 *
 * The in-flight OTP challenge also lives here, not in the verify screen's local
 * state. Two reasons: a page reload on `/auth/verify` must not leave a dead
 * screen with no challenge to verify against, and "resend" belongs to the
 * challenge rather than to whichever component happens to be mounted.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const { auth, support } = useServices();
  const queryClient = useQueryClient();

  const [status, setStatus] = useState<AuthStatus>('loading');
  const [session, setSession] = useState<Session | null>(null);
  const [challenge, setChallenge] = useState<OtpChallenge | null>(null);
  const [identifier, setIdentifier] = useState<string | null>(null);
  const [signedOut, setSignedOut] = useState(false);

  /*
   * Session bootstrap.
   *
   * The `cancelled` flag is the whole guard, and it has to be the whole guard.
   * An earlier version also held a `bootstrapped` ref to avoid probing twice
   * under StrictMode — which deadlocked the app in development: StrictMode
   * unmounts and remounts, so the cleanup cancelled the first probe while the
   * ref made the second one bail out, and `status` stayed `loading` forever.
   * Every guarded route sat on its spinner.
   *
   * Two probes in development is the correct trade. A duplicated read is
   * harmless; a session that never resolves is not.
   */
  useEffect(() => {
    let cancelled = false;

    void auth
      .getSession()
      .then((result) => {
        if (cancelled) return;
        if (KEEPS_SESSION_OFFLINE) void saveSession(result);
        setSession(result);
        setStatus(result ? 'authenticated' : 'anonymous');
      })
      .catch(async (error: unknown) => {
        // A failed session probe means "not signed in" as far as the UI is
        // concerned. Surfacing an error here would block the sign-in screen —
        // the one page that could actually fix the situation.
        // The exception is a driver with no signal: their phone remembers who
        // they are, so the run saved on it stays usable (`offline/snapshots.ts`).
        const kept = KEEPS_SESSION_OFFLINE && isNoSignal(error) ? await savedSession() : null;
        if (cancelled) return;
        setSession(kept);
        setStatus(kept ? 'authenticated' : 'anonymous');
      });

    return () => {
      cancelled = true;
    };
  }, [auth]);

  /*
   * Forget everything read for whoever was signed in, on every sign-out and
   * every sign-in, on all three surfaces (30 Nov live check).
   *
   * ⚠️ It used to happen only on a role switch. Signing out and straight back
   * in as another customer, in the same tab, showed the LAST company's name in
   * the portal menu — the account is cached for ten minutes — and the driver
   * app showed the last driver's run sheet, until somebody reloaded the page.
   *
   * Also forgotten: the tab's unsent form drafts and, on the driver app, the
   * saved offline copies. NOT the driver outbox — that is work already done on
   * site, and it is kept on the phone until it sends, as the sign-out dialog
   * says.
   *
   * The cache is cleared LAST, in the same synchronous run as the session
   * change that follows it, so no screen of the old session renders against
   * an empty cache in between.
   */
  const forgetPreviousUser = useCallback(async () => {
    if (KEEPS_SESSION_OFFLINE) await clearReadSnapshots();
    clearDrafts('');
    queryClient.clear();
  }, [queryClient]);

  const requestCode = useCallback(
    async (value: string) => {
      const issued = await auth.requestCode({ identifier: value });
      setChallenge(issued);
      setIdentifier(value);
      return issued;
    },
    [auth],
  );

  const resendCode = useCallback(async () => {
    if (!challenge) {
      throw new ServiceError('CHALLENGE_NOT_FOUND', 'No challenge in progress');
    }
    const reissued = await auth.resendCode(challenge.challengeId);
    setChallenge(reissued);
    return reissued;
  }, [auth, challenge]);

  const signInWithPassword = useCallback(
    async (email: string, password: string) => {
      const result = await auth.passwordSignIn({ email, password });
      if (result.status === 'code-sent') {
        setChallenge(result.challenge);
        setIdentifier(email);
        return null;
      }
      // A PC trusted in the last 7 days: no code to enter (Matt, 2 Nov).
      await forgetPreviousUser();
      setSession(result.session);
      setStatus('authenticated');
      setSignedOut(false);
      return result.session;
    },
    [auth, forgetPreviousUser],
  );

  const verifyCode = useCallback(
    async (code: string, options: { trustDevice?: boolean } = {}) => {
      if (!challenge) {
        throw new ServiceError('CHALLENGE_NOT_FOUND', 'No challenge in progress');
      }

      const issued = await auth.verifyCode({
        challengeId: challenge.challengeId,
        code,
        ...(options.trustDevice ? { trustDevice: true } : {}),
      });
      // Before the session is saved: forgetting clears the offline store it lives in.
      await forgetPreviousUser();
      if (KEEPS_SESSION_OFFLINE) await saveSession(issued);
      setSession(issued);
      setStatus('authenticated');
      setSignedOut(false);
      setChallenge(null);
      setIdentifier(null);
      return issued;
    },
    [auth, challenge, forgetPreviousUser],
  );

  const signOut = useCallback(async () => {
    /*
     * End the support sessions FIRST, while the cookie still says who this is —
     * afterwards the call cannot be attributed to anyone and would 401, leaving
     * the session alive at Sortd for the rest of its day.
     *
     * Allowed to fail without blocking the sign-out: being unable to reach the
     * API or Sortd is not a reason to keep somebody signed in.
     */
    await support.revoke().catch(() => undefined);
    // ⚠️ Throws when the server cannot be reached, and nothing below runs: the
    // caller must say so and leave the person signed in. Clearing the screen
    // anyway is how "You've been signed out" came to sit over a live session.
    // A 401 is the one failure that is also a success — the session is gone.
    await auth.signOut().catch((error: unknown) => {
      if (serviceErrorCode(error) !== 'UNAUTHENTICATED') throw error;
    });
    await saveSession(null);
    await forgetPreviousUser();
    setSignedOut(true);
    setSession(null);
    setStatus('anonymous');
    setChallenge(null);
    setIdentifier(null);
  }, [auth, support, forgetPreviousUser]);

  /**
   * Change the active role.
   *
   * ── Why this is a network call now ────────────────────────────────────────
   * It was a `setState` and nothing else, on the reasoning that the server
   * authorises against the full role set anyway so the active one is a display
   * concern. True as far as it goes — and it broke the single journey the
   * feature exists for. The driver surface is a separate ORIGIN (§6A.5), so an
   * allocator taking over a shift leaves this page entirely; the state died with
   * the page, the far side read his stored role, found `allocator`, and sent him
   * back to the console. Unreachable, every time. The same thing happened on one
   * origin the moment anybody pressed refresh.
   *
   * So the choice is persisted, and the session that comes back is the one the
   * app re-renders from — no second read, no window where the shell is drawn
   * from a role that has stopped being true.
   *
   * Throws for a role the user does not hold, because now something real
   * refuses it. Callers should await this BEFORE they navigate.
   */
  const switchRole = useCallback(
    async (role: Role) => {
      const issued = await auth.setActiveRole(role);
      if (KEEPS_SESSION_OFFLINE) await saveSession(issued);
      setSession(issued);
      setStatus('authenticated');
    },
    [auth],
  );

  const abandonChallenge = useCallback(() => {
    setChallenge(null);
    setIdentifier(null);
  }, []);

  const value = useMemo<AuthContextValue>(() => {
    const user = session?.user ?? null;

    return {
      status,
      session,
      user,
      signedOut,
      challenge,
      identifier,
      requestCode,
      signInWithPassword,
      resendCode,
      verifyCode,
      signOut,
      switchRole,
      abandonChallenge,
      can: (capability: Capability) => (user ? can(user.role, capability) : false),
    };
  }, [
    status,
    session,
    signedOut,
    challenge,
    identifier,
    requestCode,
    signInWithPassword,
    resendCode,
    verifyCode,
    signOut,
    switchRole,
    abandonChallenge,
  ]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
