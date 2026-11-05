import type { AuthenticatedUser, OtpChallenge, Role, Session } from '@plastago/shared';
import { createContext, useContext } from 'react';
import type { Capability } from './permissions';

/**
 * `loading` is a first-class state, not a boolean flag.
 *
 * On a hard refresh the app does not yet know whether there is a session. If
 * that moment is modelled as "not signed in", every guard redirects to the
 * sign-in screen and the user is bounced out of the page they reloaded. So the
 * three states are distinct and guards must handle all three.
 */
export type AuthStatus = 'loading' | 'authenticated' | 'anonymous';

export interface AuthContextValue {
  status: AuthStatus;
  session: Session | null;
  user: AuthenticatedUser | null;
  /**
   * True once somebody signed out on purpose, until the next sign-in. Tells
   * `RequireAuth` not to remember the page they left: one person's last screen
   * is not the next person's destination.
   */
  signedOut: boolean;

  /** The in-flight OTP challenge, held so the verify screen has its context. */
  challenge: OtpChallenge | null;
  /** What the user typed, so the verify screen can offer "use a different one". */
  identifier: string | null;

  requestCode: (identifier: string) => Promise<OtpChallenge>;
  /**
   * Office staff, step one (Matt, 2 Nov): the password. Resolves `null` when
   * the emailed code is next — the challenge is held for the verify screen, as
   * `requestCode` does — or the SESSION when this PC was trusted in the last 7
   * days and there is no code to enter.
   */
  signInWithPassword: (email: string, password: string) => Promise<Session | null>;
  resendCode: () => Promise<OtpChallenge>;
  /** `trustDevice` — "Trust this PC for 7 days", honoured after a password only. */
  verifyCode: (code: string, options?: { trustDevice?: boolean }) => Promise<Session>;
  signOut: () => Promise<void>;
  abandonChallenge: () => void;

  /**
   * Switch which of the user's roles is active.
   *
   * Matt's driver manager holds both allocator and driver (27:01) and moves
   * between them when he covers a shift. The surfaces are different
   * applications — a dispatch board and a run sheet — so this changes what the
   * whole app is, not a filter on one screen.
   *
   * ── Why it is async, and why that matters ─────────────────────────────────
   * Because the choice is SAVED, on the server, before anything moves. It was
   * local state once, which failed at exactly the moment it was needed: the
   * driver surface has its own origin, crossing to it is a full page load, and
   * a page load discards React state — so the guard on the far side saw the old
   * role and bounced the man straight back to the console. A plain refresh did
   * the same thing on one origin.
   *
   * Callers must therefore AWAIT this before navigating. Navigating first is
   * the bug it was written to fix.
   *
   * Rejects a role the user does not hold — the server decides that, not this
   * function, because the active role is what every capability check reads.
   */
  switchRole: (role: Role) => Promise<void>;

  /** Capability check for the ACTIVE role. False when anonymous. */
  can: (capability: Capability) => boolean;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside <AuthProvider>');
  return context;
}

/**
 * The signed-in user, for components that live behind a guard.
 *
 * Throwing rather than returning `null` is the point: inside `<RequireAuth>` a
 * user is guaranteed, so this removes a null check from every consumer. If it
 * ever throws, the component is mounted outside the guard — which is a routing
 * bug worth failing loudly on rather than rendering an empty header.
 */
export function useCurrentUser(): AuthenticatedUser {
  const { user } = useAuth();
  if (!user) {
    throw new Error('useCurrentUser requires an authenticated route — check the router guards');
  }
  return user;
}
