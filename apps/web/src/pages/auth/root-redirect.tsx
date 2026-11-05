import { ROLE_SURFACE, type Role } from '@plastago/shared';
import { useEffect } from 'react';
import { Navigate } from 'react-router';
import { FullPageLoader } from '@/components/full-page-loader';
import { CURRENT_SURFACE, IS_COMBINED, leaveForSurface, roleSurfaceHref } from '@/config/surfaces';
import { useAuth } from '@/features/auth/auth-context';
import { landingPathFor } from '@/features/auth/permissions';

/**
 * `/` — role-based landing.
 *
 * This is the replacement the scaffold's `pages/landing.tsx` asked for: office
 * and admin roles land on the console, customer roles on the portal, drivers on
 * their run sheet, and a signed-out visitor goes to sign-in. Nobody chooses
 * their surface from a menu; their role already decided it (§6A.5).
 *
 * ── When the right surface is somewhere else ──────────────────────────────
 * Each surface has its own origin (`config/surfaces.ts`), so "go to your
 * landing page" is sometimes a page load and not a route change. Only
 * sometimes: `roleSurfaceHref` returns null when this build already serves the
 * role's surface, and in single-server mode it always does.
 *
 * ── Someone who holds two roles (Matt, 5 Nov) ─────────────────────────────
 * Keyed on the role the user is ACTING AS — except on an origin that serves
 * one surface and a role they also hold. An allocator who drives, opening the
 * driver app's address while working as Allocator, belongs on the run sheet,
 * not back on the console; `RequireCapability` at `/driver` switches them to
 * Driver when they get there. That is also why this cannot trap anyone: each
 * surface switches them to its own role, so neither one holds them.
 */
export function RootRedirect() {
  const { status, user } = useAuth();

  const role = user ? roleForThisOrigin(user) : null;

  /*
   * In an effect, so React is not asked to render through a navigation whose
   * end it cannot see.
   */
  const elsewhere = role ? roleSurfaceHref(role, landingPathFor(role)) : null;

  useEffect(() => {
    if (elsewhere !== null) leaveForSurface(elsewhere);
  }, [elsewhere]);

  if (status === 'loading') return <FullPageLoader />;
  if (!user || !role) return <Navigate to="/auth/sign-in" replace />;
  // Held on the loader while the browser leaves for the other origin.
  if (elsewhere !== null) return <FullPageLoader />;

  return <Navigate to={landingPathFor(role)} replace />;
}

/**
 * The role whose landing page `/` should open: the one they are acting as,
 * unless this origin serves one surface and they hold a role for it.
 * Single-server mode serves everything, so the active role always decides.
 */
function roleForThisOrigin(user: { role: Role; roles: readonly Role[] }): Role {
  if (IS_COMBINED || ROLE_SURFACE[user.role] === CURRENT_SURFACE) return user.role;
  return user.roles.find((held) => ROLE_SURFACE[held] === CURRENT_SURFACE) ?? user.role;
}
