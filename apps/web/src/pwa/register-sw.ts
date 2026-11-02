import { registerSW } from 'virtual:pwa-register';
import type { router as appRouter } from '@/app/router';

/** Only what is needed of the router: where the user is, and when that changes. */
type ScreenSource = Pick<typeof appRouter, 'state' | 'subscribe'>;

/**
 * How often a phone left open asks the server for a new build. One small,
 * uncached request for `sw.js` — nothing is downloaded unless it changed.
 */
const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

/**
 * The least time between two checks triggered by the app coming back on
 * screen. Taking a photo or answering a call hides the app too, and a driver
 * does that dozens of times a run.
 */
const RESUME_CHECK_GAP_MS = 10 * 60 * 1000;

/** How long a newly opened screen must stay put before a waiting build is applied. */
const SETTLE_MS = 1000;

/**
 * A takeover arriving later than this after it was asked for was not caused by
 * the asking, so it is not the moment to reload.
 */
const TAKEOVER_WINDOW_MS = 10 * 1000;

/**
 * Service worker registration.
 *
 * Registered explicitly rather than auto-injected so the update behaviour is
 * visible in source. Nobody is ever asked to update — a driver on an old
 * version is a support call from a building site — but neither is the page
 * reloaded under them the moment a build lands.
 *
 * ── Finding a new build ────────────────────────────────────────────────────
 * A browser only looks for a new service worker when a page LOADS. An installed
 * app is not reloaded: it is backgrounded and resumed, sometimes for days. So
 * this asks for itself — when the app comes back on screen, and hourly while it
 * stays there.
 *
 * ── Applying it ────────────────────────────────────────────────────────────
 * Applying an update reloads the page, which unmounts whatever is on screen.
 * Doing that under a driver mid-form would lose what they had just typed
 * standing on site — a set of crane weights, a contamination note. So the new
 * build waits for the next change of SCREEN: the screen being left was going to
 * be unmounted anyway, and the reload lands on the one being opened. A screen
 * that blocks leaving with unsaved work never changes the path, so it is never
 * reloaded from under.
 *
 * ⚠️ A SECOND after the change, not during it. Leaving a screen cancels its
 * requests, and Chromium handed `skipWaiting()` while a cancelled request is
 * passing through the old worker never activates the new one — it sits
 * "installed" with the page still on the old build (seen in testing; normal
 * in-flight requests are fine, only aborted ones do it). By the time the new
 * screen has stayed put for `SETTLE_MS`, those cancellations are over.
 *
 * And the takeover is only answered with a reload when it follows the asking.
 * One that turns up much later — a browser activating the worker on a timer of
 * its own — would otherwise reload whatever is on screen by then, so it waits
 * for the next change of screen instead.
 *
 * `pagehide` stays as the second chance, for a browser tab being closed or
 * navigated away before anyone changed screen.
 *
 * ⚠️ Never while the page is hidden. Opening the camera from a file input hides
 * the page, and a reload there loses the photo being taken.
 */
export function registerServiceWorker(screens: ScreenSource): void {
  let lastCheck = Date.now();
  let buildWaiting = false;
  let askedAt = 0;
  let reloadOnNextScreen = false;
  let settle: number | undefined;

  const updateSW = registerSW({
    immediate: true,
    onNeedRefresh() {
      buildWaiting = true;
      window.addEventListener(
        'pagehide',
        () => {
          void updateSW(true);
        },
        { once: true },
      );
    },
    onNeedReload() {
      // The new build has taken over. Reload now only if that was just asked
      // for and the page is still in front of someone.
      if (document.visibilityState === 'visible' && Date.now() - askedAt < TAKEOVER_WINDOW_MS) {
        window.location.reload();
      } else {
        reloadOnNextScreen = true;
      }
    },
    onRegisteredSW(_url, registration) {
      if (!registration) return;

      const check = () => {
        // Offline the request can only fail; the next resume will try again.
        if (!navigator.onLine) return;
        lastCheck = Date.now();
        registration.update().catch(() => {
          // A failed check changes nothing — the build in use keeps working.
        });
      };

      setInterval(() => {
        if (document.visibilityState === 'visible') check();
      }, UPDATE_CHECK_INTERVAL_MS);

      document.addEventListener('visibilitychange', () => {
        if (
          document.visibilityState === 'visible' &&
          Date.now() - lastCheck > RESUME_CHECK_GAP_MS
        ) {
          check();
        }
      });
    },
    onOfflineReady() {
      console.warn('[pwa] offline shell ready');
    },
    onRegisterError(error) {
      console.error('[pwa] service worker registration failed', error);
    },
  });

  const apply = () => {
    if (document.visibilityState === 'hidden') return;
    askedAt = Date.now();
    void updateSW(true);
  };

  let path = screens.state.location.pathname;
  screens.subscribe((state) => {
    if (state.location.pathname === path) return;
    path = state.location.pathname;

    if (reloadOnNextScreen) {
      window.location.reload();
      return;
    }
    if (!buildWaiting) return;
    // Restarted by every change, so a user tapping through screens is not
    // updated mid-tap — only once they stop on one.
    window.clearTimeout(settle);
    settle = window.setTimeout(apply, SETTLE_MS);
  });
}
