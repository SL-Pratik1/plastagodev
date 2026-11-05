import { ROLE_LABELS, ROLE_SURFACE, type Role } from '@plastago/shared';
import { Button, ErrorState } from '@plastago/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Navigate, Outlet, useNavigate } from 'react-router';
import { FullPageLoader } from '@/components/full-page-loader';
import { leaveForSurface, roleSurfaceHref } from '@/config/surfaces';
import { useAuth } from './auth-context';
import { heldRoleFor, landingPathFor, type Capability } from './permissions';

export interface RequireCapabilityProps {
  capability: Capability;
  /**
   * `redirect` sends the user to their own landing page — right for a surface
   * boundary, where they are simply in the wrong application. `deny` renders a
   * 403 — right for a screen inside a surface they do belong in, where silently
   * moving them is confusing.
   *
   * At a `redirect` boundary, someone who HOLDS a role for this surface is
   * switched to it instead of being sent away — see below.
   */
  onDenied?: 'redirect' | 'deny';
}

/** What "go back" is called on each surface, for the failed-switch screen. */
const HOME_LABEL = {
  admin: 'Go to the console',
  portal: 'Go to the portal',
  driver: 'Go to the run sheet',
} as const;

/**
 * Role gate, expressed as a capability (see `permissions.ts` for why).
 *
 * Nested inside `<RequireAuth>` so it can assume a user exists; if it somehow
 * renders without one, it fails closed rather than open.
 *
 * ── Their other role first (Matt, 5 Nov) ──────────────────────────────────
 * An allocator who also drives, acting as Allocator, opened the driver app and
 * was sent straight back to the console — so the truck picker, which lives only
 * in the driver app, was unreachable. The server never minded (every `/driver`
 * route checks the full `roles` set); only this gate read the one active role.
 *
 * So at a surface boundary, a person who holds a role for this surface is
 * SWITCHED to it — the same `POST /auth/active-role` the "Work as driver" menu
 * item makes — and stays. It works both ways: opening the console while working
 * as driver switches back to their office role. Nobody gains anything: the
 * switch is only to a role the session already holds, and the server refuses
 * any other. Someone who holds no such role is sent away exactly as before.
 */
export function RequireCapability({ capability, onDenied = 'deny' }: RequireCapabilityProps) {
  const { user, can, switchRole } = useAuth();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const denied = user !== null && !can(capability);
  const boundary = denied && onDenied === 'redirect';

  /** The held role to act as here; null when there is none to switch to. */
  const switchTo = boundary ? heldRoleFor(user, capability) : null;
  // Keyed on the role, so a later different switch is never shown a stale failure.
  const [failedSwitch, setFailedSwitch] = useState<Role | null>(null);
  const switchFailed = switchTo !== null && failedSwitch === switchTo;

  /*
   * "Their own landing page" can now be on another origin, and a router
   * redirect cannot cross one. Resolved up here rather than at the point of
   * use because the effect that performs the crossing is a hook, and hooks
   * cannot sit behind the early returns below.
   *
   * `leaveFor` is null in every case that is not a cross-origin bounce —
   * denied-with-a-403, a role to switch to instead, a surface this build
   * already serves, and single-server mode.
   */
  const leaveFor =
    boundary && switchTo === null ? roleSurfaceHref(user.role, landingPathFor(user.role)) : null;

  useEffect(() => {
    if (leaveFor !== null) leaveForSurface(leaveFor);
  }, [leaveFor]);

  useEffect(() => {
    if (switchTo === null || switchFailed) return;
    let cancelled = false;

    /*
     * Cleared FIRST, as `useRoleSwitch` does: moving between surfaces, the
     * other one's jobs and invoices have no business being served from cache
     * to this one. Nothing under this gate is mounted yet, so nothing is left
     * reading a cleared query.
     */
    queryClient.clear();
    switchRole(switchTo).catch(() => {
      if (!cancelled) setFailedSwitch(switchTo);
    });

    return () => {
      cancelled = true;
    };
  }, [switchTo, switchFailed, switchRole, queryClient]);

  if (!user) return <Navigate to="/auth/sign-in" replace />;

  if (denied) {
    if (onDenied !== 'redirect') return <Navigate to="/forbidden" replace state={{ capability }} />;

    if (switchTo !== null) {
      // The switch re-renders this gate with the new role, and it lets them in.
      if (!switchFailed) return <FullPageLoader label={`Switching to ${ROLE_LABELS[switchTo]}`} />;

      /*
       * Most likely no signal — a phone that opened the driver app on a session
       * saved while working as Allocator. Say so and offer both ways forward,
       * rather than the silent bounce this gate used to do.
       */
      const home = landingPathFor(user.role);
      const homeHref = roleSurfaceHref(user.role, home);
      return (
        <div className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-canvas px-6">
          <ErrorState
            title={`Could not switch you to ${ROLE_LABELS[switchTo]}`}
            description="Check your signal, then try again."
            onRetry={() => {
              setFailedSwitch(null);
            }}
          />
          <Button
            variant="outline"
            onClick={() => {
              if (homeHref !== null) leaveForSurface(homeHref);
              else void navigate(home, { replace: true });
            }}
          >
            {HOME_LABEL[ROLE_SURFACE[user.role]]}
          </Button>
        </div>
      );
    }

    // Held on the loader while the browser leaves for their own surface.
    return leaveFor !== null ? (
      <FullPageLoader />
    ) : (
      <Navigate to={landingPathFor(user.role)} replace />
    );
  }

  return <Outlet />;
}
