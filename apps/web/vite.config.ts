import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export type Surface = 'admin' | 'portal' | 'driver';
export type ActiveSurface = Surface | 'all';

const VALID_SURFACES = ['admin', 'portal', 'driver', 'all'] as const;

/**
 * The development ports.
 *
 * ── Why each surface gets its own port ────────────────────────────────────
 * In production the three surfaces are three hostnames: the office console, the
 * customer portal and the driver app are separate addresses, and somebody who
 * lands on the wrong one has simply gone to the wrong place. A single dev port
 * could not reproduce that — every cross-surface bounce was an in-app route
 * change, so the one thing most likely to break in production was the one thing
 * development never exercised.
 *
 * ⚠️ A PORT IS NOT AN ORIGIN, FOR COOKIES. Browsers scope cookies by host and
 * ignore the port, so a session set on `localhost:5173` is sent to
 * `localhost:5176` too — the surfaces share a sign-in here and will not once the
 * hostnames differ. Everything else about the split (redirects, CORS, the
 * per-surface manifests) does behave as it will in production. Do not use this
 * setup to convince yourself that session isolation works.
 *
 * ── Overriding, for a second checkout ─────────────────────────────────────
 * Every port can be moved without touching code, which is what lets two
 * checkouts of this repo run at once:
 *
 *   apps/api/.env   PORT=4100
 *   apps/web/.env   PLASTAGO_PORT_ADMIN=5390
 *                   PLASTAGO_PORT_PORTAL=5391
 *                   PLASTAGO_PORT_DRIVER=5392
 *
 * ⚠️ Moving a port means moving it in THREE places or the app breaks in a way
 * that looks like a bug: the ports here, `CORS_ORIGINS` in `apps/api/.env`, and
 * `VITE_*_APP_URL` in `apps/web/.env`.
 */
const DEFAULT_PORTS = { api: 4000, admin: 5173, portal: 5175, driver: 5176 } as const;

/** `KEY=value` out of a dotenv file, ignoring comments. `null` if absent. */
function readEnvValue(file: string, key: string): string | null {
  let text: string;
  try {
    text = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
  } catch {
    return null; // no .env yet — the default is the right answer
  }
  const match = new RegExp(String.raw`^\s*${key}\s*=\s*(.*)$`, 'm').exec(text);
  const value = match?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '';
  return value === '' ? null : value;
}

function readEnvPort(file: string, key: string, fallback: number): number {
  const port = Number(readEnvValue(file, key));
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : fallback;
}

/**
 * A surface port set in the process environment, which wins over `.env` — the
 * same precedence dotenv gives every other variable.
 *
 * How the e2e launcher (`scripts/e2e.mjs`) moves its surfaces: `--port` alone
 * moves the server but not the cross-surface links built from these numbers,
 * so an isolated admin on 5273 still linked to the everyday driver app on 5176.
 */
function processPort(key: string): number | null {
  const port = Number(process.env[key]);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

/**
 * The ports THIS checkout is configured for — not the defaults.
 *
 * Resolved from the `.env` files rather than baked in, because a checkout that
 * has been repointed and tooling that assumes the defaults is the worst
 * combination available: the real server keeps running and the tooling reports
 * success.
 */
function devPorts() {
  return {
    api: readEnvPort('../api/.env', 'PORT', DEFAULT_PORTS.api),
    admin:
      processPort('PLASTAGO_PORT_ADMIN') ??
      readEnvPort('./.env', 'PLASTAGO_PORT_ADMIN', DEFAULT_PORTS.admin),
    portal:
      processPort('PLASTAGO_PORT_PORTAL') ??
      readEnvPort('./.env', 'PLASTAGO_PORT_PORTAL', DEFAULT_PORTS.portal),
    driver:
      processPort('PLASTAGO_PORT_DRIVER') ??
      readEnvPort('./.env', 'PLASTAGO_PORT_DRIVER', DEFAULT_PORTS.driver),
  };
}

/**
 * Recharts and the packages nothing else in the app uses — the `charts` chunk.
 *
 * Listed by name on purpose; see the note at `manualChunks`. If the app starts
 * importing one of these directly, `assertBootChunksPrecached` fails the build
 * rather than letting the start-up code quietly depend on an unprecached chunk.
 */
const CHART_ONLY_PACKAGES =
  /[\\/]node_modules[\\/](recharts|victory-vendor|d3-[^\\/]+|internmap|decimal\.js-light|eventemitter3|reselect|redux|redux-thunk|immer|@reduxjs[\\/]toolkit|react-redux|es-toolkit)[\\/]/;

/**
 * ExcelJS — the `spreadsheet` chunk, for the Pickup Volumes download (2 Nov).
 *
 * About 1 MB, and needed only when somebody clicks "Download Excel". Without its
 * own group the catch-all `vendor` chunk would take it, and every surface —
 * the driver's phone included — would load a spreadsheet writer to boot. Its
 * browser build is one self-contained file, so the group holds nothing else.
 */
const SPREADSHEET_ONLY_PACKAGES = /[\\/]node_modules[\\/]exceljs[\\/]/;

/**
 * Fail the build if starting the app needs a chunk the service worker skips.
 *
 * Walks the static imports out from every entry chunk. Anything reached there is
 * loaded before the first screen paints, so it must be in the precache — an
 * installed app opened with no signal otherwise shows a blank white page, which
 * is exactly how this check came to exist.
 */
function assertBootChunksPrecached(skipped: readonly string[]): Plugin {
  return {
    name: 'plastago:assert-boot-chunks-precached',
    apply: 'build',
    generateBundle(_options, bundle) {
      const chunks = new Map<string, { imports: string[]; isEntry: boolean }>();
      for (const output of Object.values(bundle)) {
        if (output.type === 'chunk') chunks.set(output.fileName, output);
      }
      const reached = new Set<string>();
      const visit = (fileName: string) => {
        if (reached.has(fileName)) return;
        reached.add(fileName);
        chunks.get(fileName)?.imports.forEach(visit);
      };
      for (const [fileName, chunk] of chunks) if (chunk.isEntry) visit(fileName);

      const offenders = [...reached].filter((file) =>
        skipped.some((name) => file.startsWith(`assets/${name}-`)),
      );
      if (offenders.length > 0) {
        this.error(
          `Start-up imports ${offenders.join(', ')}, which the service worker does not ` +
            'precache — the installed app would open blank with no signal. Move the ' +
            'shared dependency out of that chunk (see CHART_ONLY_PACKAGES).',
        );
      }
    },
  };
}

/**
 * The config for ONE surface.
 *
 * ── Why a factory, and three `vite.<surface>.config.ts` beside it ─────────
 * The surface used to arrive in `PLASTAGO_SURFACE`, set by a launcher script
 * that spawned one Vite per surface — because `PLASTAGO_SURFACE=admin vite` is
 * a parse error in cmd.exe, which is what npm runs scripts through on Windows.
 * Passing it as an argument instead needs no launcher and no `cross-env`.
 *
 * ⚠️ NOT `vite --mode admin`, the obvious spelling. Vite derives
 * `import.meta.env.DEV` from the mode, and `main.tsx` uses that flag to keep the
 * mock data layer and the seeded sign-in identities out of production. A build
 * run under any mode but `production` would ship both. The mode stays Vite's;
 * the surface gets its own channel.
 *
 * `all` is the fourth value: every surface on one port, which is how this app
 * worked before the split. It stays supported because three Vite dev servers
 * cost three times the memory and three dependency pre-bundles, and on a laptop
 * that is sometimes the wrong trade for a change that touches one screen.
 */
export function createViteConfig(surface: ActiveSurface = 'all') {
  const SURFACE = surface;

  if (!VALID_SURFACES.includes(SURFACE)) {
    throw new Error(
      `Surface must be one of ${VALID_SURFACES.join(', ')} — got "${String(SURFACE)}".`,
    );
  }

  const PORTS = devPorts();

  /** `http://localhost:5173` etc., keyed by surface. */
  const ORIGINS = Object.fromEntries(
    (['admin', 'portal', 'driver'] as const).map((s) => [s, `http://localhost:${PORTS[s]}`]),
  );

  /** `all` shares the console's port, which is the address everyone already knows. */
  const PORT = SURFACE === 'all' ? PORTS.admin : PORTS[SURFACE];

  const API_TARGET = process.env.VITE_API_PROXY_TARGET ?? `http://localhost:${PORTS.api}`;

  /**
   * Hand the split to the browser, through the ordinary `VITE_*` channel.
   *
   * Vite folds prefixed variables from `process.env` into `import.meta.env`
   * alongside the ones it reads from `.env`, so writing them here — before the
   * config is resolved — is enough for both the dev server and a build.
   *
   * ⚠️ NOT `define`. The obvious spelling, `define: { 'import.meta.env.VITE_SURFACE': … }`,
   * silently does nothing in the dev server: `import.meta.env` is a real object
   * there, not text to rewrite, and a bare `__SURFACE__` global is left
   * untouched by this Vite's dev transform as well. Either way the value read
   * back as undefined, every surface fell through to `all`, and all three ports
   * served all three surfaces — while `npm run build` was correct. That is the
   * worst shape a bug can have, so it is written down rather than rediscovered.
   *
   * These are derived values, which is why they are not variables in `.env`: the
   * port map above has already resolved any override, and a second copy of the
   * same numbers is exactly the drift that would go unnoticed.
   */
  process.env.VITE_SURFACE = SURFACE;
  process.env.VITE_SURFACE_ORIGINS = JSON.stringify(ORIGINS);

  /**
   * The installable app each surface offers.
   *
   * ── Why this is per-surface and not one manifest ──────────────────────────
   * A browser will only ever install the page it is already on, and it installs
   * it under the name and icon in THAT page's manifest. While all three surfaces
   * shared one manifest they also shared one name, so a driver installing from
   * their run sheet got an icon labelled "PlastaGo" that opened the office
   * console's landing route. Splitting the surfaces by origin is what makes a
   * per-surface manifest possible, and the manifest is most of the reason the
   * split is worth having.
   *
   * `scope: '/'` still, on each origin — each surface IS the whole of its own
   * origin now, so the scope that once had to cover three prefixes covers one.
   */
  const MANIFESTS = {
    admin: {
      name: 'PlastaGo Console',
      // Not "PlastaGo": an office phone with the portal installed too would
      // show two identical icons.
      short_name: 'PG Console',
      description: 'Jobs, dispatch, invoicing and reporting for the PlastaGo office.',
      theme_color: '#1b3820',
    },
    portal: {
      name: 'PlastaGo Portal',
      short_name: 'PlastaGo',
      description: 'Book pickups, track jobs and manage your sites and invoices.',
      theme_color: '#1b3820',
    },
    driver: {
      name: 'PlastaGo Driver',
      short_name: 'PG Driver',
      description: 'Run sheets, job status, photos and weights — works offline.',
      theme_color: '#1f7a4d',
    },
    all: {
      name: 'PlastaGo',
      short_name: 'PlastaGo',
      description:
        'Run sheets, job status, photos and weights for drivers — and the office console. Works offline.',
      theme_color: '#1b3820',
    },
  }[SURFACE];

  // For `index.html`'s iOS home-screen title — iOS does not read it from the
  // manifest, and it only shows once added to a home screen. Vite substitutes
  // `%VITE_*%` there from the same channel as above.
  process.env.VITE_APP_SHORT_NAME = MANIFESTS.short_name;

  /**
   * Chunks the DRIVER never loads.
   *
   * Named here once because two separate things read this list: `manualChunks`
   * below, which puts these libraries in predictably-named files, and the workbox
   * `globIgnores`, which then keeps those files out of the offline precache.
   *
   * ⚠️ STILL LOAD-BEARING AFTER THE SURFACE SPLIT, which is easy to assume it is
   * not. Each surface is built separately, but from the same route table — and
   * `app/lazy-pages.tsx` names every page in one module, so Rollup emits every
   * lazy chunk into every build whether that surface routes to it or not. The
   * driver's build therefore still CONTAINS the console's chunks; this list is
   * what keeps the service worker from precaching them onto a phone.
   *
   * Recharts is the heavy office-only dependency; not one of the eleven driver
   * screens imports it. It is ~384 kB raw, which is the entire argument in one
   * number.
   *
   * ⚠️ NOT `forms`. React Hook Form drives the sign-in screen, which every
   * surface loads EAGERLY, so the app cannot boot without it. It sat on this
   * list once and every installed app opened to a white screen with no signal.
   * `assertBootChunksPrecached` below now fails the build if anything the entry
   * needs at start-up is on this list.
   *
   * Splitting `lazy-pages.tsx` per surface would let tree-shaking drop them from
   * the build outright and make this list redundant. Worth doing; not done.
   *
   * ⚠️ `tables` is PREVENTIVE and currently emits no chunk: `@tanstack/react-table`
   * is a declared dependency but nothing imports it yet — `components/data-table`
   * is hand-rolled. It is listed now because the day someone reaches for it, the
   * grid library would otherwise land in the precached `tanstack` chunk beside
   * React Query, and nobody would notice until a driver's install got 45 kB
   * heavier. A `globIgnores` entry matching nothing costs nothing.
   *
   * `spreadsheet` is ExcelJS, behind the console's Pickup Volumes download —
   * ~1 MB that no phone should precache.
   */
  const OFFICE_ONLY_CHUNKS = ['charts', 'tables', 'spreadsheet'] as const;

  return defineConfig({
    plugins: [
      react(),
      tailwindcss(),
      assertBootChunksPrecached(OFFICE_ONLY_CHUNKS),

      /**
       * One service worker and one manifest PER SURFACE (§6A.5).
       *
       * ── Why this is per-surface and not per-app ───────────────────────────
       * `beforeinstallprompt` is only ever delivered to a document whose OWN
       * manifest scope contains it: nothing in the platform installs somebody
       * else's app. That rule is why the driver screens were folded into this
       * codebase, and it is satisfied just as well by the surface split — the
       * driver's origin serves the driver surface and nothing else, so the page
       * offering the install and the app being installed are the same thing.
       *
       * What the split adds is a manifest that tells the truth. One shared
       * manifest meant one shared name: a driver installing from their run sheet
       * got an icon reading "PlastaGo" that opened the console's landing route.
       * `MANIFESTS` above gives each origin its own name, icon and theme.
       *
       * `scope: '/'` still — each surface is now the whole of its own origin.
       *
       * `registerType: 'prompt'` — but nobody is ever prompted. Drivers will never
       * be asked to update an app; `src/pwa/register-sw.ts` applies a waiting
       * build itself at the next change of screen.
       *
       * ⚠️ NOT `autoUpdate`. That mode makes the new worker take over the moment
       * it installs and reloads the page there and then — under a driver
       * mid-form — and it only ever looks for a new build when the page loads,
       * which an installed app left in the background for days never does.
       * `prompt` keeps the old build whole until this app says the moment is
       * safe, which is also what keeps its lazy chunks fetchable until then.
       */
      VitePWA({
        registerType: 'prompt',
        injectRegister: null, // registered explicitly in src/pwa/register-sw.ts
        devOptions: {
          // Lets the offline path be exercised in `npm run dev`, not only in a
          // production build — otherwise offline bugs are found far too late.
          enabled: true,
          type: 'module',
        },
        includeAssets: ['favicon.svg', 'brand/plastago-mark.png', 'icons/apple-touch-icon.png'],
        manifest: {
          // Name, description and colour come from MANIFESTS above — one per
          // surface, because each origin installs as its own app.
          ...MANIFESTS,
          background_color: '#ffffff',
          display: 'standalone',
          // Portrait only on the driver surface: it is a phone app held one-handed
          // on a site, and a run sheet that rotates while someone is climbing out
          // of a truck is a nuisance. The office surfaces are used on a desktop.
          ...(SURFACE === 'driver' ? ({ orientation: 'portrait' } as const) : {}),
          start_url: '/',
          scope: '/',
          /*
           * ⚠️ 192 AND 512 PNG, OR ANDROID INSTALLS A SHORTCUT. Chrome only
           * builds a real app (WebAPK) when the manifest has both raster sizes;
           * with just an SVG and a 256 PNG it fell back to a home-screen
           * bookmark that opened like a web page.
           *
           * The same files serve as `maskable`: the artwork has a full-bleed
           * background and the arrows sit inside the safe circle, so a launcher's
           * round crop never touches them. Listed twice rather than as
           * "any maskable", which Chrome warns against.
           */
          icons: [
            { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
            { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
            {
              src: '/icons/icon-192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'maskable',
            },
            {
              src: '/icons/icon-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          // Drivers open this in greenfield estates with no coverage; the shell
          // must be served from cache, always.
          navigateFallback: 'index.html',
          globPatterns: ['**/*.{js,css,html,svg,woff2}'],
          /*
           * ⚠️ THE LINE THAT KEEPS THE CONSOLE OFF A DRIVER'S PHONE.
           *
           * Without it, `globPatterns` above precaches every chunk in the build —
           * Recharts included, which no driver screen imports. It is ~384 kB
           * fetched over site mobile data, at install time, for code that will
           * never run on the device.
           *
           * These are left to ordinary HTTP caching instead: an office user
           * fetches them on first navigation and the browser keeps them. They are
           * the one part of the app an installed copy cannot open offline, which
           * is the right trade — nobody works the dispatch board on a phone with
           * no signal.
           */
          globIgnores: OFFICE_ONLY_CHUNKS.map((chunk) => `**/assets/${chunk}-*.js`),
          // API responses are NOT cached by the service worker. Offline reads come
          // from IndexedDB via Dexie, and offline writes from the outbox — a
          // cached stale run sheet masquerading as live data is worse than no data.
          navigateFallbackDenylist: [/^\/api\//, /^\/healthz/, /^\/readyz/, /^\/openapi\.json/],
          cleanupOutdatedCaches: true,
        },
      }),
    ],

    resolve: {
      /*
       * ⚠️ AN ARRAY, NOT AN OBJECT — the object form matches by PREFIX, so
       * '@plastago/ui' would also capture '@plastago/ui/styles.css' and rewrite it
       * to '<path>/index.ts/styles.css'. The regexes below are anchored, so
       * subpath imports keep resolving through the package's own exports.
       */
      alias: [
        { find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) },

        /*
         * ⚠️ THE WORKSPACE PACKAGES RESOLVE TO SOURCE, NOT TO `dist`.
         *
         * Their published exports point at `dist/index.js`, which is right for the
         * API and for a production build. In the dev server it caused a bug that
         * looked like the app itself was broken:
         *
         * `turbo run dev` starts `tsc --watch` for shared, ui and api-client. Each
         * rewrites its ENTIRE `dist/` on the first compile, and they finish up to a
         * minute apart. Vite was watching those emitted files, so every rewrite
         * triggered a full page reload — anyone typing a one-time code during that
         * window lost the form, and the code with it, repeatedly.
         *
         * Pointing at `src` takes `dist` out of the browser's dependency graph
         * entirely: Vite watches real source, HMR is precise instead of a full
         * reload, and the type-checking watchers can emit whenever they like
         * without disturbing anybody.
         */
        {
          find: /^@plastago\/shared$/,
          replacement: fileURLToPath(
            new URL('../../packages/shared/src/index.ts', import.meta.url),
          ),
        },
        // Its own entry point, kept out of the root so ExcelJS stays lazy (16 Nov).
        {
          find: /^@plastago\/shared\/pickup-volumes-workbook$/,
          replacement: fileURLToPath(
            new URL('../../packages/shared/src/pickup-volumes-workbook.ts', import.meta.url),
          ),
        },
        {
          find: /^@plastago\/ui$/,
          replacement: fileURLToPath(new URL('../../packages/ui/src/index.ts', import.meta.url)),
        },
        {
          find: /^@plastago\/api-client$/,
          replacement: fileURLToPath(
            new URL('../../packages/api-client/src/index.ts', import.meta.url),
          ),
        },
      ],
    },

    /**
     * Pre-bundle the dependencies that only appear BEHIND a lazy route.
     *
     * Vite scans the eager entry graph at startup to decide what to pre-bundle.
     * Recharts is imported only by the dashboard, which is code-split — so Vite
     * does not see it, discovers it the first time someone navigates there, and
     * re-optimises mid-flight. The in-flight dynamic import then fails with
     * `504 (Outdated Optimize Dep)` and the route renders its error boundary
     * until the page is reloaded.
     *
     * Declaring them here is the documented fix. It costs a little startup time
     * once and removes a first-run failure that looks exactly like a real bug —
     * which is the worst kind of papercut to leave in a demo.
     *
     * Add to this list whenever a heavy dependency ends up used only inside a
     * lazily-loaded screen. Dexie qualifies as of the driver surface landing here:
     * it is reached only from `/driver/*`, which is entirely lazy.
     */
    optimizeDeps: {
      include: [
        'recharts',
        '@tanstack/react-table',
        'react-hook-form',
        '@hookform/resolvers/zod',
        'dexie',
        // Behind the Pickup Volumes "Download Excel" button only.
        'exceljs',
      ],
    },

    server: {
      port: PORT,
      strictPort: true,
      /**
       * Proxying in dev keeps the browser on one origin PER SURFACE, so
       * cookie-based auth behaves as it will in production and there is no CORS
       * preflight in the hot path. Each surface proxies to the same API.
       */
      proxy: {
        '/api': { target: API_TARGET, changeOrigin: true },
        '/healthz': { target: API_TARGET, changeOrigin: true },
        '/readyz': { target: API_TARGET, changeOrigin: true },
        '/openapi.json': { target: API_TARGET, changeOrigin: true },
      },
    },

    preview: { port: PORT, strictPort: true },

    build: {
      outDir: 'dist',
      sourcemap: true,
      // The office lives in grids all day; a slow first paint is felt. Split the
      // heavy, rarely-changing libraries so they cache independently of app code.
      rollupOptions: {
        output: {
          /*
           * ⚠️ PRIORITISED GROUPS, NOT `manualChunks`. A group also captures the
           * dependencies of every module it takes, and under `manualChunks` that
           * let `charts` swallow React itself, `clsx`, `react-is` and
           * `use-sync-external-store` — all of which the app shell imports. So
           * booting needed the one chunk the service worker deliberately skips,
           * and every installed app opened blank with no signal.
           *
           * The fix is ordering: every shared library is claimed by a group that
           * outranks `charts`, so `charts` is left holding Recharts and the
           * packages only it uses. `assertBootChunksPrecached` proves it on each
           * build.
           *
           * Tests use a separator CLASS, not a `/` literal: module ids carry
           * NATIVE separators, so on Windows a `/`-only test silently never
           * matches and the split quietly does nothing.
           */
          codeSplitting: {
            groups: [
              {
                name: 'react',
                test: /[\\/]node_modules[\\/](react|react-dom|react-router|scheduler)[\\/]/,
                priority: 50,
              },
              /*
               * Before the general `@tanstack` group. React Table is office-only
               * and heavy; React Query is used by every surface, the driver's
               * included. Inert today (nothing imports react-table yet);
               * load-bearing the moment something does.
               */
              { name: 'tables', test: /@tanstack[\\/]react-table/, priority: 45 },
              { name: 'tanstack', test: /@tanstack/, priority: 40 },
              // The sign-in screen uses it, so it boots with every surface.
              { name: 'forms', test: /react-hook-form|@hookform/, priority: 35 },
              { name: 'spreadsheet', test: SPREADSHEET_ONLY_PACKAGES, priority: 32 },
              {
                name: 'vendor',
                test: (id) =>
                  /[\\/]node_modules[\\/]/.test(id) &&
                  !CHART_ONLY_PACKAGES.test(id) &&
                  !SPREADSHEET_ONLY_PACKAGES.test(id),
                priority: 30,
              },
              { name: 'charts', test: CHART_ONLY_PACKAGES, priority: 20 },
            ],
          },
        },
      },
    },
  });
}

/**
 * The default config: every surface on one port.
 *
 * This is what a bare `vite` / `npm run dev` gets. The per-surface builds go
 * through `vite.admin.config.ts`, `vite.portal.config.ts` and
 * `vite.driver.config.ts`, each of which is this factory called with its name.
 */
export default createViteConfig('all');
