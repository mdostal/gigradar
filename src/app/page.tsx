import { incidents } from "@/lib/store/incident-log";
import { IncidentChart } from "./incident-chart";
import Link from "next/link";
import { Suspense } from "react";
import { DEFAULT_SUBMIT_DAILY_CAP } from "@/lib/apply/submit-policy";
import { readRawConfig } from "@/lib/config/save";
import { scamAlertBadge } from "@/lib/forensics/scam-alert-badge";
import { payMarkers } from "@/lib/matching/pay-unknown";
import type { ScamAlertSummary } from "@/lib/types";
import { listIssues } from "@/lib/notify/issues";
import { captureEligibleSourceIds } from "./issues/capture-eligible";
import { utcToZonedTime } from "@/lib/apply/zoned-time";
import { getGig, listDrafts, listGigs } from "@/lib/store";
import { getPerson } from "@/lib/store/people";
import { getEvent, listRequests } from "@/lib/store/two-today";
import { twoTodayContext } from "@/lib/two-today/context";
import { waitsForAnswer } from "@/lib/two-today/flow";
import { ConfigClient } from "./config/config-client";
import { loadConfigPageData } from "./config/config-data";
import { TauriVersionReadout } from "./config/tauri-version-readout";
import { formatCopyReadyDraft } from "./drafts/drafts-filter";
import { ApprovedDrafts, type ApprovedDraftItem } from "./fallback/approved-drafts";
import { fallbackGigRows, howToApplyChips } from "./fallback/gig-rows";
import { IssuesClient } from "./issues/issues-client";
import { outageFixes } from "./issues/outage-fixes";
import { OpenInT3Link } from "./open-in-t3-link";
import { HashDetails } from "./fallback/hash-details";
import { SessionAlerts } from "./session-alerts";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";
import { buildLivingList } from "@/lib/living-list";
import { LivingList } from "./components/living-list/living-list";

// The minimal local fallback page (PANT-1559, docs/t3-integration.md "The
// minimal local fallback page"), shown as "Today". Action first (needs you,
// ready to send, gigs), setup collapsed below. T3 Code plus the MCP server is the main
// surface; this one page is what still runs with no T3 and no network:
// connections (capture login, Gmail, Google), what needs you, the auto-fire
// rules and kill switch, the LLM key, and a read-only list of gigs and
// approved drafts with "Mark submitted".
//
// Single-user local app, no CDN: the scheduler writes gigs, drafts and
// issues from outside any Next.js request, so every render reads the store.
export const dynamic = "force-dynamic";

const sectionHeading = "font-theme-heading text-xl font-semibold tracking-tight text-theme-text";

/** Gigs shown before "Show more": enough to triage at a glance, without a 50-row wall. */
const VISIBLE_GIGS = 12;

const TIER_STYLE: Record<string, string> = {
  green: "border-theme-ok-border bg-theme-ok-bg text-theme-ok-fg",
  yellow: "border-theme-warn-border bg-theme-warn-bg text-theme-warn-fg",
  red: "border-theme-err-border bg-theme-err-bg text-theme-err-fg",
};

function GigList({ gigs }: { gigs: ReturnType<typeof fallbackGigRows>["rows"] }) {
  return (
    <ul className="mt-3 divide-y divide-theme-surface-border rounded-xl border border-theme-surface-border bg-theme-surface">
      {gigs.map((gig) => (
        <li key={gig.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 text-sm transition-colors hover:bg-theme-surface-raised">
          <span
            className={`inline-flex w-16 shrink-0 justify-center rounded-md border px-1.5 py-0.5 font-theme-mono text-[11px] font-semibold uppercase tracking-wide ${TIER_STYLE[gig.tier] ?? "border-theme-surface-border text-theme-text-dim"}`}
          >
            {gig.tier}
          </span>
          <a href={gig.url} target="_blank" rel="noopener noreferrer" className="min-w-0 flex-1 py-0.5 font-medium text-theme-text hover:underline max-sm:line-clamp-2 max-sm:basis-[calc(100%-5rem)] sm:truncate">
            {gig.title}
          </a>
          {gig.compAnomaly && (
            <span className="whitespace-nowrap rounded border border-theme-warn-border px-2 text-xs text-theme-warn-fg" title={gig.compAnomaly.reason}>
              ⚠ Pay {gig.compAnomaly.status}
            </span>
          )}
          {payMarkers(gig).payUnknown && (
            <span className="whitespace-nowrap rounded border border-theme-surface-border px-2 text-xs text-theme-text-dim" title="The listing posts no pay figure">
              {payMarkers(gig).fractionalPitch ? "Pay unknown · fractional pitch?" : "Pay unknown"}
            </span>
          )}
          {gig.scamAlert && <ScamAlertChip alert={gig.scamAlert} />}
          {howToApplyChips(gig.howToApply).map((chip, i) => (
            <span key={`${chip.label}-${i}`} className="whitespace-nowrap rounded border border-theme-surface-border px-2 text-xs text-theme-text-dim" title={chip.title}>
              {chip.label}
            </span>
          ))}
          <span className="min-w-0 truncate text-xs text-theme-text-dim">
            {[gig.company, gig.sourceId, gig.status].filter(Boolean).join(" · ")}
          </span>
          <OpenInT3Link kind="gig" itemKey={gig.key} label={gig.title} />
        </li>
      ))}
    </ul>
  );
}

const SCAM_TONE_CLASS = {
  danger: "border-theme-err-border text-theme-err-fg",
  warn: "border-theme-warn-border text-theme-warn-fg",
  ok: "border-theme-ok-border text-theme-ok-fg",
  muted: "border-theme-surface-border text-theme-text-dim",
} as const;

/** The counterparty check on a gig row: one plain-text chip, its signals in the tooltip. */
function ScamAlertChip({ alert }: { alert: ScamAlertSummary }) {
  const b = scamAlertBadge(alert);
  return (
    <span className={`whitespace-nowrap rounded border px-2 text-xs ${SCAM_TONE_CLASS[b.tone]}`} title={b.title || undefined}>
      {b.label}
    </span>
  );
}

/** The submit mode, daily cap and kill switch, read raw for the collapsed safety summary. */
function sendingSafety(): { mode: string; dailyCap: number; killSwitch: boolean } {
  const raw = readRawConfig();
  const policy = typeof raw.submitPolicy === "object" && raw.submitPolicy !== null ? (raw.submitPolicy as Record<string, unknown>) : {};
  const autoFire = typeof raw.autoFire === "object" && raw.autoFire !== null ? (raw.autoFire as Record<string, unknown>) : {};
  return {
    mode: typeof policy.default === "string" ? policy.default : "graduated",
    dailyCap: typeof policy.dailyCap === "number" ? policy.dailyCap : DEFAULT_SUBMIT_DAILY_CAP,
    killSwitch: autoFire.killSwitch === true,
  };
}

/** The people to write to today, on top. The texts and approvals are on /two. */
function TwoToday() {
  const ctx = twoTodayContext();
  const today = utcToZonedTime(new Date().toISOString(), ctx.zone).slice(0, 10);
  const toDecide = listRequests({ statuses: ["suggested", "approved", "welcome-ready", "welcome-approved", "replied"] }, ctx)
    .filter((request) => request.status !== "replied" || waitsForAnswer(request, ctx));
  const isPick = (request: (typeof toDecide)[number]) => request.purpose === "daily" && request.day === today && ["suggested", "approved"].includes(request.status);
  const picks = toDecide.filter(isPick);
  const more = toDecide.length - picks.length;
  return (
    <section id="two-for-today" aria-labelledby="two-for-today-heading" className="scroll-mt-28">
      <h2 id="two-for-today-heading" className={sectionHeading}>
        Two for today
      </h2>
      {picks.length === 0 ? (
        <p className="text-sm text-theme-text-dim">
          {ctx.settings.offers.length === 0 ? "Say what you can help with, and GigRadar finds up to two people a day to connect with." : "Nobody is picked today."}{" "}
          <Link className="underline hover:text-theme-text" href="/two">
            {ctx.settings.offers.length === 0 ? "Set it up" : "Open"}
          </Link>
        </p>
      ) : (
        <ul className="mt-3 grid gap-3 md:grid-cols-2">
          {picks.map((request) => {
            const person = getPerson(request.personId, ctx);
            const event = request.eventId === null ? null : getEvent(request.eventId, ctx);
            return (
              <li key={request.id}>
                <Link
                  href="/two"
                  className="block h-full rounded-xl border border-theme-surface-border bg-theme-surface p-4 transition-[border-color,transform] duration-150 ease-out hover:border-theme-surface-border-strong active:scale-[0.98] motion-reduce:transition-none"
                >
                  <span className="block font-medium text-theme-text">{person?.name ?? "Unknown"}</span>
                  <span className="block text-sm text-theme-text-dim">{[person?.role, person?.company?.name].filter(Boolean).join(" at ")}</span>
                  {event && <span className="mt-2 block text-sm text-theme-text">{event.headline}</span>}
                  <span className="mt-2 block text-xs text-theme-text-dim">{request.status === "approved" ? "Approved, ready for you to send" : "Read and approve the note"}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      {more > 0 && (
        <p className="mt-2 text-sm">
          <Link className="underline" href="/two">
            {more === 1 ? "1 more person needs a text from you" : `${more} more people need a text from you`}
          </Link>
        </p>
      )}
    </section>
  );
}

export default async function FallbackPage() {
  const data = await loadConfigPageData();
  const safety = sendingSafety();
  const openIssues = listIssues({ open: true });
  const resolvedIssues = listIssues({ open: false });
  const livingListSnapshot = buildLivingList();
  const { rows: gigRows, total: gigTotal } = fallbackGigRows(listGigs({ unavailable: false }));
  const approved: ApprovedDraftItem[] = listDrafts({ status: "approved" }).flatMap((draft) => {
    const gig = getGig(draft.gigKey);
    if (!gig) return [];
    return [
      {
        gigKey: draft.gigKey,
        title: gig.title,
        company: gig.company,
        url: gig.url,
        approvedAt: draft.approvedAt,
        copyText: formatCopyReadyDraft(draft.content),
      },
    ];
  });

  const greenCount = gigRows.filter((g) => g.tier === "green").length;
  const visibleGigs = gigRows.slice(0, VISIBLE_GIGS);
  const moreGigs = gigRows.slice(VISIBLE_GIGS);
  const summary: { href: string; label: string; value: string; hint: string; tone: "alert" | "calm" }[] = [
    {
      href: "#needs-you",
      label: "Needs you",
      value: String(openIssues.length),
      hint: openIssues.length === 0 ? "All clear" : `open issue${openIssues.length === 1 ? "" : "s"}`,
      tone: openIssues.length > 0 ? "alert" : "calm",
    },
    {
      href: "#approved-drafts",
      label: "Ready to send",
      value: String(approved.length),
      hint: approved.length === 1 ? "approved draft" : "approved drafts",
      tone: "calm",
    },
    {
      href: "#gigs",
      label: "Open gigs",
      value: String(gigTotal),
      hint: `${greenCount} green in view`,
      tone: "calm",
    },
    { href: "/settings", label: "Settings", value: "", hint: "Sources, logins, LLM key, Gmail", tone: "calm" },
  ];

  return (
    <>
      <RenderedProfileMarker />
      <main className="mx-auto flex max-w-6xl flex-col gap-10 p-4 sm:p-6">
        <header className="flex flex-col gap-4">
          <div>
            <h1 className="font-theme-heading text-3xl font-bold tracking-tight text-theme-text">Today</h1>
            <p className="mt-1 max-w-[68ch] text-sm text-theme-text-dim">
              What needs you, what is ready to send, and what the radar found. Day to day, drive it from T3 Code or any MCP
              client (
              <a className="underline hover:text-theme-text" href="https://github.com/mdostal/gigradar/blob/main/docs/mcp-setup.md">
                setup guide
              </a>
              ). {data.subtitle}
            </p>
            <TauriVersionReadout />
          </div>
          <nav aria-label="Today at a glance">
            <ul className="grid grid-cols-2 gap-3 md:grid-cols-4">
              {summary.map((item) => (
                <li key={item.href}>
                  <a
                    href={item.href}
                    className={`flex h-full min-h-20 flex-col justify-between gap-1 rounded-xl border bg-theme-surface p-3 transition-[border-color,transform] duration-150 ease-out hover:border-theme-surface-border-strong active:scale-[0.98] motion-reduce:transition-none ${
                      item.tone === "alert" ? "border-theme-warn-border" : "border-theme-surface-border"
                    }`}
                  >
                    <span className="text-xs font-medium uppercase tracking-wide text-theme-text-dim">{item.label}</span>
                    <span className="flex items-baseline gap-2">
                      {item.value && (
                        <span className="font-theme-heading text-2xl font-bold tabular-nums text-theme-text">{item.value}</span>
                      )}
                      <span className="text-xs text-theme-text-dim">{item.hint}</span>
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        </header>

        <Suspense fallback={null}>
          <SessionAlerts />
        </Suspense>

        <TwoToday />

        <section id="living-list" className="scroll-mt-28">
          <LivingList initialSnapshot={livingListSnapshot} variant="today" />
        </section>

        <section id="needs-you" aria-labelledby="needs-you-heading" className="scroll-mt-28">
          <h2 id="needs-you-heading" className={sectionHeading}>
            Needs you
          </h2>
          <p className="text-sm text-theme-text-dim">
            {openIssues.length === 0 ? "Nothing needs attention right now." : `${openIssues.length} open issue${openIssues.length === 1 ? "" : "s"}, newest first.`}
          </p>
          <IssuesClient open={openIssues} resolved={resolvedIssues} captureEligibleSourceIds={captureEligibleSourceIds()} outageFixes={outageFixes(openIssues)} />
        </section>

        <section id="approved-drafts" aria-labelledby="approved-drafts-heading" className="scroll-mt-28">
          <h2 id="approved-drafts-heading" className={sectionHeading}>
            Ready to send
          </h2>
          <p className="text-sm text-theme-text-dim">
            Approved drafts. Copy one into the real application form, then mark it submitted. Drafts are written and approved
            from T3.
          </p>
          <ApprovedDrafts items={approved} />
        </section>

        <section id="gigs" aria-labelledby="gigs-heading" className="scroll-mt-28">
          <h2 id="gigs-heading" className={sectionHeading}>
            Gigs
          </h2>
          <p className="text-sm text-theme-text-dim">
            {gigTotal === 0
              ? "No open green or yellow gigs yet. Run a sweep from T3 (run_scan) or wait for the scheduler."
              : `${gigTotal} open green and yellow gig${gigTotal === 1 ? "" : "s"}, green first. Filter, explain and act on them from T3.`}
          </p>
          {visibleGigs.length > 0 && <GigList gigs={visibleGigs} />}
          {moreGigs.length > 0 && (
            <details className="group mt-2">
              <summary className="inline-flex min-h-11 cursor-pointer list-none items-center rounded-lg px-3 text-sm font-medium text-theme-accent hover:underline [&::-webkit-details-marker]:hidden">
                <span className="group-open:hidden">Show {moreGigs.length} more</span>
                <span className="hidden group-open:inline">Show fewer</span>
              </summary>
              <GigList gigs={moreGigs} />
            </details>
          )}
        </section>

        <section id="setup" aria-labelledby="setup-heading" className="flex scroll-mt-28 flex-col gap-3">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 id="setup-heading" className={sectionHeading}>
                Sending safety
              </h2>
              <p className="text-sm text-theme-text-dim">
                The kill switch, submit policy and auto-send rules. Sources, logins, the LLM key and Gmail are in{" "}
                <Link className="underline hover:text-theme-text" href="/settings">
                  Settings
                </Link>
                .
              </p>
            </div>
            <Link
              href="/settings"
              className="rounded-md border border-theme-surface-border-strong bg-theme-surface-raised px-3 py-1.5 text-sm font-medium text-theme-text hover:border-theme-accent"
            >
              Open Settings
            </Link>
          </div>
          <section id="settings" aria-labelledby="settings-heading" className="scroll-mt-28">
            <HashDetails
              id="sending-safety-controls"
              openOn={["settings"]}
              defaultOpen={safety.killSwitch}
              summary={<span id="settings-heading">Automation and kill switch</span>}
              hint={
                <>
                  {safety.mode} · cap {safety.dailyCap} ·{" "}
                  <span className={safety.killSwitch ? "font-semibold text-theme-err-fg" : undefined}>
                    kill switch {safety.killSwitch ? "ON" : "off"}
                  </span>
                </>
              }
            >
              <ConfigClient
                initial={data.initial}
                portunusAvailable={data.portunusAvailable}
                sessionReadiness={data.sessionReadiness}
                sourcesWithOpenIssues={data.sourcesWithOpenIssues}
                trackerSourceIds={data.trackerSourceIds}
                accountOffers={data.accountOffers}
                sections={["automation"]}
              />
            </HashDetails>
          </section>
        </section>
        <IncidentChart rows={incidents()} />
      </main>
    </>
  );
}
