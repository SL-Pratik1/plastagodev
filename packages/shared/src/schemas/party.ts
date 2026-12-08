import * as z from 'zod';
import {
  AbnSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  ObjectIdSchema,
} from './primitives.js';
import { normaliseMobile } from './identity.js';
import { TermsSignatureSummarySchema } from './terms.js';
import { XeroLinkStateSchema } from './xero.js';

/**
 * The party model (M1.2): **Account ≠ Builder ≠ Site ≠ Contact.**
 *
 * Four distinct entities, not one "customer". This is proven by production
 * data: *iPlasta Pty Ltd* is the **account** that gets invoiced; *Fowler Homes*,
 * *GJ Gardner* and *King Homes* are the **builders** whose sites are serviced.
 * Collapsing them into one field is the mistake this file exists to prevent, so
 * there is deliberately no type called `Customer` — the UI says "account" or
 * "builder" and means one of them.
 */

/**
 * M1.1 — brand is a first-class dimension, not a setting.
 *
 * ── Why an ObjectId and not a slug any more ───────────────────────────────
 * It was `z.enum(['plastago','easylift','brickgo'])`, which made a brand a
 * deploy. Matt, 2 Nov: brands are added and edited in Settings — name, logo,
 * ABN, bank, invoice prefix — so a brand is data, and every account, job,
 * invoice, template and staff member points at one by its Mongo id.
 */
export const BrandIdSchema = ObjectIdSchema.meta({ id: 'BrandId' });
export type BrandId = z.infer<typeof BrandIdSchema>;

/**
 * M6.3 — service charge and per-m² rate both vary by zone.
 *
 * ── Why this is an id and not an enum ─────────────────────────────────────
 * It WAS `z.enum(['sydney','wollongong','newcastle'])`, which fixed the three
 * at compile time: PlastaGo could not open the Central Coast without a deploy,
 * and every Mongoose model carried `enum: ZONES` so Mongo would have refused
 * the value even once a screen offered it.
 *
 * A zone is a service area with its own prices — business data, not a type — so
 * zones are documents in the `zones` collection and everything that has a zone
 * REFERENCES one by `_id`. Rate cards made the same move already; see
 * `RateCardIdSchema` below for the reasoning at length.
 *
 * ⚠️ Why an ObjectId here and a slug on a rate card. A rate card id is picked by
 * hand and appears in config (`DEFAULT_RATE_CARD_ID`), so it earns a readable
 * key. A zone is pure relational data — five collections point at it and
 * nothing names one in code — so it takes the ordinary Mongo key. The two
 * conventions are a deliberate split, not drift: do not "tidy" one to match.
 *
 * ⚠️ This schema parses RESPONSES on both sides. An enum here meant a zone an
 * administrator added would fail `safeParse` and blank the screen that was meant
 * to show it. That is the single reason this change could not be server-only.
 *
 * ⚠️ Consequence: a zone's name is NO LONGER derivable from its id. Read it off
 * the record — `ZoneSummary.label`, `Place.zoneLabel`, `GET /lookups/zones` —
 * never a lookup table. `SEEDED_ZONE_LABELS` below is for the seed script alone.
 */
export const ZoneSchema = ObjectIdSchema.meta({ id: 'Zone' });
export type Zone = z.infer<typeof ZoneSchema>;

/**
 * The zones the seed installs, by slug.
 *
 * ⚠️ NOT the set of zones that exist — an administrator adds more at runtime and
 * nothing may assume this list is complete. It exists so `seed-settings` has
 * something to write, and so tests have a stable name to reach for.
 */
export const SEEDED_ZONES = ['sydney', 'wollongong', 'newcastle'] as const;
export type SeededZoneSlug = (typeof SEEDED_ZONES)[number];

export const SEEDED_ZONE_LABELS: Record<SeededZoneSlug, string> = {
  sydney: 'Sydney',
  wollongong: 'Wollongong',
  newcastle: 'Newcastle',
};

/**
 * A zone's slug — its human handle, and never a foreign key.
 *
 * Stable across reseeds, readable in a log line or a Mongo shell, and what the
 * settings screen shows under the editable name. Joins use `_id`; nothing joins
 * on this.
 */
export const ZoneSlugSchema = z
  .string()
  .trim()
  .min(1, 'A zone needs a slug')
  .max(40, 'Keep the slug short')
  .regex(/^[a-z0-9][a-z0-9-]*$/, 'Lowercase letters, digits and hyphens only')
  .meta({ id: 'ZoneSlug' });

/**
 * One resolved place — a suburb with everything derived from it.
 *
 * ── Why this exists ───────────────────────────────────────────────────────
 * Matt, 7:25: *"as you're typing in an address, it will tell you the suburbs
 * that address could be in and you can just click the suburb and it will paste
 * in the suburb, state, postcode."*
 *
 * That is the visible half. The load-bearing half is that a job cannot be
 * priced or plotted without a `zone` and a coordinate, and until now both came
 * off the site record. With sites gone (Matt, 0:29) the picker is where they
 * come from instead — one click supplies the suburb, the postcode, the zone
 * that decides the rate, and the pin the dispatch map draws.
 *
 * ⚠️ `zone` is not cosmetic. Every zone carries its own service charge and its
 * own rate per m² (M6.3). A wrongly-zoned job is a wrongly-priced
 * invoice, and nobody notices until the customer does — which is why the zone
 * is *resolved from a chosen place* rather than typed or guessed from free text.
 *
 * ── Two backends, one shape ───────────────────────────────────────────────
 * Today this resolves against a table of the suburbs PlastaGo actually services.
 * With a billed Google key it resolves against Places Autocomplete instead. The
 * shape does not change, so neither do any of the call sites.
 */
export const PlaceSchema = z
  .object({
    /**
     * The place's own `_id`.
     *
     * ⚠️ Was a slug of the suburb alone, which collides: suburb names repeat
     * across postcodes, so "Richmond" could only ever be one of them. The row
     * is identified by `{suburb, postcode}` and keyed by an ObjectId.
     */
    id: ObjectIdSchema,
    suburb: NonEmptyStringSchema,
    postcode: NonEmptyStringSchema,
    state: NonEmptyStringSchema,
    /** Decides the rate — a reference into `zones`. See the warning above. */
    zoneId: ZoneSchema,
    /**
     * The zone's name, resolved server-side.
     *
     * Carried on the place so the picker can say "Wollongong" without holding a
     * zone map of its own — and so the customer portal, which is not allowed to
     * read the zone register, can still name the zone it is booking into.
     */
    zoneLabel: NonEmptyStringSchema,
    latitude: z.number(),
    longitude: z.number(),
    /** What the picker shows — "Kellyville NSW 2155". */
    label: NonEmptyStringSchema,
    /**
     * Taken off the picker, but not deleted.
     *
     * ⚠️ Always `false` on anything the type-ahead returns — that read excludes
     * archived rows by design. It is here for the SUBURBS ADMIN screen, which
     * lists both and has to tell them apart: without it the screen would offer
     * "restore" on a row that was never retired, and show a retired row exactly
     * like a live one.
     */
    archived: z.boolean(),
    /**
     * Added by the system from a booking's address (Matt, 7 Dec), not by the
     * office: an unlisted NSW suburb books as out of area under the nearest
     * zone. The Suburbs screen tags it so somebody checks it; an office save
     * of the suburb clears it.
     */
    addedFromBooking: z.boolean().default(false),
  })
  .meta({ id: 'Place' });

export type Place = z.infer<typeof PlaceSchema>;

/**
 * One zone's suburbs, a page at a time (20 Nov) — the Zones & suburbs screen.
 * `GET /places/all` still returns every suburb at once for anything else.
 *
 * `status`: `active` is what the booking picker offers; `off` is what was taken
 * off it but kept because jobs stand behind it.
 */
export const PLACE_PAGE_SIZE = 50;

export const PlacePageQuerySchema = z
  .object({
    zoneId: ZoneSchema.optional(),
    q: z.string().trim().max(80).optional(),
    status: z.enum(['active', 'off']).default('active'),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(PLACE_PAGE_SIZE),
  })
  .meta({ id: 'PlacePageQuery' });

export type PlacePageQuery = z.infer<typeof PlacePageQuerySchema>;

export const PlacePageSchema = z
  .object({
    data: z.array(PlaceSchema),
    meta: z.object({
      page: z.number().int(),
      pageSize: z.number().int(),
      total: z.number().int(),
      totalPages: z.number().int(),
    }),
  })
  .meta({ id: 'PlacePage' });

export type PlacePage = z.infer<typeof PlacePageSchema>;

/**
 * Street address suggestions while typing (Matt, 2 Nov: "Address Auto Complete").
 *
 * A HELPER on the street address box, never a gate: a street in a new estate
 * is often younger than Google's data, so whatever is typed is still accepted.
 * The suburb — which carries the zone, and the zone the price — is still a
 * serviced `Place`; picking an address only chooses it for you.
 */
export const AddressSuggestionSchema = z
  .object({
    /** Google's id for the suggestion, handed back to look the address up. Never stored. */
    id: z.string().min(1),
    /** "46 Allambie Circuit" */
    mainText: z.string(),
    /** "Kellyville NSW, Australia" */
    secondaryText: z.string(),
  })
  .meta({ id: 'AddressSuggestion' });

export type AddressSuggestion = z.infer<typeof AddressSuggestionSchema>;

export const AddressSuggestionsSchema = z
  .object({
    /**
     * False when no address service is configured. The box is then plain text,
     * and stops asking for the rest of the visit.
     */
    available: z.boolean(),
    suggestions: z.array(AddressSuggestionSchema),
  })
  .meta({ id: 'AddressSuggestions' });

export type AddressSuggestions = z.infer<typeof AddressSuggestionsSchema>;

/** A picked suggestion, broken into what the booking form holds. */
export const AddressDetailsSchema = z
  .object({
    /** "46 Allambie Circuit", or "3/12 Smith Street" for a unit. */
    addressLine: z.string(),
    suburb: z.string(),
    postcode: z.string(),
    state: z.string(),
    /**
     * The serviced suburb the address is in. Null when PlastaGo does not
     * service it (or has stopped) — the form says so rather than guessing.
     */
    place: PlaceSchema.nullable(),
    /**
     * The address lies outside every zone's circle (Matt, 7 Dec) — a straight-
     * line check, no road distance. What a site supervisor, who sees no price,
     * is told instead of the estimate's out-of-area line.
     */
    outOfArea: z.boolean().default(false),
    /**
     * Where the address is (Matt, 16 Nov) — a zone pin can be dropped by
     * typing an address. Null when Google gave no point. The booking forms do
     * not use it: a job is still geocoded after it is booked.
     */
    latitude: z.number().min(-90).max(90).nullable().default(null),
    longitude: z.number().min(-180).max(180).nullable().default(null),
  })
  .meta({ id: 'AddressDetails' });

export type AddressDetails = z.infer<typeof AddressDetailsSchema>;

/**
 * A suburb as an administrator types it (M6.3).
 *
 * The label is not here: it is built from the other fields on the way in, so two
 * rows cannot disagree about how a suburb reads.
 */
export const PlaceWriteSchema = z
  .object({
    suburb: z
      .string()
      .trim()
      .min(1, 'Name the suburb')
      .max(80, 'Keep the suburb under 80 characters'),
    postcode: z
      .string()
      .trim()
      .regex(/^\d{4}$/, 'Four digits, e.g. 2155'),
    state: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{2,3}$/, 'A state code — NSW, VIC, QLD'),
    /** Checked against the zones that exist, in the service. Mongo will not. */
    zoneId: ZoneSchema,
    /*
     * ── OPTIONAL, because an administrator does not know a coordinate ──────
     * The pin is still REQUIRED on the stored row — it is what puts a job on
     * the dispatch map and what a geocoded street address is sanity-checked
     * against. It is simply not something a human should be typing: omit both
     * and the service geocodes the suburb and fills them in (I3).
     *
     * They stay accepted because geocoding can answer "no" — Google has never
     * heard of a brand-new estate, or the key is not configured — and a suburb
     * that cannot be added at all is a worse outcome than one typed by hand.
     *
     * ⚠️ Bounded to Australia, not to the globe.
     *
     * `latitude: 33.7118` instead of `-33.7118` is one keystroke and it is a
     * valid coordinate — in Lebanon. The dispatch map would draw the day's run
     * across the Mediterranean and the only symptom would be an allocator
     * saying the board looked strange. Generous enough for every state, tight
     * enough to catch a dropped minus sign.
     */
    latitude: z
      .number()
      .min(-44, 'That latitude is not in Australia — check the sign')
      .max(-9, 'That latitude is not in Australia — check the sign')
      .optional(),
    longitude: z
      .number()
      .min(112, 'That longitude is not in Australia')
      .max(154, 'That longitude is not in Australia')
      .optional(),
  })
  /*
   * Both or neither. Half a pin is not a location, and the half that arrived
   * would otherwise be silently dropped in favour of a geocode — leaving
   * somebody who corrected one number wondering why nothing moved.
   */
  .refine((place) => (place.latitude === undefined) === (place.longitude === undefined), {
    path: ['longitude'],
    message: 'Give both the latitude and the longitude, or neither',
  })
  .meta({ id: 'PlaceWrite' });

export type PlaceWrite = z.infer<typeof PlaceWriteSchema>;

/**
 * A suburb whose pin has been resolved — what actually reaches the database.
 *
 * The service turns a `PlaceWrite` into one of these by geocoding when the
 * coordinates were left out, so nothing below it has to consider the absent
 * case. See `place.service.ts`.
 */
export type LocatedPlaceWrite = PlaceWrite & { latitude: number; longitude: number };

/**
 * M2.3 / M4.3 — what the CUSTOMER is shown: m² only, or m² and kg.
 *
 * m² and kg are two different quantities, not two units: m² is the board
 * installed (and what gets priced), kg is the waste actually recovered.
 *
 * Since 7 Dec every bagged job is weighed whatever this says — Matt: "Bag
 * weights should be recorded on all jobs for our own data. If the customer
 * does not need the data, then they won't receive it." So `area-only` now
 * means the customer is not shown kg (except on a job charged per kg), not
 * that none is recorded. The name and values stay, for stored accounts and
 * older clients.
 */
export const CAPTURE_MODES = ['area-only', 'area-and-weight'] as const;
export const CaptureModeSchema = z.enum(CAPTURE_MODES).meta({ id: 'CaptureMode' });
export type CaptureMode = z.infer<typeof CaptureModeSchema>;

export const CAPTURE_MODE_LABELS: Record<CaptureMode, string> = {
  'area-only': 'm² only',
  'area-and-weight': 'm² and kg',
};

/** M2.10 — PO enforcement is per account. */
export const PO_POLICIES = ['not-required', 'required-before-invoice'] as const;
export const PoPolicySchema = z.enum(PO_POLICIES).meta({ id: 'PoPolicy' });
export type PoPolicy = z.infer<typeof PoPolicySchema>;

export const PO_POLICY_LABELS: Record<PoPolicy, string> = {
  'not-required': 'Not required',
  'required-before-invoice': 'Required before invoicing',
};

/**
 * M6.1 — resolution order is named card → default.
 *
 * ── A Mongo id, like every other reference (5 Nov) ─────────────────────────
 * It was a typed slug (`tier-1`, `clarendon-domaine`) made from the card's name,
 * and accounts, zone rates and jobs linked to the card by that text. Now the
 * card has an ordinary ObjectId and everything points at THAT; the name is just
 * `label`. `migrateRateCardIds` converted every stored slug.
 *
 * The card the old code named as `'default'` is marked `isDefault` on its record
 * instead — nothing names a card in code any more.
 *
 * ⚠️ A card's human name is not derivable from its id. Read `label` off the
 * record — `RateCardSummary.label`, `AccountListItem`'s `rateCardLabel`.
 */
export const RateCardIdSchema = ObjectIdSchema.meta({ id: 'RateCardId' });
export type RateCardId = z.infer<typeof RateCardIdSchema>;

/**
 * The seed's KEY for the fallback card — not an id. The real default card is
 * whichever record has `isDefault: true`; the seed marks the card with this key.
 */
export const DEFAULT_RATE_CARD_SEED_KEY = 'default';

/**
 * The cards the seed installs, by seed key. NOT ids, and NOT the set of cards
 * that exist — an administrator adds more at runtime. It exists so
 * `seed-settings` has something to write and seeds can say which card they mean.
 */
export const SEEDED_RATE_CARDS = [
  'clarendon-domaine',
  'wisdom',
  'tier-1',
  'tier-2',
  'tier-3',
  'tier-4',
  DEFAULT_RATE_CARD_SEED_KEY,
] as const;
export type SeededRateCardKey = (typeof SEEDED_RATE_CARDS)[number];

export const SEEDED_RATE_CARD_LABELS: Record<(typeof SEEDED_RATE_CARDS)[number], string> = {
  'clarendon-domaine': 'Clarendon & Domaine',
  wisdom: 'Wisdom Properties Group',
  'tier-1': 'Tier 1',
  'tier-2': 'Tier 2',
  'tier-3': 'Tier 3',
  'tier-4': 'Tier 4',
  default: 'Default Customer Rates',
};

export const ACCOUNT_STATUSES = ['active', 'inactive'] as const;
export const AccountStatusSchema = z.enum(ACCOUNT_STATUSES).meta({ id: 'AccountStatus' });
export type AccountStatus = z.infer<typeof AccountStatusSchema>;

/*
 * ── Terms and conditions: REMOVED, deliberately ───────────────────────────
 *
 * `OnboardingState`, `ONBOARDING_STATE_LABELS` and `TermsAcceptance` used to
 * live here. An account sat in `awaiting-terms` until its administrator ticked
 * a terms box in the portal, and the portal refused them every screen until
 * they did.
 *
 * It was removed on the client's instruction. The feature never appeared in the
 * written scope (`08-MVP-20-DAY-SCOPE.md` §A.4 lists the account, rate card, PO
 * policy, capture configuration, payment terms, brand, contacts and the
 * invitation — and no terms), and it was costing more than it earned: a
 * conversion sent without an invitation left the customer locked out of a screen
 * nobody had told them about.
 *
 * ⚠️ What SURVIVED is the part that was doing real work — the customer still
 * completes their own company details (address, ABN, certificate email), because
 * they are the authority on those and the office is not. See
 * `AccountOnboardingSchema` in `portal.ts`. What is gone is the tick, the named
 * signatory, and the gate.
 *
 * Do not re-add without the client asking for it.
 */

/**
 * The two kinds of customer, which behave differently at almost every step.
 *
 * Matt, 21:55: *"the builders would have site supervisors… we receive the POs
 * which lists the site supervisor. But plasterer contractors, **it should be a
 * second journey**. They probably don't need it at all. They could just have one
 * login where they could create pickups."*
 *
 * ── What actually differs ─────────────────────────────────────────────────
 *
 *   | | `builder` (Domain, Clarendon) | `contractor` (iPlast, Southgate) |
 *   |—|—|—|
 *   | Purchase orders | Always, months ahead | Never (22:53) |
 *   | Site supervisors | Yes — named on the PO | Hidden (20:09) |
 *   | Booking form | Short: area and bags come off the PO (25:19) | Full: they type everything |
 *   | Sites | Pre-loaded from POs | Typed at booking (22:44) |
 *
 * This is one field rather than a set of independent toggles because the two
 * journeys move together. A contractor with site supervisors switched on but no
 * PO flow is not a customer PlastaGo has; it is a half-configured account that
 * would take a support call to explain.
 */
export const ACCOUNT_TYPES = ['builder', 'contractor'] as const;
export const AccountTypeSchema = z.enum(ACCOUNT_TYPES).meta({ id: 'AccountType' });
export type AccountType = z.infer<typeof AccountTypeSchema>;

export const ACCOUNT_TYPE_LABELS: Record<AccountType, string> = {
  builder: 'Builder',
  contractor: 'Contractor',
};

/**
 * What each type means, in the office's own words. Shown next to the choice —
 * the labels alone do not tell a new starter which one to pick.
 */
export const ACCOUNT_TYPE_DESCRIPTIONS: Record<AccountType, string> = {
  builder: 'Sends purchase orders and call-ups. Has site supervisors who book their own pickups.',
  contractor: 'No purchase orders. One login, books pickups by filling in the form.',
};

/** Site supervisors are a builder-only concept — see `AccountTypeSchema`. */
export function hasSiteSupervisors(type: AccountType): boolean {
  return type === 'builder';
}

/**
 * True when this customer sends purchase orders.
 *
 * Drives whether the booking form asks for area and bags at all: for a builder
 * those figures come off the PO and asking would invite a contradiction
 * (Matt, 25:19). For a contractor the form IS the authorisation (22:53).
 */
export function sendsPurchaseOrders(type: AccountType): boolean {
  return type === 'builder';
}

/**
 * The kind a contact was STORED as (M8.4). Only the database still knows it.
 *
 * ⚠️ Since 8 Dec nothing is routed by it: what a contact receives is the two
 * ticks on `ContactSchema`. A contact stored before then, with no ticks, reads
 * as "accounts" → Invoices and "site" → Pickup emails, so older customers keep
 * working without a migration. "sustainability" still feeds the certificate
 * fallback (`resolveCertificateEmails`).
 */
export const CONTACT_ROLES = ['site', 'accounts', 'sustainability'] as const;
export const ContactRoleSchema = z.enum(CONTACT_ROLES).meta({ id: 'ContactRole' });
export type ContactRole = z.infer<typeof ContactRoleSchema>;

/** Most contacts one customer can hold — a sanity bound, not a business rule. */
export const CONTACTS_PER_ACCOUNT_MAX = 20;

/**
 * A person at a customer, and which emails they get (Matt, 7 Dec: *"invoices
 * to accounts contacts, pickup emails to site contacts, with editable
 * recipients"*).
 *
 * Ticks, not one role per person: at a small builder the same person pays the
 * invoices and runs the site, and at a large one three people want invoices.
 */
export const ContactSchema = z
  .object({
    id: ObjectIdSchema,
    name: NonEmptyStringSchema,
    email: z.email().nullable(),
    mobile: z.string().nullable(),
    /** Emailed every invoice for this customer. */
    receivesInvoices: z.boolean(),
    /**
     * Emailed a copy of every pickup email — booked, on the way, completed,
     * moved, cancelled, futile and the extra-charge emails — on top of the
     * site contact typed on the job.
     */
    receivesPickupEmails: z.boolean(),
    /**
     * M8.4 — the customer's own switches, set in the portal. They decide HOW a
     * contact is reached; the ticks above decide WHAT they get.
     */
    notifyBySms: z.boolean(),
    notifyByEmail: z.boolean(),
  })
  .meta({ id: 'Contact' });

const CONTACT_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Add or edit a contact on the office's Contacts tab (8 Dec).
 *
 * Email and mobile are each optional, but a contact needs one of them, and
 * both ticks need an email: invoices and pickup copies are emails.
 */
export const ContactDraftSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Enter the contact’s name')
      .max(80, 'Keep the name under 80 characters'),
    email: z
      .string()
      .trim()
      .max(160, 'Keep the email under 160 characters')
      .refine(
        (value) => value === '' || CONTACT_EMAIL_PATTERN.test(value),
        'Enter a valid email address, or leave it blank',
      ),
    mobile: z
      .string()
      .trim()
      .max(20, 'A mobile number is at most 20 characters')
      .refine(
        (value) => value === '' || /^0\d{9}$/.test(normaliseMobile(value)),
        'Enter a 10-digit Australian number, e.g. 0412 345 678',
      ),
    receivesInvoices: z.boolean(),
    receivesPickupEmails: z.boolean(),
  })
  .superRefine((draft, ctx) => {
    if (draft.email === '' && draft.mobile === '') {
      ctx.addIssue({ code: 'custom', path: ['email'], message: 'Add an email or a mobile' });
      return;
    }
    if (draft.email === '' && (draft.receivesInvoices || draft.receivesPickupEmails)) {
      ctx.addIssue({
        code: 'custom',
        path: ['email'],
        message: 'Add an email — invoices and pickup emails are sent by email',
      });
    }
  })
  .meta({ id: 'ContactDraft' });

export type ContactDraft = z.infer<typeof ContactDraftSchema>;
/** What the contact form holds before it is parsed. */
export type ContactDraftInput = z.input<typeof ContactDraftSchema>;

/** Row shape for the accounts grid — enough to filter and scan, no more. */
export const AccountListItemSchema = z
  .object({
    id: ObjectIdSchema,
    code: NonEmptyStringSchema,
    name: NonEmptyStringSchema,
    brandId: BrandIdSchema,
    rateCardId: RateCardIdSchema,
    /** Builder or contractor — see `AccountTypeSchema`. Drives both journeys. */
    accountType: AccountTypeSchema,
    poPolicy: PoPolicySchema,
    captureMode: CaptureModeSchema,
    status: AccountStatusSchema,
    openJobCount: z.number().int().nonnegative(),
    lastJobAt: IsoDateTimeSchema.nullable(),
    /**
     * Where the customer stands with Xero (27 Nov) — see `XeroLinkStateSchema`.
     * Null for a customer-role caller: which Xero contact a builder is billed
     * to is the office's business.
     */
    xeroLink: XeroLinkStateSchema.nullable(),
  })
  .meta({ id: 'AccountListItem' });

/** The most addresses one customer's certificates are emailed to (Matt, 2 Nov: "several"). */
export const CERTIFICATE_EMAILS_MAX = 5;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * `"esg@builder.com.au, pm@builder.com.au"` or an array → a clean list:
 * lowercased, de-duplicated, blanks dropped. Commas, semicolons (Outlook's
 * separator) and spaces all separate, so a pasted list just works.
 */
export function parseEmailList(value: string | readonly string[]): string[] {
  const parts = typeof value === 'string' ? value.split(/[\s,;]+/) : value;
  return [...new Set(parts.map((part) => part.trim().toLowerCase()).filter(Boolean))];
}

/**
 * Where a customer's certificates are emailed (Matt, 2 Nov: *"certificate
 * delivery options"* — and to more than one person). Up to five addresses.
 *
 * Takes the TEXT a form's one box holds, or a list from an API client, and
 * always comes out a list — so a form needs no repeating fields and the stored
 * value is a real array, not a string to split. One message, on the field, for
 * the first address that is wrong. Empty is allowed: see `assertCertificateRule`.
 */
export const CertificateEmailsSchema = z
  .union([z.string().max(1000), z.array(z.string().max(160)).max(20)])
  .transform(parseEmailList)
  .superRefine((emails, ctx) => {
    const wrong = emails.find((email) => email.length > 160 || !EMAIL_PATTERN.test(email));
    if (wrong !== undefined) {
      ctx.addIssue({ code: 'custom', message: `“${wrong}” is not a valid email address` });
    }
    if (emails.length > CERTIFICATE_EMAILS_MAX) {
      ctx.addIssue({
        code: 'custom',
        message: `Up to ${String(CERTIFICATE_EMAILS_MAX)} addresses — use a shared mailbox for more`,
      });
    }
  });

/**
 * How a customer who receives certificates gets them (Matt, 2 Nov): emailed
 * when each one is issued, or only in their portal to download.
 */
export const CERTIFICATE_DELIVERIES = ['email', 'portal'] as const;
export const CertificateDeliverySchema = z
  .enum(CERTIFICATE_DELIVERIES)
  .meta({ id: 'CertificateDelivery' });
export type CertificateDelivery = z.infer<typeof CertificateDeliverySchema>;

export const CERTIFICATE_DELIVERY_LABELS: Record<CertificateDelivery, string> = {
  email: 'Email each certificate',
  portal: 'Portal only — they download it',
};

/**
 * The two recycling certificates (Matt, 16 Nov: "There needs to be 2 different
 * types of recycling certificates: m² & kg / kg only"), chosen on each customer
 * (24 Nov — it was on the freight item before). Whatever the customer chose, a
 * certificate covering a pickup with no m² prints kg only: an m² total that
 * leaves out some of the pickups would not be true of the kilograms beside it.
 */
export const CERTIFICATE_TYPES = ['m2-and-kg', 'kg-only'] as const;
export const CertificateTypeSchema = z.enum(CERTIFICATE_TYPES).meta({ id: 'CertificateType' });
export type CertificateType = z.infer<typeof CertificateTypeSchema>;

export const CERTIFICATE_TYPE_LABELS: Record<CertificateType, string> = {
  'm2-and-kg': 'm² and kg',
  'kg-only': 'kg only',
};

/**
 * Creating an account directly, with no lead behind it.
 *
 * ── Why this exists ───────────────────────────────────────────────────────
 * Matt, 6:10: *"we also need the ability to create customer accounts manually
 * without going through the lead and invite process. For the larger builders
 * like Clarendon Homes, they won't go through… we'll just create the account for
 * them and give them the details."*
 *
 * The lead queue exists to stop enquiries being typed straight in as jobs. It
 * was never meant to be the only door into the customer list — and for the
 * builders that matter most it is the wrong door entirely: the relationship was
 * negotiated in a meeting, not captured on a web form, and inventing a lead to
 * close it immediately is paperwork nobody reads.
 *
 * ── Same fields as a conversion, minus the lead ───────────────────────────
 * Deliberately identical to `LeadConversionSchema` in everything an account
 * needs, so the two paths cannot produce different-shaped accounts. If a field
 * belongs on one, it belongs on both.
 */
export const AccountDraftSchema = z
  .object({
    customerCode: z
      .string()
      .trim()
      .regex(/^[A-Z]{3}[0-9]{3}$/, 'Three letters then three digits, e.g. NEW001'),
    legalName: z
      .string()
      .trim()
      .min(1, 'Enter the registered company name')
      .max(120, 'Keep the registered name under 120 characters'),
    abn: AbnSchema,
    accountType: AccountTypeSchema,
    brandId: BrandIdSchema,
    rateCardId: RateCardIdSchema,
    poPolicy: PoPolicySchema,
    captureMode: CaptureModeSchema,
    paymentTermsDays: z
      .number()
      .int()
      .min(0, 'Payment terms cannot be negative')
      .max(90, 'Payment terms are at most 90 days'),
    /** Which zone most of their work is in. Each job is still zoned by its own address. */
    primaryZoneId: ZoneSchema,
    /**
     * Where their invoices go: the customer's first contact, ticked Invoices.
     * More people are added on the customer's Contacts tab.
     */
    accountsContactName: z.string().trim().max(80, 'Keep the contact name under 80 characters'),
    accountsContactEmail: z
      .string()
      .trim()
      .max(160, 'Keep the email under 160 characters')
      .refine(
        (value) => value === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
        'Enter a valid email address, or leave it blank',
      ),
    /**
     * Whether to email them the self-serve onboarding link.
     *
     * Off by default here, and that is the point of this form. Matt's large
     * builders *"won't go through create your own account — we'll just create the
     * account for them"* (6:36), so the office fills it in and the terms are
     * handled by whatever contract already exists.
     */
    sendInvitation: z.boolean(),
    notes: z.string().trim().max(500),
    /**
     * Matt, 21 Oct — whether they receive diversion certificates. Ticking it
     * needs m² + kg and a certificate email; the service says which is missing.
     */
    receivesCertificates: z.boolean().default(false),
    /** Matt, 2 Nov — emailed, or portal only. Needs an address only when emailed. */
    certificateDelivery: CertificateDeliverySchema.default('email'),
    certificateEmails: CertificateEmailsSchema.default([]),
    /** Matt, 16 Nov — what their certificates show: m² and kg, or kg only. */
    certificateType: CertificateTypeSchema.default('m2-and-kg'),
  })
  .meta({ id: 'AccountDraft' });

export type AccountDraft = z.infer<typeof AccountDraftSchema>;

export const AccountSchema = AccountListItemSchema.extend({
  /**
   * M7.5 — which invoice template this account's invoices print on.
   *
   * Null means "follow the brand", resolved when the PDF is rendered rather
   * than stamped here: a new account should look right without anybody
   * choosing, and changing the brand's default should carry those accounts
   * with it.
   *
   * ⚠️ Resolved at render time, then FROZEN onto the invoice. Reassigning an
   * account changes the next invoice, never one already sent.
   *
   * REFERENCE → `invoicetemplates._id` (a Mongo id since 5 Nov; it was a slug).
   */
  invoiceTemplateId: ObjectIdSchema.nullable(),
  /**
   * M4.8b — this builder requires a Site Risk Assessment before a driver starts.
   *
   * Lives on the ACCOUNT because it is a contractual term of theirs, not
   * something PlastaGo decides per job. Individual sites can still differ —
   * see `riskAssessmentOverride` on `Site`.
   *
   * ⚠️ Scope §Q36 is still open on whether this is ultimately per-account or
   * per-site. Modelling it as "account default + site override" answers both
   * readings without forcing the decision now, and without a migration later.
   */
  riskAssessmentRequired: z.boolean(),
  /**
   * Matt, 7 Dec: drivers need a site induction for this customer's jobs — a
   * CUSTOMER option, no longer ticked per booking. Copied onto each job at
   * booking (`Job.inductionRequired`, which the driver and dispatch board read)
   * and, like the risk assessment, carried onto open jobs when it changes.
   * Shown as a badge only — nothing stops a driver starting.
   */
  inductionRequired: z.boolean().default(false),
  /**
   * Where this customer's diversion certificates are emailed.
   *
   * ── Three documents, three departments ────────────────────────────────
   * Matt, 31:04: *"invoices get sent off to the accounts department. Site photos
   * and site issues get sent to the site supervisor. And I need a section in
   * customers where we could say that **certificates are sent to this specific
   * email address**"* — which for most of his builders is a compliance or ESG
   * team that has nothing to do with either of the other two.
   *
   * A field rather than a fourth `Contact` row because it is a destination, not
   * a person: it is routinely a shared mailbox (esg@builder.com.au), and it must
   * survive whoever currently reads it moving on.
   *
   * Several since 2 Nov (Matt: certificate delivery options). Empty falls back
   * to the sustainability contact — a certificate that goes to the wrong
   * internal team is recoverable, one that goes nowhere is not.
   */
  certificateEmails: z.array(z.string()),
  /**
   * Matt, 21 Oct: certificates go *"only to certain customers"*. Ticked, one is
   * issued at tip-off; not ticked, none is, nothing is sent and the portal
   * hides the Certificates tab.
   */
  receivesCertificates: z.boolean().default(false),
  /**
   * Matt, 2 Nov — how a certificate customer gets theirs: emailed to
   * `certificateEmails` as each is issued, or only in the portal.
   */
  certificateDelivery: CertificateDeliverySchema.default('email'),
  /**
   * Matt, 16 Nov — what this customer's certificates show: m² and kg, or kg
   * only. A certificate covering a pickup with no m² prints kg only either way.
   */
  certificateType: CertificateTypeSchema.default('m2-and-kg'),
  /**
   * Matt, 21 Oct — the onboarding tick when the account was opened. On: their
   * administrator completes the details, the director's guarantee and signs the
   * terms on first sign-in. Off: already covered by a signed contract.
   */
  termsRequired: z.boolean().default(false),
  /** Their latest signing, or null. See `TermsSignatureSummarySchema`. */
  termsSignature: TermsSignatureSummarySchema.nullable().default(null),
  /** Asked to sign and has not signed the current version yet. */
  termsPending: z.boolean().default(false),
  abn: z.string(),
  /**
   * The registered details the CUSTOMER supplies about themselves.
   *
   * ⚠️ These were written by the portal onboarding form and then returned by no
   * endpoint at all — stored, and invisible to the office that needed them. A
   * customer's own address being unreadable by the people who invoice them is
   * not a display preference; it is the record being kept somewhere nobody can
   * look. They are on the detail, not the list: a grid row is scanned, and an
   * address is read once.
   *
   * Null where the customer has not completed their details and the office has
   * not typed them in.
   */
  tradingName: z.string().nullable(),
  addressLine: z.string().nullable(),
  suburb: z.string().nullable(),
  postcode: z.string().nullable(),
  /**
   * When the customer last completed their own details, if ever.
   *
   * Replaces the onboarding state flag. It says the same useful thing — "have
   * they filled this in?" — without the legal meaning the terms gate carried,
   * and it is a date rather than a state because "when" is the question the
   * office actually asks about a detail that looks stale.
   */
  detailsCompletedAt: IsoDateTimeSchema.nullable(),
  paymentTermsDays: z.number().int().positive(),
  primaryZoneId: ZoneSchema,
  /** Resolved server-side — a screen showing an account must not have to hold a zone map. */
  primaryZoneLabel: NonEmptyStringSchema,
  contacts: z.array(ContactSchema),
  /** M5.6 / F46 — preferred windows and blackout times per account. */
  preferredPickupWindow: z.string().nullable(),
  notes: z.string(),
  createdAt: IsoDateTimeSchema,
}).meta({ id: 'Account' });

/**
 * What the office may correct on an existing account.
 *
 * ── Why this exists ───────────────────────────────────────────────────────
 * Until now an account could be CREATED and then never edited. The only two
 * things the API would change afterwards were the risk-assessment switch and
 * builder ↔ contractor — so a misspelt company name, a wrong ABN, a changed
 * registered address or a mistyped accounts email were permanent. Worse, half
 * of those fields could only ever be set by the customer, on a portal form the
 * office could not see, which left the people who raise the invoices unable to
 * fix the details the invoice is printed from.
 *
 * ⚠️ Nothing here is a COMMERCIAL term. The rate card, the payment terms, the
 * PO policy and the capture mode are absent on purpose: those are a negotiated
 * position, they re-price every invoice on the account, and they belong to a
 * deliberate act with its own endpoint — not to a general "edit details" form
 * somebody opens to fix a typo in a suburb.
 */
export const AccountUpdateSchema = z
  .object({
    legalName: z
      .string()
      .trim()
      .min(1, 'Enter the registered company name')
      .max(120, 'Keep the registered name under 120 characters'),
    /** Blank is a real answer — most builders trade under their legal name. */
    tradingName: z.string().trim().max(120, 'Keep the trading name under 120 characters'),
    abn: AbnSchema,
    /*
     * The registered address, optional as a whole.
     *
     * An account opened by the office for a builder whose terms were signed in a
     * meeting frequently has no address on file for weeks, and refusing to save
     * a corrected COMPANY NAME because the suburb is blank would make this form
     * unusable for the case it was built for.
     */
    addressLine: z.string().trim().max(160, 'Keep the address under 160 characters'),
    suburb: z.string().trim().max(80, 'Keep the suburb under 80 characters'),
    postcode: z
      .string()
      .trim()
      .refine((value) => value === '' || /^\d{4}$/.test(value), 'Four digits, or leave it blank'),
    /*
     * No contact fields since 8 Dec: a customer can have several contacts, and
     * the Contacts tab (`ContactDraftSchema`) is the one place they are edited.
     * An older client that still sends `accountsContactName` has it ignored.
     */
    /**
     * Where diversion certificates go — often a different team from accounts.
     *
     * Matt, 31:04: *"invoices get sent off to the accounts department… and I
     * need a section in customers where we could say that certificates are sent
     * to this specific email address."* Several since 2 Nov. Empty falls back
     * to the sustainability contact.
     */
    certificateEmails: CertificateEmailsSchema,
    /** Matt, 21 Oct. Left out keeps the current setting, for older clients. */
    receivesCertificates: z.boolean().optional(),
    /** Matt, 2 Nov. Left out keeps the current setting, for older clients. */
    certificateDelivery: CertificateDeliverySchema.optional(),
    /** Matt, 16 Nov. Left out keeps the current setting, for older clients. */
    certificateType: CertificateTypeSchema.optional(),
    notes: z.string().trim().max(500),
  })
  .meta({ id: 'AccountUpdate' });

export type AccountUpdate = z.infer<typeof AccountUpdateSchema>;
/** What the edit form holds — the certificate addresses are one typed box until parsed. */
export type AccountUpdateInput = z.input<typeof AccountUpdateSchema>;

/**
 * The commercial terms, changed on their own route.
 *
 * Matt, 21 Oct: *"there's currently no way to change the rate card that
 * they're on… commercial terms, the rate card, payment terms, all of that."*
 * Kept apart from `AccountUpdate` on purpose — these re-price work, so they are
 * a deliberate act with its own confirmation rather than a typo fix.
 */
export const AccountCommercialTermsSchema = z
  .object({
    rateCardId: RateCardIdSchema,
    paymentTermsDays: z
      .number({ error: 'Enter the payment terms in days' })
      .int('Whole days only')
      .min(0, 'Payment terms cannot be negative')
      .max(90, 'Payment terms are at most 90 days'),
    poPolicy: PoPolicySchema,
    captureMode: CaptureModeSchema,
    /**
     * Re-price their open, not-invoiced jobs on the new rate card too.
     *
     * Off by default: a job keeps the price it was booked at unless the office
     * opts in here. Nothing already on an invoice ever moves.
     */
    repriceOpenJobs: z.boolean().default(false),
  })
  .meta({ id: 'AccountCommercialTerms' });

/** What a commercial-terms change would touch, shown before it is saved. */
export const CommercialTermsImpactSchema = z
  .object({
    /** Open jobs with no invoice — the ones "Update their price too" would re-price. */
    openJobs: z.number().int().nonnegative(),
    /** Invoices held for a PO, released if the PO requirement is switched off. */
    awaitingPoInvoices: z.number().int().nonnegative(),
  })
  .meta({ id: 'CommercialTermsImpact' });

export const CommercialTermsResultSchema = z
  .object({
    account: AccountSchema,
    repricedJobs: z.number().int().nonnegative(),
    /** Jobs the new card could not price — they keep their booked price. */
    notRepriced: z.array(z.object({ jobNumber: z.number().int(), reason: z.string() })),
    releasedInvoices: z.number().int().nonnegative(),
  })
  .meta({ id: 'CommercialTermsResult' });

export type AccountCommercialTerms = z.infer<typeof AccountCommercialTermsSchema>;
export type AccountCommercialTermsDraft = z.input<typeof AccountCommercialTermsSchema>;
export type CommercialTermsImpact = z.infer<typeof CommercialTermsImpactSchema>;
export type CommercialTermsResult = z.infer<typeof CommercialTermsResultSchema>;

/**
 * M7.5 — which invoice template this account's invoices are drawn with.
 *
 * ── Why null is a first-class value, not "unset" ──────────────────────────
 * Null means *follow the brand*, and it is the right answer for almost every
 * account: a new customer should look correct without anybody choosing, and
 * changing the brand's template should carry those accounts with it. Only a
 * customer who needs something different from the rest gets an explicit one.
 *
 * ⚠️ Resolved when the PDF is rendered and then FROZEN onto the invoice, so
 * reassigning an account changes its next invoice and never one already sent.
 */
export const AccountInvoiceTemplateBodySchema = z
  .object({ invoiceTemplateId: ObjectIdSchema.nullable() })
  .meta({ id: 'AccountInvoiceTemplateBody' });

export type AccountInvoiceTemplateBody = z.infer<typeof AccountInvoiceTemplateBodySchema>;

export type Contact = z.infer<typeof ContactSchema>;
export type AccountListItem = z.infer<typeof AccountListItemSchema>;
export type Account = z.infer<typeof AccountSchema>;
