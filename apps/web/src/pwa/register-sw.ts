import { registerSW } from 'virtual:pwa-register';
import type { router as appRouter } from '@/app/router';

/** Only what is needed of the router: where the user is, and when that changes. */
type ScreenSource = Pick<typeof appRouter, 'state' | 'subscribe'>;

/**
 * How often a phone left open asks the server for a new build. One small,
 * uncached request for `sw.js` — nothing is downloaded unless it changed.
 * Fifteen minutes since 1 Dec: hourly left a window open through a release on
 * the old build for up to an hour (seen in the live QA).
 */
const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;

/**
 * The least time between two checks triggered by a change of screen (1 Dec).
 * A driver moves between screens all day without ever hiding the app, so the
 * resume check never fired for them and only the timer was left.
 */
const SCREEN_CHECK_GAP_MS = 5 * 60 * 1000;

/**
 * How soon after the app opens a newly found build is applied straight away
 * (1 Dec live QA). The first open after a release is served by the OLD worker
 * — the browser only finds the new one as the page loads — so it showed the old
 * build until something else changed screen or reloaded. A reload a few
 * seconds in, before anything is typed, costs nothing.
 */
const LAUNCH_WINDOW_MS = 30 * 1000;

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
 * this asks for itself — when the app comes back on screen, every 15 minutes
 * while it stays there, and on a change of screen at most every 5 minutes
 * (1 Dec: a window kept in front through a release stayed on the old build).
 *
 * The first open after a release is served by the OLD worker, which is still
 * in charge while the page loads. A build found in the app's first 30 seconds,
 * with nothing typed, is applied at once — one quick reload — rather than
 * left until the next change of screen.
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
/**
 * The two screens a person reaches BEFORE signing in, where a reload loses
 * nothing but what they may have typed (checked separately).
 *
 * Not `/auth/verify` or `/auth/set-password`: those carry a sign-in already in
 * progress, and reloading one could send the person back to the start.
 */
const ENTRY_SCREENS = new Set(['/auth/sign-in', '/auth/forgot-password']);

/** Nothing typed into the page's text boxes — so a reload cannot lose any of it. */
function nothingTyped(): boolean {
  const boxes = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), textarea',
  );
  return [...boxes].every((box) => box.value.trim() === '');
}

export function registerServiceWorker(screens: ScreenSource): void {
  const openedAt = Date.now();
  let lastCheck = Date.now();
  let buildWaiting = false;
  let askedAt = 0;
  let reloadOnNextScreen = false;
  let settle: number | undefined;
  /** Asks for a new build — set once the worker is registered. */
  let checkForBuild: (() => void) | null = null;

  const updateSW = registerSW({
    immediate: true,
    onNeedRefresh() {
      buildWaiting = true;
      /*
       * ⚠️ The sign-in page takes a new build AT ONCE (Matt, 6 Nov: stuck on
       * the old email-only sign-in after the password release until he
       * cleared his cache). Everywhere else waits for a change of screen —
       * but the sign-in page is a dead end with no next screen until it
       * WORKS, so it never updated and an old sign-in could not finish.
       * Only while the boxes are empty: nobody loses what they typed.
       */
      if (ENTRY_SCREENS.has(screens.state.location.pathname) && nothingTyped()) {
        apply();
        return;
      }
      /*
       * Found as the app opened (1 Dec): take it now rather than run the old
       * build until the next change of screen. After `SETTLE_MS`, like a
       * screen change, so the opening requests are done — see the Chromium
       * trap above. Only while nothing is typed and the page is in front.
       */
      window.addEventListener(
        'pagehide',
        () => {
          void updateSW(true);
        },
        { once: true },
      );
      if (Date.now() - openedAt < LAUNCH_WINDOW_MS && nothingTyped()) {
        window.clearTimeout(settle);
        settle = window.setTimeout(() => {
          if (nothingTyped()) apply();
        }, SETTLE_MS);
      }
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
      checkForBuild = check;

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
    if (!buildWaiting) {
      // A change of screen is a moment somebody is using the app — ask, now
      // and then (1 Dec). A build found is applied on the screen change after.
      if (Date.now() - lastCheck > SCREEN_CHECK_GAP_MS) checkForBuild?.();
      return;
    }
    // Restarted by every change, so a user tapping through screens is not
    // updated mid-tap — only once they stop on one.
    window.clearTimeout(settle);
    settle = window.setTimeout(apply, SETTLE_MS);
  });
}
