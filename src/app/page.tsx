import { Suspense } from "react";
import { GMAIL_PROVIDER, GMAIL_SEND_PROVIDER } from "@/lib/auth/oauth-providers/gmail";
import { redirectUriFor } from "@/lib/auth/oauth2";
import { readEnvVar } from "@/lib/config/env-store";
import { readRawConfig } from "@/lib/config/save";
import { GMAIL_CLIENT_ID_VAR, GMAIL_CLIENT_SECRET_VAR } from "@/lib/inbox/mailbox-setup";
import { receiptFilingOverview } from "@/lib/inbox/receipt-filing";
import { listIssues } from "@/lib/notify/issues";
import { SOURCE_ORIGINS } from "@/lib/sources/origins";
import { getGig, listDrafts, listGigs } from "@/lib/store";
import { ConfigClient } from "./config/config-client";
import { loadConfigPageData } from "./config/config-data";
import { MailClient } from "./config/mail-client";
import { TauriVersionReadout } from "./config/tauri-version-readout";
import { formatCopyReadyDraft } from "./drafts/drafts-filter";
import { ApprovedDrafts, type ApprovedDraftItem } from "./fallback/approved-drafts";
import { fallbackGigRows } from "./fallback/gig-rows";
import { IssuesClient } from "./issues/issues-client";
import { OpenInT3Link } from "./open-in-t3-link";
import { SessionAlerts } from "./session-alerts";

// The minimal local fallback page (PANT-1559, docs/t3-integration.md "The
// minimal local fallback page"). T3 Code plus the MCP server is the main
// surface; this one page is what still runs with no T3 and no network:
// connections (capture login, Gmail, Google), what needs you, the auto-fire
// rules and kill switch, the LLM key, and a read-only list of gigs and
// approved drafts with "Mark submitted".
//
// Single-user local app, no CDN: the scheduler writes gigs, drafts and
// issues from outside any Next.js request, so every render reads the store.
export const dynamic = "force-dynamic";

/**
 * Sources that can offer an inline "Capture login" on an issue: every
 * `SOURCE_ORIGINS` source, or a custom source declared
 * `settings.customAuth: "browser-session"`. Read from the raw (unresolved)
 * config, never `loadConfig()` (CLAUDE.md, Secret handling).
 */
function captureEligibleSourceIds(): string[] {
  const raw = readRawConfig();
  const sources = Array.isArray(raw.sources) ? raw.sources : [];
  const ids: string[] = [];
  for (const s of sources) {
    if (typeof s !== "object" || s === null) continue;
    const entry = s as Record<string, unknown>;
    const id = typeof entry.id === "string" ? entry.id : undefined;
    if (!id) continue;
    const settings = typeof entry.settings === "object" && entry.settings !== null ? (entry.settings as Record<string, unknown>) : undefined;
    if (id in SOURCE_ORIGINS || settings?.customAuth === "browser-session") ids.push(id);
  }
  return ids;
}

const sectionHeading = "font-theme-heading text-xl font-semibold tracking-tight text-theme-text";

export default async function FallbackPage() {
  const data = await loadConfigPageData();
  const openIssues = listIssues({ open: true });
  const resolvedIssues = listIssues({ open: false });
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

  return (
    <main className="mx-auto flex max-w-5xl flex-col gap-10 p-6">
      <header>
        <h1 className="font-theme-heading text-2xl font-bold tracking-tight text-theme-text">gigradar local page</h1>
        <p className="text-sm text-theme-text-dim">
          Day to day, use gigradar from T3 Code or any MCP client (see docs/mcp-setup.md). This page is the local fallback:
          connections, what needs you, the auto-fire rules and kill switch, the LLM key, and a read-only list of gigs and
          approved drafts. {data.subtitle}
        </p>
        <TauriVersionReadout />
      </header>

      <Suspense fallback={null}>
        <SessionAlerts />
      </Suspense>

      <section id="needs-you" aria-labelledby="needs-you-heading">
        <h2 id="needs-you-heading" className={sectionHeading}>
          Needs you
        </h2>
        <p className="text-sm text-theme-text-dim">
          {openIssues.length === 0 ? "Nothing needs attention right now." : `${openIssues.length} open issue${openIssues.length === 1 ? "" : "s"}.`}
        </p>
        <IssuesClient open={openIssues} resolved={resolvedIssues} captureEligibleSourceIds={captureEligibleSourceIds()} />
      </section>

      <section id="settings" aria-labelledby="settings-heading">
        <h2 id="settings-heading" className={sectionHeading}>
          Connections, automation and LLM key
        </h2>
        <p className="text-sm text-theme-text-dim">
          Everything else in the config (profile, needs, groups, schedule, submit policy) is edited from T3 through the MCP
          tools, or directly in config.json. Saving here keeps those values as they are.
        </p>
        <ConfigClient
          initial={data.initial}
          portunusAvailable={data.portunusAvailable}
          sessionReadiness={data.sessionReadiness}
          sourcesWithOpenIssues={data.sourcesWithOpenIssues}
          trackerSourceIds={data.trackerSourceIds}
          accountOffers={data.accountOffers}
          sections={["connections", "automation", "llm"]}
        />
      </section>

      <section id="mail" aria-labelledby="mail-heading">
        <h2 id="mail-heading" className={sectionHeading}>
          Gmail
        </h2>
        <MailClient
          setup={{
            coverage: data.mail,
            redirectUri: redirectUriFor(GMAIL_PROVIDER),
            sendRedirectUri: redirectUriFor(GMAIL_SEND_PROVIDER),
            schedulingPolicy: data.initial.schedulingPolicy,
            port: process.env.PORT ?? "3000",
            gmailClientSaved: !!readEnvVar(GMAIL_CLIENT_ID_VAR) && !!readEnvVar(GMAIL_CLIENT_SECRET_VAR),
            filing: receiptFilingOverview(data.initial.sources),
          }}
        />
      </section>

      <section id="approved-drafts" aria-labelledby="approved-drafts-heading">
        <h2 id="approved-drafts-heading" className={sectionHeading}>
          Approved drafts
        </h2>
        <p className="text-sm text-theme-text-dim">
          Drafts are written, edited and approved from T3. Copy an approved one into the real application form, then mark it
          submitted here.
        </p>
        <ApprovedDrafts items={approved} />
      </section>

      <section id="gigs" aria-labelledby="gigs-heading">
        <h2 id="gigs-heading" className={sectionHeading}>
          Gigs
        </h2>
        <p className="text-sm text-theme-text-dim">
          {gigTotal === 0
            ? "No open green or yellow gigs yet. Run a sweep from T3 (run_scan) or wait for the scheduler."
            : `Read-only: ${gigRows.length} of ${gigTotal} open green and yellow gig${gigTotal === 1 ? "" : "s"}, green first. Filter, explain and act on them from T3.`}
        </p>
        {gigRows.length > 0 && (
          <ul className="mt-3 divide-y divide-theme-surface-border rounded-lg border border-theme-surface-border bg-theme-surface">
            {gigRows.map((gig) => (
              <li key={gig.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                <span className="w-14 shrink-0 font-theme-mono text-xs uppercase text-theme-text-dim">{gig.tier}</span>
                <a href={gig.url} target="_blank" rel="noopener noreferrer" className="min-w-0 flex-1 truncate font-medium text-theme-text hover:underline">
                  {gig.title}
                </a>
                {gig.compAnomaly && <span className="rounded border px-2 text-xs" title={gig.compAnomaly.reason}>⚠ Pay {gig.compAnomaly.status}</span>}
                {gig.scamAlert && (
                  <span
                    className={`rounded border px-2 text-xs ${gig.scamAlert.userDisposition === "dismissed" ? "opacity-60" : ""}`}
                    title={gig.scamAlert.signals.map((s) => `${s.label}: ${s.detail}`).join(" | ")}
                  >
                    {gig.scamAlert.userDisposition === "dismissed"
                      ? "Dismissed"
                      : gig.scamAlert.verdict === "high_risk"
                        ? "🔴 Scam Alert"
                        : gig.scamAlert.verdict === "caution"
                          ? "🟡 Caution / Verify"
                          : "🟢 Verified"}
                  </span>
                )}
                <span className="truncate text-theme-text-dim">{gig.company ?? ""}</span>
                <span className="font-theme-mono text-xs text-theme-text-dim">{gig.sourceId}</span>
                <span className="font-theme-mono text-xs text-theme-text-dim">{gig.status}</span>
                <OpenInT3Link kind="gig" itemKey={gig.key} label={gig.title} />
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
