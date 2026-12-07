import type { RequiredPhoto } from '@plastago/shared';

/**
 * M4.5 — their photo protocol, as data.
 *
 * Matt described it as a prompt rather than a fixed form: *"a prompt of what's
 * in the photos that are required, and a space to put in any others"*. Sent to
 * the phone so the app renders the checklist without hard-coding it, and so
 * changing the protocol later is a server change rather than an app release.
 *
 * ── Site closed OR cars on site, never both (7 Dec) ───────────────────────
 * The client: *"site closed photo or cars still on-site photo, not both."* A
 * driver who closed the site photographs it closed; one who could not
 * photographs the cars still there — the case that gets disputed. Site closed
 * used to be required on its own, so a driver who could not close the site
 * had to take a photo of a site that was not closed to get past the guard.
 *
 * The two share `oneOfGroup: 'leaving-site'`, meaning at least one of them is
 * needed, and both carry `required: false` so a phone build that predates the
 * group is never blocked by it. Read the rules with `unmetPhotoRules` from
 * `@plastago/shared` — never by filtering on `required` alone.
 *
 * Also read by invoicing: a job is not billed automatically until every rule
 * here is met (21 Oct).
 */
export const REQUIRED_PHOTOS = [
  {
    key: 'front-of-site',
    label: 'Front of site',
    hint: 'Wide shot from the street, showing the lot number if you can',
    required: true,
    oneOfGroup: null,
  },
  {
    key: 'pile-before',
    label: 'Pile before',
    hint: 'The whole stack before you start loading',
    required: true,
    oneOfGroup: null,
  },
  {
    key: 'pile-after',
    label: 'Pile after',
    hint: 'The same spot once the load is on the truck',
    required: true,
    oneOfGroup: null,
  },
  {
    key: 'site-closed',
    label: 'Site closed',
    hint: "Gates shut and the site left as you found it. Can't close it? Take Cars on site instead.",
    required: false,
    oneOfGroup: 'leaving-site',
  },
  {
    key: 'cars-on-site',
    label: 'Cars on site',
    hint: 'Only if you could not close the site: take this instead of Site closed',
    required: false,
    oneOfGroup: 'leaving-site',
  },
] as const satisfies readonly RequiredPhoto[];
