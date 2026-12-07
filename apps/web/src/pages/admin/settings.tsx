import {
  INVOICE_LAYOUT_DESCRIPTIONS,
  INVOICE_LAYOUT_LABELS,
  INVOICE_LAYOUTS,
  ROLE_LABELS,
  ROLES,
  type DriverListName,
  type InvoiceLayout,
  type InvoiceTemplate,
  type InvoiceTemplateWrite,
  type InvoicingSettings,
  type Settings,
} from '@plastago/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ConfirmDialog,
  Dialog,
  ErrorState,
  Field,
  Input,
  Select,
  Skeleton,
  Spinner,
  Switch,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTrigger,
  useToast,
} from '@plastago/ui';
import {
  ChevronDownIcon,
  EyeIcon,
  PenLineIcon,
  PlusIcon,
  Trash2Icon,
  UploadIcon,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { PageHeader } from '@/components/page-header';
import { UnsavedBar } from '@/components/unsaved-bar';
import { CAPABILITY_GROUPS, ROLE_CAPABILITIES, can } from '@/features/auth/permissions';
import { BrandsSection } from '@/features/brands/components/brands-section';
import { useActiveBrands, useBrandLookup } from '@/features/brands/queries';
import {
  usePreviewTemplate,
  useRemoveCertificateSignature,
  useUploadCertificateSignature,
  useCreateInvoiceTemplate,
  useDeleteInvoiceTemplate,
  useSaveInvoicingSettings,
  useSettings,
  useUpdateInvoiceTemplate,
  useActiveOptionCounts,
} from '@/features/settings/queries';
import { EmailTemplatesSection } from '@/features/email-templates/components/email-templates-section';
import { SmsTemplatesSection } from '@/features/sms-templates/components/sms-templates-section';
import { BookingConfirmationsSection } from '@/features/booking-confirmations/components/booking-confirmations-section';
import { FreightItemsSection } from '@/features/freight-items/components/freight-items-section';
import { ZonesAndSuburbs } from '@/features/zones/components/zones-and-suburbs';
import { PricingSetup } from '@/features/settings/components/pricing-setup';
import { AdditionalChargesSection } from '@/features/settings/components/additional-charges-section';
import { RateCardsSection } from '@/features/rate-cards/components/rate-cards-section';
import { TermsLibraryCard } from '@/features/terms/components/terms-library-card';
import { DriverListsCard } from '@/features/settings/components/driver-lists-card';
import { InvoiceSendingCard } from '@/features/settings/components/invoice-sending-card';
import { describeError } from '@/lib/error-message';
import { useUnsavedChanges } from '@/lib/use-unsaved-changes';

const TABS = [
  'roles',
  'pricing',
  'brands',
  'invoicing',
  'emails',
  'sms',
  'booking-form',
  'terms',
  'driver-lists',
] as const;
type TabKey = (typeof TABS)[number];

/** The tab shown when the URL carries no `?tab=`, and the one it omits. */
const DEFAULT_TAB: TabKey = 'roles';

/*
 * The sub-tabs inside Pricing and Invoicing, in the order they are offered.
 *
 * ── Why these tabs exist ───────────────────────────────────────────────────
 * Each of those two panels was one long scroll: Pricing stacked the zone
 * register, the rate cards and the additional services; Invoicing stacked five
 * cards. Every one of them is a place an administrator arrives at deliberately,
 * so every visit began by scrolling past the other four — and the two halves of
 * a single decision (a zone, and the suburbs that fall in it) were furthest
 * apart of all.
 *
 * The FIRST entry of each list is that tab's default, and it is the value the
 * URL omits.
 */
/*
 * Zones and suburbs are one section since 20 Nov. An old `?section=suburbs`
 * link falls back to Zones & suburbs (the first), and its `zoneId` still
 * picks the zone.
 */
const PRICING_SECTIONS = ['zones', 'freight-items', 'cards', 'services'] as const;
/*
 * "Your business" and "Payment details" are gone (2 Nov): the letterhead, bank
 * account, prefix and payment terms are per BRAND now — see the Brands tab. An
 * old `?section=business` link falls back to Workflow, as any unknown one does.
 */
const INVOICING_SECTIONS = ['workflow', 'templates', 'certificates'] as const;

type InvoicingSection = (typeof INVOICING_SECTIONS)[number];

/** The four lists the driver app asks from, one sub-tab each (23 Oct). */
const DRIVER_LIST_SECTIONS = ['hazards', 'controls', 'cant-collect', 'contamination'] as const;
const DRIVER_LIST_OF: Record<(typeof DRIVER_LIST_SECTIONS)[number], DriverListName> = {
  hazards: 'siteHazards',
  controls: 'riskControls',
  'cant-collect': 'cantCollectReasons',
  contamination: 'contaminationTypes',
};

/**
 * The sub-tab inside a tab, held in `?section=` so a reload, the back button
 * and a pasted link all land where the person was.
 *
 * ⚠️ ONE parameter shared by both tabs, not one each. A section name only means
 * anything inside the tab that owns it, and an unrecognised value falls back to
 * that tab's first section — so `?tab=invoicing&section=suburbs`, which is what
 * a stale URL or a tab switch would otherwise leave behind, opens Workflow
 * rather than an empty panel.
 */
function useSection<T extends string>(sections: readonly [T, ...T[]]): [T, (next: string) => void] {
  const [params, setParams] = useSearchParams();
  const raw = params.get('section') ?? '';
  const current: T = (sections as readonly string[]).includes(raw) ? (raw as T) : sections[0];

  const select = (next: string) => {
    setParams(
      (currentParams) => {
        const nextParams = new URLSearchParams(currentParams);
        if (next === sections[0]) nextParams.delete('section');
        else nextParams.set('section', next);
        return nextParams;
      },
      { replace: true },
    );
  };

  return [current, select];
}

/**
 * Settings (W3), plus brands (M1.1), rate cards (M6) and invoice branding
 * (M7.5).
 *
 * ── Editable versus stated ─────────────────────────────────────────────────
 * Several things that belong on a settings screen are not settings, and a text
 * box around them would be a lie:
 *
 *  • **Rate cards are effective-dated** (M6.2): changing a rate means issuing a
 *    new schedule, never overwriting the old one, because pricing a job uses the
 *    rates in force on that job's date. Editing them here would silently reprice
 *    history — and pricing correctness is the highest-rated risk in the project.
 *
 * ── There is no General tab ───────────────────────────────────────────────
 * It held three cards and only one control. Timezone, data residency, the
 * retention floor and the two number sequences were read-only facts the office
 * never has to look up, and the zones card duplicated Pricing. That left the
 * SLA with a tab to itself, which the client did not want.
 *
 * ⚠️ So the SLA is settable by seed or migration only — the `general` block and
 * its route are gone from the contract entirely (see the note in
 * `@plastago/shared`'s settings schema). The VALUE is still live: it is what
 * every job's target date is computed from, read through
 * `settingsRepository.slaBusinessDays()`. Re-homing it on another tab means
 * adding a route back, not just a field.
 *
 * ── Three sections were removed for the same reason ───────────────────────
 * Notifications, Integrations and Driver credential types are gone, and so is
 * the Margin assumption card. Each was a control over a value nothing read:
 *
 *  • the per-event SMS/email matrix was never consulted — `outboundService`
 *    picks a channel from the RECIPIENT's own M8.4 preferences
 *  • the integrations board could configure nothing, and its "test connection"
 *    button recorded an outcome instead of performing a check
 *  • credential-type lead times reached no reminder
 *  • the margin card was read-only prose around one number
 *
 * ⚠️ Two of those VALUES are still live and must not be mistaken for dead:
 * `assumedCostPerJob` is what every figure on the financial summary report is
 * computed from (seed-time now), and driver credentials themselves — licences,
 * tickets, expiry states — are untouched on the driver profile. So is the
 * notification centre, the bell, and all outbound email and SMS.
 *
 * ── The invoice-template trap ─────────────────────────────────────────────
 * Branding and content control are in scope: bank details, footer and the
 * member badge are editable here today. Layout authoring is not — there is
 * deliberately no concept of a band, expression or drag-and-drop canvas
 * anywhere on this screen. That absence is the design.
 */
export function AdminSettingsPage() {
  const [params, setParams] = useSearchParams();
  const { data, error, isPending, refetch } = useSettings();

  const rawTab = params.get('tab');
  const tab: TabKey = (TABS as readonly string[]).includes(rawTab ?? '')
    ? (rawTab as TabKey)
    : DEFAULT_TAB;

  const setTab = (next: string) => {
    setParams(
      (current) => {
        const nextParams = new URLSearchParams(current);
        if (next === DEFAULT_TAB) nextParams.delete('tab');
        else nextParams.set('tab', next);

        /*
         * Both of these belong to the tab being left: `section` names a sub-tab
         * that the next tab has never heard of, and `zoneId` is the Suburbs
         * filter. Carrying them across would leave a filter applied on a list
         * whose control is no longer on screen.
         */
        nextParams.delete('section');
        nextParams.delete('zoneId');
        return nextParams;
      },
      { replace: true },
    );
  };

  if (error) {
    const described = describeError(error);
    return (
      <div className="space-y-6">
        <PageHeader title="Settings" />
        <Card>
          <ErrorState
            title={described.title}
            description={described.detail}
            onRetry={() => void refetch()}
          />
        </Card>
      </div>
    );
  }

  if (isPending || !data) {
    return (
      <div className="space-y-6">
        <PageHeader title="Settings" />
        <Card className="p-5">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="mt-4 h-48 w-full" />
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        description="The values the whole platform reads, and the brands it trades under."
      />

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList label="Settings sections">
          <TabsTrigger value="roles">Users & roles</TabsTrigger>
          <TabsTrigger value="pricing">Pricing</TabsTrigger>
          {/*
            Matt, 2 Nov: each brand has its own letterhead, bank account,
            invoice prefix and payment terms. Its own tab, ahead of Invoicing,
            because both documents print from it.
          */}
          <TabsTrigger value="brands">Brands</TabsTrigger>
          <TabsTrigger value="invoicing">Invoicing &amp; certificates</TabsTrigger>
          {/* Matt, 2 Nov: "Ability to edit all outgoing email templates". */}
          <TabsTrigger value="emails">Email templates</TabsTrigger>
          {/* Matt, 5 Nov: "edit/customize outgoing SMS Templates too". */}
          <TabsTrigger value="sms">SMS templates</TabsTrigger>
          {/* Client, 7 Dec — "Confirm before you book" "needs to be edited/editable". */}
          <TabsTrigger value="booking-form">Booking form</TabsTrigger>
          <TabsTrigger value="terms">Terms &amp; conditions</TabsTrigger>
          <TabsTrigger value="driver-lists">Driver lists</TabsTrigger>
        </TabsList>

        {/*
          Each editable section is keyed on its own saved slice, so a successful
          save remounts it and the form re-initialises from the new values. That
          is React's documented way to reset state when data changes — the
          alternative, an effect that calls setState, cascades a render and was
          what the linter caught here.
        */}
        <TabsPanel value="roles">
          <RolesSection />
        </TabsPanel>
        <TabsPanel value="pricing">
          <PricingSection settings={data} />
        </TabsPanel>
        <TabsPanel value="brands">
          <BrandsSection />
        </TabsPanel>
        <TabsPanel value="invoicing">
          {/*
            ⚠️ Keyed on the WRITABLE fields, not on `data.invoicing`.

            That object carries `certificateSignatureUrl`, a freshly signed
            storage link minted on every read — so keying on the whole thing
            produced a new key on every refetch, remounting this section and
            discarding whatever the administrator was halfway through typing.
            A derived, non-deterministic value must never reach an identity
            comparison.
          */}
          <InvoicingSection key={JSON.stringify(writable(data.invoicing))} settings={data} />
        </TabsPanel>
        <TabsPanel value="terms">
          <TermsLibraryCard />
        </TabsPanel>
        <TabsPanel value="emails">
          <EmailTemplatesSection />
        </TabsPanel>
        <TabsPanel value="sms">
          <SmsTemplatesSection />
        </TabsPanel>
        <TabsPanel value="booking-form">
          <BookingConfirmationsSection />
        </TabsPanel>

        <TabsPanel value="driver-lists">
          <DriverListsPanel />
        </TabsPanel>
      </Tabs>
    </div>
  );
}

/* ── Users & roles ───────────────────────────────────────────────────────── */

function RolesSection() {
  /* Groups start open; the portal block is the one an office admin rarely needs. */
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(new Set());

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Roles and permissions</CardTitle>
          <CardDescription>
            Access is granted to a role, never to an individual — that is what makes it auditable.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {/*
            Read-only by design, and deliberately NOT checkboxes.

            A checkbox is a promise that clicking it changes something. This
            matrix is compiled into the build — the row a capability sits on is
            reviewed in a pull request, not toggled at 6pm on a Friday — so a
            checkbox here would be a control that silently does nothing, which
            is worse than the bare count it replaced.

            The count alone was the actual defect: "Operations — 18" cannot
            answer the only question this card exists for, which is *why can the
            allocator not see prices*. Reading down the "See prices" row answers
            it in about two seconds.
          */}
          {/*
            `relative` is load-bearing, not decoration.

            The cells carry `sr-only` labels, and `sr-only` positions absolutely.
            With no positioned ancestor those resolve against the INITIAL
            containing block rather than this scroller — so they sat out at the
            table's full 1437px width, outside the clip, and dragged the whole
            document to 1383px. Settings was the only screen in the console that
            scrolled sideways below 1400px, and the table itself was innocent: it
            was already being clipped correctly.
          */}
          <div className="relative overflow-x-auto">
            <table className="w-full min-w-[46rem] text-sm">
              <caption className="sr-only">
                Capabilities by role. A tick means the role holds that capability; a dash means it
                does not.
              </caption>
              <thead>
                <tr className="border-b border-border">
                  <th
                    scope="col"
                    className="w-[17rem] py-2 text-left text-xs font-semibold tracking-wide text-muted-foreground uppercase"
                  >
                    Capability
                  </th>
                  {ROLES.map((role) => (
                    <th
                      key={role}
                      scope="col"
                      className="px-1 py-2 align-bottom text-center text-xs font-semibold text-muted-foreground"
                    >
                      {ROLE_LABELS[role]}
                    </th>
                  ))}
                </tr>
              </thead>
              {CAPABILITY_GROUPS.map((group) => {
                const collapsed = collapsedGroups.has(group.title);
                return (
                  <tbody key={group.title} className="border-b border-border last:border-b-0">
                    <tr>
                      <th
                        scope="colgroup"
                        colSpan={ROLES.length + 1}
                        className="bg-muted/40 px-0 py-0 text-left"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            const next = new Set(collapsedGroups);
                            if (collapsed) next.delete(group.title);
                            else next.add(group.title);
                            setCollapsedGroups(next);
                          }}
                          aria-expanded={!collapsed}
                          className="focus-ring flex w-full items-center gap-2 px-2 py-2 text-left"
                        >
                          <ChevronDownIcon
                            className={`size-4 shrink-0 text-muted-foreground transition-transform ${
                              collapsed ? '-rotate-90' : ''
                            }`}
                            aria-hidden
                          />
                          <span className="text-sm font-semibold">{group.title}</span>
                          <span className="min-w-0 flex-1 truncate text-xs font-normal text-muted-foreground">
                            {group.note}
                          </span>
                        </button>
                      </th>
                    </tr>

                    {!collapsed &&
                      group.capabilities.map(({ capability, label }) => (
                        <tr key={capability} className="border-t border-border/60">
                          <th
                            scope="row"
                            className="py-2 pr-3 text-left font-normal"
                            title={capability}
                          >
                            {label}
                          </th>
                          {ROLES.map((role) => {
                            const held = can(role, capability);
                            return (
                              <td key={role} className="px-1 py-2 text-center">
                                <span
                                  className={
                                    held ? 'font-medium text-primary' : 'text-muted-foreground/40'
                                  }
                                >
                                  {held ? '✓' : '—'}
                                </span>
                                <span className="sr-only">
                                  {ROLE_LABELS[role]}: {held ? 'yes' : 'no'}
                                </span>
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                  </tbody>
                );
              })}
              <tfoot>
                <tr className="border-t-2 border-border">
                  <th scope="row" className="py-2 text-left text-xs font-semibold uppercase">
                    Total capabilities
                  </th>
                  {ROLES.map((role) => (
                    <td
                      key={role}
                      className="px-1 py-2 text-center text-sm font-medium tabular-nums"
                    >
                      {ROLE_CAPABILITIES[role].length}
                    </td>
                  ))}
                </tr>
              </tfoot>
            </table>
          </div>

          <Alert variant="neutral" title="The seven roles">
            The roles match the security groups the office already uses. This table is a reference,
            not a control — the rows are fixed in the build so that a change to what a role may
            reach is reviewed rather than clicked. To change what one person can reach, change their
            role on{' '}
            <Link
              to="/admin/users"
              className="focus-ring rounded text-primary underline underline-offset-4"
            >
              Users
            </Link>
            .
          </Alert>
        </CardContent>
      </Card>

      {/*
        The "Driver credential types" card used to sit here. It set a reminder
        lead time per credential type — and nothing ever read one, so no
        reminder was ever sent from it.

        ⚠️ Driver credentials THEMSELVES are untouched: licences, tickets,
        medicals, their expiry states and the "expiring this month" filter are
        all still on the driver profile and the Drivers list. What went is the
        settings register above them, not the compliance data.
      */}
    </div>
  );
}

/* ── Pricing ─────────────────────────────────────────────────────────────── */

function PricingSection({ settings }: { settings: Settings }) {
  const [section, setSection] = useSection(PRICING_SECTIONS);

  /*
   * Zones FIRST, because they are the columns of everything after them: a rate
   * schedule prices one row per zone and the server refuses a partial one. So
   * the order of these tabs is the order the work has to be done in — open a
   * zone, point suburbs at it, then price it.
   */
  return (
    <Tabs variant="pill" value={section} onValueChange={setSection}>
      <TabsList label="Pricing sections">
        <TabsTrigger
          value="zones"
          badge={settings.pricing.zones.filter((zone) => !zone.archived).length}
        >
          Zones &amp; suburbs
        </TabsTrigger>
        <TabsTrigger
          value="freight-items"
          badge={settings.pricing.freightItems.filter((item) => !item.archived).length}
        >
          Freight items
        </TabsTrigger>
        <TabsTrigger value="cards" badge={settings.pricing.rateCards.length}>
          Rate cards
        </TabsTrigger>
        <TabsTrigger value="services" badge={settings.pricing.additionalServices.length}>
          Additional charges
        </TabsTrigger>
      </TabsList>

      {/* What is in place and what still needs doing, on every pricing section (20 Nov). */}
      <PricingSetup pricing={settings.pricing} />

      <TabsPanel value="zones">
        <ZonesAndSuburbs zones={settings.pricing.zones} rateCards={settings.pricing.rateCards} />
      </TabsPanel>

      {/*
        Matt, 2 Nov: "Rate Card – Ability to add more freight items". Before
        Rate cards, because a set-price item is a price column there.
      */}
      <TabsPanel value="freight-items">
        <FreightItemsSection rateCards={settings.pricing.rateCards} />
      </TabsPanel>

      <TabsPanel value="cards">
        <RateCardsSection pricing={settings.pricing} />
      </TabsPanel>

      <TabsPanel value="services">
        <AdditionalChargesSection services={settings.pricing.additionalServices} />

        {/*
          The "Margin assumption" card used to sit here. It was two read-only
          facts and a paragraph, which is a document rather than a screen.

          ⚠️ `assumedCostPerJob` itself is NOT dead — the financial summary report
          computes every margin figure from it, and says so in its own footnote,
          which is where a reader actually needs the number. It is a seed-time
          value now, like the SLA.
        */}
      </TabsPanel>
    </Tabs>
  );
}

/* ── Invoicing ───────────────────────────────────────────────────────────── */

function InvoicingSection({ settings }: { settings: Settings }) {
  const toast = useToast();
  const save = useSaveInvoicingSettings();
  /*
   * The draft is the WRITE shape. Holding the read shape here would mean the
   * save body carried `certificateSignatureUrl` back to a server that only
   * strips it, and — worse — that the comparison below saw it.
   */
  const [draft, setDraft] = useState(() => writable(settings.invoicing));

  /*
   * ⚠️ The draft and the unsaved bar live ABOVE the tabs, not inside a panel.
   *
   * Workflow and Certificates are two faces of ONE form with one save, so the
   * bar is rendered outside the panels to keep "Save" on screen whichever face
   * the administrator ends on.
   */
  const [section, setSection] = useSection(INVOICING_SECTIONS);

  /*
   * ⚠️ Compared against the writable projection for the same reason the key
   * above uses it: the signature link differs on every read, so comparing it
   * would put this form into "unsaved changes" — with a navigation guard
   * attached — without anybody having typed anything.
   */
  const dirty = JSON.stringify(draft) !== JSON.stringify(writable(settings.invoicing));
  useUnsavedChanges(dirty);

  const submit = async () => {
    try {
      await save.mutateAsync(draft);
      toast.success('Invoicing settings saved');
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <Tabs variant="pill" value={section} onValueChange={setSection}>
      <TabsList label="Invoicing and certificate sections">
        <TabsTrigger value="workflow">Workflow</TabsTrigger>
        <TabsTrigger value="templates" badge={settings.invoicing.templates.length}>
          Templates
        </TabsTrigger>
        <TabsTrigger value="certificates">Certificates</TabsTrigger>
      </TabsList>

      <TabsPanel value="workflow" className="space-y-4">
        {/* 27 Nov — its own Super Admin save, outside this form's Save bar. */}
        <InvoiceSendingCard sending={settings.invoicing.sending} />

        <Card>
          <CardHeader>
            <CardTitle>Workflow</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-start gap-3">
              <Switch
                checked={draft.splitAdditionalCharges}
                onCheckedChange={(checked) => {
                  setDraft({ ...draft, splitAdditionalCharges: checked });
                }}
                id="split-charges"
                aria-label="Invoice additional charges separately"
              />
              <label htmlFor="split-charges" className="text-sm">
                Invoice additional charges separately
                <span className="block text-xs text-muted-foreground">
                  The base invoice is raised on completion against the original PO; additional
                  charges follow on their own invoice once their own PO arrives, so cash for the
                  job is never delayed.
                </span>
              </label>
            </div>

            {/*
              The invoice prefix and the default payment terms used to sit
              here. They are per brand now (2 Nov) — Settings → Brands.
            */}
            <p className="text-xs text-muted-foreground">
              The invoice prefix, payment terms, bank account and letterhead are set per brand,
              under{' '}
              <Link to="/admin/settings?tab=brands" className="underline underline-offset-2">
                Brands
              </Link>
              .
            </p>
          </CardContent>
        </Card>
      </TabsPanel>

      <TabsPanel value="templates">
        <InvoiceTemplatesCard templates={settings.invoicing.templates} />
      </TabsPanel>

      {/*
        M9.5 — the signature block, and nothing else.

        There is deliberately no layout control here. Scope Call 1 keeps
        branding in scope and puts layout AUTHORING in v1.1, and Risk 5 names
        the WYSIWYG designer as the biggest single scope trap in the project.
        Everything else a certificate prints comes from its customer's brand.
      */}
      <TabsPanel value="certificates" className="space-y-4">
        <SignatureCard signatureUrl={settings.invoicing.certificateSignatureUrl} />

        <Card>
          <CardHeader>
            <CardTitle>Who signs the certificate</CardTitle>
            <CardDescription>
              Printed under the signature. Leave the name blank and no signature block appears at
              all — which is better than a rule with nothing above it.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field id="certificate-signature-name" label="Name">
                {(aria) => (
                  <Input
                    {...aria}
                    value={draft.certificateSignatureName}
                    placeholder="Matt Ryan"
                    onChange={(event) => {
                      setDraft({ ...draft, certificateSignatureName: event.target.value });
                    }}
                  />
                )}
              </Field>
              <Field id="certificate-signature-title" label="Title">
                {(aria) => (
                  <Input
                    {...aria}
                    value={draft.certificateSignatureTitle}
                    placeholder="Director"
                    onChange={(event) => {
                      setDraft({ ...draft, certificateSignatureTitle: event.target.value });
                    }}
                  />
                )}
              </Field>
            </div>
          </CardContent>
        </Card>

        <Alert variant="info" title="What else is on a certificate">
          The tonnage is the weight recorded on collection, reconciled against the weighbridge
          docket — never derived from the square metres used for pricing. Only crane-weighed pickups
          produce one: an apportioned weight does not meet the compliance bar these documents are
          read against.
        </Alert>
      </TabsPanel>

      {/*
        ⚠️ OUTSIDE the panels on purpose — see the note on the draft. One form
        spans two of these tabs, so the bar has to stay on screen whichever of
        them the administrator finishes on.
      */}
      <UnsavedBar
        visible={dirty}
        pending={save.isPending}
        onSave={() => void submit()}
        onDiscard={() => {
          setDraft(writable(settings.invoicing));
        }}
      />
    </Tabs>
  );
}

/* ── The certificate signature (M9.5 · F52) ──────────────────────────────── */

/**
 * The signature every Certificate of Recycling carries.
 *
 * ── Why this mirrors the logo card rather than sharing it ────────────────
 * The two are the same shape and one save apart in the code, and they were
 * nearly folded into one component. They are not, because the copy is the
 * whole job: every sentence on this card is about a compliance document an
 * assessor reads, and every sentence on the logo card is about an invoice an
 * accounts clerk reads. A shared component would take both sets of words as
 * props, which is the same duplication wearing a parameter.
 *
 * ⚠️ Like the logo, this does NOT save with the form below it. The bytes go
 * straight to storage and the setting changes on confirmation, so an upload
 * abandoned halfway leaves the previous signature exactly where it was.
 */
function SignatureCard({ signatureUrl }: { signatureUrl: string | null }) {
  const toast = useToast();
  const upload = useUploadCertificateSignature();
  const remove = useRemoveCertificateSignature();
  const inputRef = useRef<HTMLInputElement>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const choose = async (file: File | undefined) => {
    if (!file) return;

    /*
     * Checked here as well as on the server, so somebody who picks a
     * photograph of a signature is told at the button rather than after the
     * upload.
     */
    if (!['image/png', 'image/jpeg', 'image/jpg'].includes(file.type)) {
      toast.error('That file type cannot be printed', 'Use a PNG or a JPEG.');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      toast.error('That image is too large', 'Keep it under 2 MB.');
      return;
    }

    try {
      await upload.mutateAsync(file);
      toast.success('Signature updated', 'It will appear on the next certificate issued.');
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const submitRemove = async () => {
    try {
      await remove.mutateAsync();
      setConfirmRemove(false);
      toast.success('Signature removed', 'Certificates will print the name over a rule instead.');
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Signature</CardTitle>
        <CardDescription>
          A scanned signature, printed above the name. Optional — without one the name prints over a
          rule, which is what most of these documents carry anyway.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="flex flex-wrap items-center gap-4">
          {/* A real preview: the only question here is whether that is the right mark. */}
          <span className="flex h-24 w-40 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/30 p-2">
            {signatureUrl === null ? (
              <PenLineIcon className="size-8 text-muted-foreground/50" aria-hidden />
            ) : (
              <img
                src={signatureUrl}
                alt="The signature as it appears on certificates"
                className="max-h-full max-w-full object-contain"
              />
            )}
          </span>

          <span className="flex min-w-0 flex-col gap-2">
            <span className="text-sm text-muted-foreground">
              {signatureUrl === null
                ? 'No signature image — certificates print the name over a rule.'
                : 'This is what your certificates carry today.'}
            </span>

            <span className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={upload.isPending}
                onClick={() => {
                  inputRef.current?.click();
                }}
              >
                {upload.isPending && <Spinner className="text-current" />}
                <UploadIcon aria-hidden />
                {signatureUrl === null ? 'Upload a signature' : 'Replace'}
              </Button>

              {signatureUrl !== null && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={remove.isPending}
                  onClick={() => {
                    setConfirmRemove(true);
                  }}
                >
                  <Trash2Icon aria-hidden />
                  Remove
                </Button>
              )}
            </span>

            <span className="text-xs text-muted-foreground">
              PNG or JPEG, up to 2 MB. A transparent PNG sits best on the page.
            </span>
          </span>
        </div>

        <input
          ref={inputRef}
          type="file"
          accept="image/png,image/jpeg"
          className="sr-only"
          onChange={(event) => {
            const file = event.target.files?.[0];
            // Cleared so picking the SAME file again still fires a change.
            event.target.value = '';
            void choose(file);
          }}
        />
      </CardContent>

      <ConfirmDialog
        open={confirmRemove}
        onCancel={() => {
          setConfirmRemove(false);
        }}
        onConfirm={() => void submitRemove()}
        title="Remove the signature?"
        description="Certificates will print the name over a rule instead. Certificates already issued keep the signature they were drawn with — their figures and their document are frozen."
        confirmLabel="Remove signature"
        tone="destructive"
        pending={remove.isPending}
      />
    </Card>
  );
}

/* ── Invoice templates (M7.5) ────────────────────────────────────────────── */

/**
 * The templates, and the controls to manage them.
 *
 * ── What is editable here, and what is deliberately not ──────────────────
 * A template is a NAMED CONFIGURATION of a shipped layout: its name, brand,
 * accent colour, and whether kilograms print. The layout itself — where the
 * logo sits, how the table is ruled — is drawn by the renderer and chosen
 * from a fixed list.
 *
 * That split is the entire defence against the layout-authoring scope trap.
 * Offering a canvas here would be a product in its own right; offering a
 * dropdown of four drawings answers the real requirement, which is that
 * EasyLift and PlastaGo invoices look different and an RCTI looks different
 * from both.
 */
function InvoiceTemplatesCard({ templates }: { templates: readonly InvoiceTemplate[] }) {
  const [adding, setAdding] = useState(false);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center justify-between gap-2">
          <span>Templates</span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setAdding(true);
            }}
          >
            <PlusIcon aria-hidden />
            New template
          </Button>
        </CardTitle>
        <CardDescription>
          Assigned per customer. An account with none chosen falls back to its brand.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y divide-border">
          {templates.map((template) => (
            <InvoiceTemplateRow key={template.id} template={template} />
          ))}
        </ul>

        {templates.length === 0 && (
          <p className="py-3 text-sm text-muted-foreground">
            No templates yet. An invoice cannot be rendered until its brand has one.
          </p>
        )}
      </CardContent>

      {/*
        Mounted only while open, so each new template starts from a clean form
        on the first trading brand — read when the dialog opens, not when the
        page first loaded.
      */}
      {adding && (
        <InvoiceTemplateDialog
          open
          onClose={() => {
            setAdding(false);
          }}
        />
      )}
    </Card>
  );
}

function InvoiceTemplateRow({ template }: { template: InvoiceTemplate }) {
  const toast = useToast();
  const brands = useBrandLookup();
  const remove = useDeleteInvoiceTemplate();
  const preview = usePreviewTemplate();
  const [editing, setEditing] = useState(false);

  const showPreview = async () => {
    /*
     * The tab is reserved DURING the click, before the await. Opening it after
     * the render comes back is the call a popup blocker silently refuses, and
     * the button would appear to do nothing — the same trap the invoice
     * download hook documents.
     */
    const reserved = window.open('', '_blank');

    try {
      const rendered = await preview.mutateAsync(template.id);
      if (reserved) {
        reserved.opener = null;
        reserved.location.href = rendered.url;
      } else {
        toast.error('The preview could not be opened', 'Allow pop-ups for this site, then retry.');
      }
    } catch (caught) {
      reserved?.close();
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const destroy = async () => {
    try {
      await remove.mutateAsync(template.id);
      toast.success(`${template.name} deleted`);
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <li className="flex flex-wrap items-center gap-3 py-3">
      <span
        aria-hidden
        className="size-3 shrink-0 rounded-full border border-border"
        style={{ backgroundColor: template.accentColour }}
      />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{template.name}</span>
        <span className="block text-xs text-muted-foreground">
          {INVOICE_LAYOUT_LABELS[template.layout]}
        </span>
      </span>

      <Badge variant="outline">{brands.nameOf(template.brandId)}</Badge>
      <Badge variant="secondary">{template.showsWeight ? 'kg & m²' : 'm² only'}</Badge>

      <span className="text-xs text-muted-foreground">
        {template.assignedAccountCount} assigned
      </span>

      {/*
        ⚠️ The control this screen was missing.

        A template used to be chosen blind — pick a layout, type a hex colour,
        and the first rendering anybody saw was on a real invoice already on
        its way to a builder. A sent invoice cannot be unsent, so "check it
        afterwards" was never a recovery.

        The sample is drawn server-side from invented figures; previewing a
        real invoice would put one customer's job and amounts on screen for
        whoever happens to be editing a template.
      */}
      <Button
        size="sm"
        variant="ghost"
        disabled={preview.isPending}
        onClick={() => void showPreview()}
      >
        {preview.isPending && <Spinner className="text-current" />}
        <EyeIcon aria-hidden />
        Preview
      </Button>

      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          setEditing(true);
        }}
      >
        Edit
      </Button>

      {/*
        Disabled from the server's own flag rather than re-derived here. A
        button that offered a delete the API answers with a 409 is worse than
        no button at all.
      */}
      <Button
        size="sm"
        variant="ghost"
        disabled={!template.deletable || remove.isPending}
        title={
          template.deletable
            ? undefined
            : 'Accounts still invoice on this template — move them first'
        }
        onClick={() => void destroy()}
      >
        Delete
      </Button>

      <InvoiceTemplateDialog
        open={editing}
        template={template}
        onClose={() => {
          setEditing(false);
        }}
      />
    </li>
  );
}

/** One dialog for both create and edit — the fields are identical. */
function InvoiceTemplateDialog({
  open,
  template,
  onClose,
}: {
  open: boolean;
  template?: InvoiceTemplate;
  onClose: () => void;
}) {
  const toast = useToast();
  const create = useCreateInvoiceTemplate();
  const update = useUpdateInvoiceTemplate();
  const activeBrands = useActiveBrands();
  const { byId: brandsById } = useBrandLookup();

  /*
   * A NEW template starts on the first trading brand, in that brand's colour
   * (2 Nov). An existing one keeps its own colour — it may differ on purpose,
   * as the RCTI's does.
   */
  const [form, setForm] = useState<InvoiceTemplateWrite>(() => {
    const brand = template ? brandsById.get(template.brandId) : activeBrands[0];
    return {
      name: template?.name ?? '',
      brandId: template?.brandId ?? brand?.id ?? '',
      showsWeight: template?.showsWeight ?? false,
      layout: template?.layout ?? 'standard',
      accentColour: template?.accentColour ?? brand?.colour ?? '#1a4d3a',
    };
  });
  const [error, setError] = useState<string | null>(null);

  /*
   * What the picker offers: the trading brands, plus this template's own if it
   * has since been archived — otherwise the select would silently show another
   * brand than the one the template is actually on.
   */
  const current = template ? brandsById.get(template.brandId) : undefined;
  const brandOptions = current && !current.active ? [...activeBrands, current] : activeBrands;

  const pending = create.isPending || update.isPending;

  const submit = async () => {
    if (form.name.trim() === '') {
      setError('Give the template a name');
      return;
    }
    if (form.brandId === '') {
      setError('Choose the brand this template prints for');
      return;
    }
    if (!/^#[0-9a-fA-F]{6}$/.test(form.accentColour)) {
      setError('Use a six-digit hex colour, e.g. #1a4d3a');
      return;
    }
    setError(null);

    try {
      if (template) await update.mutateAsync({ id: template.id, body: form });
      else await create.mutateAsync(form);

      toast.success(template ? `${form.name} updated` : `${form.name} created`);
      onClose();
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={template ? `Edit ${template.name}` : 'New invoice template'}
      description="What the document says and which brand it carries. The drawing itself is chosen from the list."
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button onClick={() => void submit()} disabled={pending}>
            {pending && <Spinner className="text-current" />}
            {template ? 'Save' : 'Create template'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {error !== null && <Alert variant="destructive" title={error} />}

        <Field id="template-name" label="Name" required>
          {(aria) => (
            <Input
              {...aria}
              value={form.name}
              placeholder="PlastaGo Recycling Invoice (m²)"
              onChange={(event) => {
                setForm({ ...form, name: event.target.value });
              }}
            />
          )}
        </Field>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field id="template-brand" label="Brand" required>
            {(aria) => (
              <Select
                {...aria}
                value={form.brandId}
                onChange={(event) => {
                  const next = brandsById.get(event.target.value);
                  setForm({
                    ...form,
                    brandId: event.target.value,
                    // A new template follows its brand's colour; an existing one keeps its own.
                    accentColour: !template && next ? next.colour : form.accentColour,
                  });
                }}
              >
                {form.brandId === '' && <option value="">Choose a brand</option>}
                {brandOptions.map((brand) => (
                  <option key={brand.id} value={brand.id}>
                    {brand.name}
                    {brand.active ? '' : ' (archived)'}
                  </option>
                ))}
              </Select>
            )}
          </Field>

          {/*
            A colour WHEEL, not a hex box.

            Whoever sets this is choosing how an invoice LOOKS, and `#1a4d3a`
            is not a thing anybody knows by heart — with a typed box the first
            sight of the colour was on a rendered document, which is the same
            trap the Preview button was added to close. The picker is the
            browser's own, so it costs nothing and works on a phone.

            ⚠️ The hex is still SHOWN. It is what a brand guide quotes and what
            support asks for; it is simply no longer the thing being typed.
            Lower-cased on the way in because `<input type="color">` reports
            `#RRGGBB` in some browsers and the stored value should not differ
            between them for the same colour.
          */}
          <Field
            id="template-accent"
            label="Accent colour"
            hint="The heading rule and table accent."
          >
            {(aria) => (
              <span className="flex items-center gap-3">
                <input
                  {...aria}
                  type="color"
                  value={form.accentColour.toLowerCase()}
                  className="size-10 shrink-0 cursor-pointer rounded-md border border-border bg-transparent p-1"
                  onChange={(event) => {
                    setForm({ ...form, accentColour: event.target.value.toLowerCase() });
                  }}
                />
                <span className="font-mono text-sm text-muted-foreground">
                  {form.accentColour.toLowerCase()}
                </span>
              </span>
            )}
          </Field>
        </div>

        <Field
          id="template-layout"
          label="Layout"
          required
          hint={INVOICE_LAYOUT_DESCRIPTIONS[form.layout]}
        >
          {(aria) => (
            <Select
              {...aria}
              value={form.layout}
              onChange={(event) => {
                setForm({ ...form, layout: event.target.value as InvoiceLayout });
              }}
            >
              {INVOICE_LAYOUTS.map((layout) => (
                <option key={layout} value={layout}>
                  {INVOICE_LAYOUT_LABELS[layout]}
                </option>
              ))}
            </Select>
          )}
        </Field>

        <div className="flex items-start gap-3">
          <Switch
            checked={form.showsWeight}
            onCheckedChange={(checked) => {
              setForm({ ...form, showsWeight: checked });
            }}
            id="template-weight"
            aria-label="Print kilograms alongside square metres"
          />
          <label htmlFor="template-weight" className="text-sm">
            Print kilograms alongside square metres
            <span className="block text-xs text-muted-foreground">
              Printed for customers shown m² and kg, and on any job charged per kg. Other customers
              see m² only.
            </span>
          </label>
        </div>
      </div>
    </Dialog>
  );
}

/**
 * The invoicing settings with the derived fields removed.
 *
 * ── Why this exists at all ────────────────────────────────────────────────
 * ⚠️ `certificateSignatureUrl` is minted fresh on every read — a signed link
 * with its own expiry — so two reads of an unchanged database produce two
 * different values. Anything that asks "is this the same as it was?" therefore
 * has to compare the fields a person can actually change, and nothing else.
 *
 * Both callers here learned that the hard way (with the old logo link): the
 * section's remount key and its unsaved-changes check each said "changed" on
 * every refetch, which discarded a half-typed form and raised a navigation
 * guard over nothing.
 */
function writable(invoicing: Settings['invoicing']): InvoicingSettings {
  /*
   * `sending` has its own Super Admin save (27 Nov). Left in, changing it would
   * flag this form as unsaved — the draft would hold the old choice.
   */
  const { certificateSignatureUrl: _signatureUrl, sending: _sending, ...rest } = invoicing;
  return rest;
}

/**
 * Settings → Driver lists: one sub-tab per list, as Pricing has, so the last
 * list is not a long scroll away (23 Oct). The badge counts the options a
 * driver is offered — those switched on.
 */
function DriverListsPanel() {
  const [section, setSection] = useSection(DRIVER_LIST_SECTIONS);
  const counts = useActiveOptionCounts();

  return (
    <Tabs variant="pill" value={section} onValueChange={setSection}>
      <TabsList label="Driver lists">
        <TabsTrigger value="hazards" badge={counts.siteHazards}>
          Hazards
        </TabsTrigger>
        <TabsTrigger value="controls" badge={counts.riskControls}>
          Controls
        </TabsTrigger>
        <TabsTrigger value="cant-collect" badge={counts.cantCollectReasons}>
          Can&apos;t collect
        </TabsTrigger>
        <TabsTrigger value="contamination" badge={counts.contaminationTypes}>
          Contamination
        </TabsTrigger>
      </TabsList>

      {DRIVER_LIST_SECTIONS.map((key) => (
        <TabsPanel key={key} value={key}>
          <DriverListsCard list={DRIVER_LIST_OF[key]} />
        </TabsPanel>
      ))}
    </Tabs>
  );
}
