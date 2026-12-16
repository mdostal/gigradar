"use client";

import { useState, useTransition } from "react";
import type {
  EntityKind,
  EntityLabel,
  GhostingCohortStats,
  MarketForensicsReport,
  ScamCategory,
  ScamSourceChannel,
} from "@/lib/store/market-forensics";

const ENTITY_KIND_META: Record<
  EntityKind,
  { label: string; badgeClass: string; barClass: string }
> = {
  platform_harvester: {
    label: "Platform Harvester",
    badgeClass:
      "border-theme-err-border bg-theme-err-bg text-theme-err-fg",
    barClass: "bg-brand-red",
  },
  staffing_agency: {
    label: "Staffing Agency",
    badgeClass:
      "border-theme-warn-border bg-theme-warn-bg text-theme-warn-fg",
    barClass: "bg-brand-yellow",
  },
  aggregator: {
    label: "Aggregator",
    badgeClass:
      "border-theme-info-border bg-theme-info-bg text-theme-info-fg",
    barClass: "bg-sky-500",
  },
  employer: {
    label: "Employer",
    badgeClass:
      "border-theme-muted-border bg-theme-muted-bg text-theme-muted-fg",
    barClass: "bg-brand-accent",
  },
};

const SCAM_CATEGORY_META: Record<
  ScamCategory,
  { label: string; shortDesc: string }
> = {
  platform_harvest: {
    label: "Platform Harvest",
    shortDesc: "Bait-and-switch into AI interview or talent-pool farms",
  },
  ghost_repost_loop: {
    label: "Ghost Repost Loop",
    shortDesc: "Chronic multi-ID recycling with zero response",
  },
  impersonation: {
    label: "Impersonation",
    shortDesc: "Spoofed recruiter identity or lookalike brand domain",
  },
  fabricated_company: {
    label: "Fabricated Company",
    shortDesc: "Shell brand or non-existent employer listing",
  },
  pay_to_play: {
    label: "Pay-to-Play",
    shortDesc: "Requires paid tier, fee, or assessment purchase",
  },
  confidential_mode_phish: {
    label: "Confidential Phish",
    shortDesc: "Anonymous mandate fishing for resume/PII",
  },
  agency_blast_ring: {
    label: "Agency Blast Ring",
    shortDesc: "Coordinated agency spam for the same unconfirmed req",
  },
  unnamed_mandate_blast: {
    label: "Unnamed Mandate",
    shortDesc: "Mass outreach claiming exclusive unnamed client",
  },
  aggregator_mislabel: {
    label: "Aggregator Mislabel",
    shortDesc: "Misattributed employer, stale rate, or wrong location",
  },
};

const SCAM_CATEGORY_OPTIONS: ScamCategory[] = [
  "platform_harvest",
  "ghost_repost_loop",
  "impersonation",
  "fabricated_company",
  "pay_to_play",
  "confidential_mode_phish",
  "agency_blast_ring",
  "unnamed_mandate_blast",
  "aggregator_mislabel",
];

function triggerDownload(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

const UNVERIFIED_META = {
  label: "Unverified",
  badgeClass: "border-dashed border-theme-muted-border bg-theme-muted-bg text-theme-muted-fg",
  barClass: "bg-slate-400",
};

/** A kind without stored evidence shows as unverified (the name list only suggests it). */
function labelMeta(label: EntityLabel) {
  if (label.labelStatus === "unverified") {
    return {
      ...UNVERIFIED_META,
      title: `Name list suggests ${ENTITY_KIND_META[label.entityKind].label}; no evidence stored`,
    };
  }
  return { ...ENTITY_KIND_META[label.entityKind], title: label.labelEvidenceRefs.join(", ") };
}

const GHOSTING_SEGMENTS: Array<{
  key: "appliedNoReply" | "expired" | "rejected" | "advanced" | "withdrawn";
  pctKey: "appliedNoReplyPct" | "expiredPct" | "rejectedPct" | "advancedPct" | "withdrawnPct";
  label: string;
  className: string;
}> = [
  {
    key: "appliedNoReply",
    pctKey: "appliedNoReplyPct",
    label: "Applied, no reply",
    className: "bg-slate-500/80 text-white",
  },
  {
    key: "expired",
    pctKey: "expiredPct",
    label: "Expired, no reply",
    className: "bg-amber-500/85 text-slate-950",
  },
  { key: "rejected", pctKey: "rejectedPct", label: "Rejected", className: "bg-rose-500/85 text-white" },
  {
    key: "advanced",
    pctKey: "advancedPct",
    label: "Advanced",
    className: "bg-emerald-500/90 text-slate-950",
  },
  {
    key: "withdrawn",
    pctKey: "withdrawnPct",
    label: "Withdrawn",
    className: "bg-theme-surface-border-strong text-theme-text",
  },
];

function GhostingRow({
  label,
  subtitle,
  stats,
}: {
  label: string;
  subtitle: string;
  stats: GhostingCohortStats;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <div>
          <span className="font-medium text-theme-text">{label}</span>
          <span className="ml-2 text-xs text-theme-text-dim">{subtitle}</span>
        </div>
        <div className="font-theme-mono text-xs text-theme-text-dim">
          {stats.noResponse} of {stats.total} &middot;{" "}
          <span className="font-semibold text-theme-text">{stats.noResponsePct}% no response</span>
        </div>
      </div>

      {stats.total === 0 ? (
        <div className="flex h-7 items-center rounded-md border border-dashed border-theme-surface-border bg-theme-surface-raised px-3 text-xs text-theme-text-faint">
          No applications in this cohort yet
        </div>
      ) : (
        <div
          className="flex h-7 w-full overflow-hidden rounded-md border border-theme-surface-border bg-theme-surface-raised"
          role="img"
          aria-label={`${label}: ${GHOSTING_SEGMENTS.map((seg) => `${stats[seg.pctKey]}% ${seg.label.toLowerCase()}`).join(", ")}`}
        >
          {GHOSTING_SEGMENTS.map((seg) =>
            stats[seg.key] > 0 ? (
              <div
                key={seg.key}
                style={{ width: `${stats[seg.pctKey]}%` }}
                className={`flex items-center justify-center text-[11px] font-semibold transition-all ${seg.className}`}
                title={`${seg.label}: ${stats[seg.key]} (${stats[seg.pctKey]}%)`}
              >
                {stats[seg.pctKey] >= 10 ? `${stats[seg.pctKey]}%` : ""}
              </div>
            ) : null,
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-theme-text-dim">
        {GHOSTING_SEGMENTS.map((seg) => (
          <span key={seg.key}>
            {seg.label}: {stats[seg.key]} ({stats[seg.pctKey]}%)
          </span>
        ))}
        <span className="text-theme-text-faint">Denominator: {stats.denominator}</span>
      </div>
    </div>
  );
}

export function ForensicsView({
  initialReport,
}: {
  initialReport: MarketForensicsReport;
}) {
  const [report, setReport] = useState<MarketForensicsReport>(initialReport);
  const [selectedCategory, setSelectedCategory] = useState<ScamCategory | "all">("all");
  // Exports are anonymized unless the owner asks for names (with evidence).
  const [namedExport, setNamedExport] = useState<boolean>(false);
  const [showIncidentForm, setShowIncidentForm] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  // Log incident form fields
  const [incCategory, setIncCategory] = useState<ScamCategory>("platform_harvest");
  const [incEntity, setIncEntity] = useState("");
  const [incSummary, setIncSummary] = useState("");
  const [incSourceChannel, setIncSourceChannel] = useState<ScamSourceChannel>("email");
  const [incFunnelSource, setIncFunnelSource] = useState("");
  const [incFunnelTarget, setIncFunnelTarget] = useState("");
  const [incSenderDomain, setIncSenderDomain] = useState("");
  const [incEvidence, setIncEvidence] = useState("");
  const [incUrl, setIncUrl] = useState("");

  const handleRefreshChains = () => {
    setFeedback(null);
    startTransition(async () => {
      try {
        const res = await fetch("/api/forensics", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "sync" }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          sync?: { chainsUpserted: number; membersUpserted: number };
          report?: MarketForensicsReport;
          error?: string;
        };
        if (!res.ok || !data.report) {
          setFeedback(data.error ?? "Failed to rebuild repost chains.");
          return;
        }
        setReport(data.report);
        setFeedback(
          `Synced ${data.sync?.chainsUpserted ?? 0} chains (${data.sync?.membersUpserted ?? 0} listing links) in analytics-only mode.`,
        );
      } catch (e) {
        setFeedback(e instanceof Error ? e.message : "Network error while syncing chains.");
      }
    });
  };

  const handleExport = (format: "json" | "markdown") => {
    setFeedback(null);
    startTransition(async () => {
      try {
        const qs = new URLSearchParams({ format });
        if (namedExport) qs.set("named", "1");
        const res = await fetch(`/api/forensics?${qs.toString()}`);
        if (!res.ok) {
          setFeedback(`Failed to export ${format === "json" ? "JSON" : "Markdown"} snapshot.`);
          return;
        }
        const body = await res.text();
        const day = report.generatedAt.slice(0, 10);
        const mode = namedExport ? "named" : "anonymized";
        triggerDownload(
          `gigradar-market-forensics-${mode}-${day}.${format === "json" ? "json" : "md"}`,
          body,
          format === "json" ? "application/json" : "text/markdown; charset=utf-8",
        );
        setFeedback(
          `Downloaded ${mode} Freefall ${format === "json" ? "JSON" : "Markdown"} snapshot.`,
        );
      } catch (e) {
        setFeedback(e instanceof Error ? e.message : "Failed to export snapshot.");
      }
    });
  };

  const handleRecordIncident = (e: React.FormEvent) => {
    e.preventDefault();
    if (!incEntity.trim() || !incSummary.trim()) return;
    setFeedback(null);
    startTransition(async () => {
      try {
        const res = await fetch("/api/forensics", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "record_incident",
            category: incCategory,
            entityName: incEntity.trim(),
            summary: incSummary.trim(),
            sourceChannel: incSourceChannel,
            platformFunnelSource: incFunnelSource.trim() || null,
            platformFunnelTarget: incFunnelTarget.trim() || null,
            senderDomain: incSenderDomain.trim() || null,
            evidenceExcerpt: incEvidence.trim() || null,
            url: incUrl.trim() || null,
            verified: true,
          }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          report?: MarketForensicsReport;
          error?: string;
        };
        if (!res.ok || !data.report) {
          setFeedback(data.error ?? "Failed to log incident.");
          return;
        }
        setReport(data.report);
        setIncEntity("");
        setIncSummary("");
        setIncFunnelSource("");
        setIncFunnelTarget("");
        setIncSenderDomain("");
        setIncEvidence("");
        setIncUrl("");
        setShowIncidentForm(false);
        setFeedback("Recorded verified scam/forensics incident.");
      } catch (e) {
        setFeedback(e instanceof Error ? e.message : "Failed to record incident.");
      }
    });
  };

  const maxExtraUrls = Math.max(
    1,
    ...report.topReposters.map((r) => Math.max(r.extraDuplicateUrls, r.reappearedCount)),
  );

  const visibleIncidents = report.scamTaxonomy.recentIncidents.filter((inc) =>
    selectedCategory === "all" ? true : inc.category === selectedCategory,
  );

  return (
    <main className="mx-auto max-w-[88rem] space-y-6 px-4 py-6">
      {/* Header + Actions */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="font-theme-heading text-2xl font-bold tracking-tight text-theme-text">
              Market Forensics
            </h1>
            <span className="inline-flex items-center rounded-full border border-theme-ok-border bg-theme-ok-bg px-2.5 py-0.5 text-xs font-medium text-theme-ok-fg">
              Analytics-Only &middot; Non-Blocking
            </span>
          </div>
          <p className="text-sm text-theme-text-dim">
            Cross-ID repost chains, pulled &amp; reappeared ghost loops, platform-harvester funnels,
            and verifiable incident receipts. Tracking never blocks re-applying.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="flex cursor-pointer items-center gap-1.5 rounded-md border border-theme-surface-border bg-theme-surface px-2.5 py-1.5 text-xs text-theme-text-dim">
            <input
              type="checkbox"
              checked={namedExport}
              onChange={(e) => setNamedExport(e.target.checked)}
              className="rounded border-theme-surface-border"
            />
            Named export (with evidence)
          </label>
          <button
            type="button"
            onClick={handleRefreshChains}
            disabled={isPending}
            className="rounded-md bg-brand-accent px-3 py-1.5 text-xs font-semibold text-brand-bg transition hover:opacity-90 disabled:opacity-50"
          >
            {isPending ? "Syncing..." : "Refresh Chains"}
          </button>
          <button
            type="button"
            onClick={() => handleExport("json")}
            disabled={isPending}
            className="rounded-md border border-theme-surface-border bg-theme-surface px-3 py-1.5 text-xs font-medium text-theme-text transition hover:bg-theme-surface-raised"
          >
            Export Freefall (JSON)
          </button>
          <button
            type="button"
            onClick={() => handleExport("markdown")}
            disabled={isPending}
            className="rounded-md border border-theme-surface-border bg-theme-surface px-3 py-1.5 text-xs font-medium text-theme-text transition hover:bg-theme-surface-raised disabled:opacity-50"
          >
            Export Freefall (Markdown)
          </button>
          <button
            type="button"
            onClick={() => setShowIncidentForm((v) => !v)}
            className="rounded-md border border-theme-surface-border-strong bg-theme-surface-raised px-3 py-1.5 text-xs font-medium text-theme-text transition hover:border-theme-accent"
          >
            {showIncidentForm ? "Close Form" : "+ Log Incident"}
          </button>
        </div>
      </div>

      {feedback && (
        <div
          role="status"
          className="rounded-md border border-theme-info-border bg-theme-info-bg px-3 py-2 text-xs font-medium text-theme-info-fg"
        >
          {feedback}
        </div>
      )}

      {/* Optional Quick Log Incident Form */}
      {showIncidentForm && (
        <form
          onSubmit={handleRecordIncident}
          className="rounded-xl border border-theme-surface-border bg-theme-surface p-4 shadow-sm"
        >
          <h2 className="text-sm font-semibold text-theme-text">
            Log Verified Forensics / Scam Incident
          </h2>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <label htmlFor="inc-category" className="block text-xs text-theme-text-dim">
                Category
              </label>
              <select
                id="inc-category"
                value={incCategory}
                onChange={(e) => setIncCategory(e.target.value as ScamCategory)}
                className="mt-1 w-full rounded-md border border-theme-surface-border bg-theme-surface-raised px-2.5 py-1.5 text-xs text-theme-text"
              >
                {SCAM_CATEGORY_OPTIONS.map((cat) => (
                  <option key={cat} value={cat}>
                    {SCAM_CATEGORY_META[cat].label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="inc-entity" className="block text-xs text-theme-text-dim">
                Entity / Brand *
              </label>
              <input
                id="inc-entity"
                required
                value={incEntity}
                onChange={(e) => setIncEntity(e.target.value)}
                placeholder="e.g. Crewlia / micro1"
                className="mt-1 w-full rounded-md border border-theme-surface-border bg-theme-surface-raised px-2.5 py-1.5 text-xs text-theme-text"
              />
            </div>
            <div>
              <label htmlFor="inc-channel" className="block text-xs text-theme-text-dim">
                Channel
              </label>
              <select
                id="inc-channel"
                value={incSourceChannel}
                onChange={(e) => setIncSourceChannel(e.target.value as ScamSourceChannel)}
                className="mt-1 w-full rounded-md border border-theme-surface-border bg-theme-surface-raised px-2.5 py-1.5 text-xs text-theme-text"
              >
                <option value="email">Email</option>
                <option value="linkedin">LinkedIn</option>
                <option value="board">Job Board</option>
                <option value="manual">Manual</option>
                <option value="scan">Scan</option>
              </select>
            </div>
            <div>
              <label htmlFor="inc-domain" className="block text-xs text-theme-text-dim">
                Sender Domain (optional; no names or addresses)
              </label>
              <input
                id="inc-domain"
                value={incSenderDomain}
                onChange={(e) => setIncSenderDomain(e.target.value)}
                placeholder="domain.com"
                className="mt-1 w-full rounded-md border border-theme-surface-border bg-theme-surface-raised px-2.5 py-1.5 text-xs text-theme-text"
              />
            </div>
            <div>
              <label htmlFor="inc-funnel-src" className="block text-xs text-theme-text-dim">
                Funnel Source (optional)
              </label>
              <input
                id="inc-funnel-src"
                value={incFunnelSource}
                onChange={(e) => setIncFunnelSource(e.target.value)}
                placeholder="e.g. Crewlia"
                className="mt-1 w-full rounded-md border border-theme-surface-border bg-theme-surface-raised px-2.5 py-1.5 text-xs text-theme-text"
              />
            </div>
            <div>
              <label htmlFor="inc-funnel-dst" className="block text-xs text-theme-text-dim">
                Funnel Target (optional)
              </label>
              <input
                id="inc-funnel-dst"
                value={incFunnelTarget}
                onChange={(e) => setIncFunnelTarget(e.target.value)}
                placeholder="e.g. micro1"
                className="mt-1 w-full rounded-md border border-theme-surface-border bg-theme-surface-raised px-2.5 py-1.5 text-xs text-theme-text"
              />
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="inc-url" className="block text-xs text-theme-text-dim">
                Reference URL (optional)
              </label>
              <input
                id="inc-url"
                value={incUrl}
                onChange={(e) => setIncUrl(e.target.value)}
                placeholder="https://..."
                className="mt-1 w-full rounded-md border border-theme-surface-border bg-theme-surface-raised px-2.5 py-1.5 text-xs text-theme-text"
              />
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="inc-summary" className="block text-xs text-theme-text-dim">
                Summary *
              </label>
              <input
                id="inc-summary"
                required
                value={incSummary}
                onChange={(e) => setIncSummary(e.target.value)}
                placeholder="Concise factual summary of the bait-and-switch or ghost pattern"
                className="mt-1 w-full rounded-md border border-theme-surface-border bg-theme-surface-raised px-2.5 py-1.5 text-xs text-theme-text"
              />
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="inc-evidence" className="block text-xs text-theme-text-dim">
                Evidence Excerpt (optional)
              </label>
              <input
                id="inc-evidence"
                value={incEvidence}
                onChange={(e) => setIncEvidence(e.target.value)}
                placeholder="Quoted line from outreach, redirect host, or listing note"
                className="mt-1 w-full rounded-md border border-theme-surface-border bg-theme-surface-raised px-2.5 py-1.5 text-xs text-theme-text"
              />
            </div>
          </div>
          <div className="mt-3 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowIncidentForm(false)}
              className="rounded-md border border-theme-surface-border px-3 py-1.5 text-xs text-theme-text-dim hover:text-theme-text"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isPending}
              className="rounded-md bg-brand-accent px-3 py-1.5 text-xs font-semibold text-brand-bg hover:opacity-90 disabled:opacity-50"
            >
              Save Incident
            </button>
          </div>
        </form>
      )}

      {/* 4 KPI Cards */}
      <section aria-label="Key Market Forensics Metrics" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-theme-surface-border bg-theme-surface p-4 shadow-sm">
          <p className="text-xs font-medium uppercase tracking-wider text-theme-text-dim">
            Listings Pulled
          </p>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="font-theme-mono text-2xl font-bold text-theme-text">
              {report.kpis.unavailableCount.toLocaleString()}
            </span>
            <span className="rounded bg-theme-warn-bg px-1.5 py-0.5 font-theme-mono text-xs font-semibold text-theme-warn-fg">
              {report.kpis.unavailablePct}%
            </span>
          </div>
          <p className="mt-1 text-xs text-theme-text-faint">
            of {report.kpis.totalGigs.toLocaleString()} tracked gigs marked unavailable
          </p>
        </div>

        <div className="rounded-xl border border-theme-surface-border bg-theme-surface p-4 shadow-sm">
          <p className="text-xs font-medium uppercase tracking-wider text-theme-text-dim">
            Pulled &amp; Reappeared
          </p>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="font-theme-mono text-2xl font-bold text-theme-text">
              {report.kpis.reappearedCount.toLocaleString()}
            </span>
            <span className="rounded bg-theme-err-bg px-1.5 py-0.5 font-theme-mono text-xs font-semibold text-theme-err-fg">
              {report.kpis.reappearedPct}%
            </span>
          </div>
          <p className="mt-1 text-xs text-theme-text-faint">
            same listing ID vanished then came back live
          </p>
        </div>

        <div className="rounded-xl border border-theme-surface-border bg-theme-surface p-4 shadow-sm">
          <p className="text-xs font-medium uppercase tracking-wider text-theme-text-dim">
            Multi-ID Reposts
          </p>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="font-theme-mono text-2xl font-bold text-theme-text">
              {report.kpis.multiUrlRoleCount.toLocaleString()}
            </span>
            <span className="rounded bg-theme-info-bg px-1.5 py-0.5 font-theme-mono text-xs font-semibold text-theme-info-fg">
              {report.kpis.totalRepostChains} chains
            </span>
          </div>
          <p className="mt-1 text-xs text-theme-text-faint">
            roles reposted under 2+ distinct URLs/IDs
          </p>
        </div>

        <div className="rounded-xl border border-theme-surface-border bg-theme-surface p-4 shadow-sm">
          <p className="text-xs font-medium uppercase tracking-wider text-theme-text-dim">
            Platform-Harvester Apps
          </p>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="font-theme-mono text-2xl font-bold text-theme-text">
              {report.kpis.platformHarvesterApps.toLocaleString()}
            </span>
            <span className="rounded bg-theme-err-bg px-1.5 py-0.5 font-theme-mono text-xs font-semibold text-theme-err-fg">
              {report.kpis.platformHarvesterGigs} gigs
            </span>
          </div>
          <p className="mt-1 text-xs text-theme-text-faint">
            sent into talent-pool &amp; AI-interview harvesters
          </p>
        </div>
      </section>

      {/* Main 2-column Charts Grid */}
      <div className="grid gap-6 lg:grid-cols-2">
        {/* Horizontal Bar Chart: Top Repeat-Reposting Companies */}
        <section className="rounded-xl border border-theme-surface-border bg-theme-surface p-5 shadow-sm">
          <div className="flex items-baseline justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-theme-text">
                Top Repeat-Reposting Entities
              </h2>
              <p className="text-xs text-theme-text-dim">
                Ranked by extra duplicate URLs beyond initial posting (`distinct_url_count - 1`)
              </p>
            </div>
            <span className="font-theme-mono text-xs text-theme-text-faint">
              Top {report.topReposters.length}
            </span>
          </div>

          {report.topReposters.length === 0 ? (
            <p className="mt-6 rounded-lg border border-dashed border-theme-surface-border p-6 text-center text-sm text-theme-text-dim">
              No repeat-reposting chains synced yet. Click <strong>Refresh Chains</strong> to scan
              your local gig store.
            </p>
          ) : (
            <div className="mt-4 space-y-3">
              {report.topReposters.map((row) => {
                const meta = labelMeta(row);
                const barValue = Math.max(row.extraDuplicateUrls, row.reappearedCount);
                const widthPct = Math.max(6, Math.round((barValue / maxExtraUrls) * 100));
                return (
                  <div key={row.normCompany} className="space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-semibold text-theme-text">
                          {row.company}
                        </span>
                        <span
                          title={meta.title}
                          className={`inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[10px] font-medium ${meta.badgeClass}`}
                        >
                          {meta.label}
                        </span>
                      </div>
                      <div className="shrink-0 font-theme-mono text-[11px] text-theme-text-dim">
                        <span className="font-semibold text-theme-text">
                          +{row.extraDuplicateUrls} URLs
                        </span>{" "}
                        &middot; {row.roleCount} {row.roleCount === 1 ? "role" : "roles"}
                        {row.reappearedCount > 0 ? ` · ${row.reappearedCount} reappeared` : ""}
                      </div>
                    </div>
                    <div className="h-2.5 w-full overflow-hidden rounded-full bg-theme-surface-raised">
                      <div
                        style={{ width: `${widthPct}%` }}
                        className={`h-full rounded-full ${meta.barClass} transition-all`}
                      />
                    </div>
                    <div className="flex gap-3 text-[11px] text-theme-text-faint">
                      <span>Apps: {row.applicationsCount}</span>
                      <span>Interviews: {row.interviewCount}</span>
                      <span>Rejections: {row.rejectionCount}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Stacked Bar Comparison Chart: Ghosting Rate */}
        <section className="rounded-xl border border-theme-surface-border bg-theme-surface p-5 shadow-sm">
          <div>
            <h2 className="text-base font-semibold text-theme-text">
              Ghosting: No Response / All Applications
            </h2>
            <p className="text-xs text-theme-text-dim">
              Every application without a reply counts, including listings pulled without a reply;
              no waiting period. Withdrawn applications are neither ghosting nor a reply.
            </p>
          </div>

          <div className="mt-4">
            <GhostingRow
              label="All applications"
              subtitle="the headline"
              stats={report.ghosting}
            />
          </div>

          {/* Legend */}
          <div className="mt-3 flex flex-wrap gap-3 text-xs text-theme-text-dim">
            {GHOSTING_SEGMENTS.map((seg) => (
              <span key={seg.key} className="inline-flex items-center gap-1.5">
                <span className={`h-2.5 w-2.5 rounded-sm ${seg.className}`} />
                {seg.label}
              </span>
            ))}
          </div>

          <h3 className="mt-6 text-xs font-semibold uppercase tracking-wider text-theme-text-dim">
            By days since applying (breakdown, not a filter)
          </h3>
          <div className="mt-3 space-y-4">
            {report.ghosting.byAgeBand.map((band) => (
              <GhostingRow
                key={band.band}
                label={band.band === "unknown" ? "Unknown date" : `${band.band} days`}
                subtitle="since applying"
                stats={band}
              />
            ))}
          </div>

          <h3 className="mt-6 text-xs font-semibold uppercase tracking-wider text-theme-text-dim">
            By listing behavior (each application in one cohort)
          </h3>
          <div className="mt-3 space-y-5">
            <GhostingRow
              label="Same-ID Reappeared"
              subtitle="Exact listing vanished then returned"
              stats={report.ghostingComparison.sameIdReappeared}
            />
            <GhostingRow
              label="Multi-ID Reposted"
              subtitle="Role posted under 2+ URLs/IDs"
              stats={report.ghostingComparison.multiIdReposted}
            />
            <GhostingRow
              label="Single Posting"
              subtitle="One URL, never reappeared"
              stats={report.ghostingComparison.singlePosting}
            />
          </div>
        </section>
      </div>

      {/* Platform-Harvester / Talent-Pool Trap Panel */}
      <section className="rounded-xl border border-theme-surface-border bg-theme-surface p-5 shadow-sm">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-theme-text">
              Platform-Harvester &amp; Talent-Pool Trap Breakdown
            </h2>
            <p className="text-xs text-theme-text-dim">
              Bait-and-switch outreach funnels (e.g. Crewlia &rarr; micro1, Begun &rarr; Mercor) and
              per-platform application footprint
            </p>
          </div>
          <span className="font-theme-mono text-xs text-theme-text-faint">
            {report.platformHarvesterFunnels.funnels.length} funnels &middot;{" "}
            {report.platformHarvesterFunnels.platforms.length} platforms
          </span>
        </div>

        {/* Observed Funnel Chains */}
        {report.platformHarvesterFunnels.funnels.length > 0 && (
          <div className="mt-4">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-theme-text-dim">
              Observed Bait-and-Switch Funnels
            </h3>
            <div className="mt-2 flex flex-wrap gap-2">
              {report.platformHarvesterFunnels.funnels.map((f) => (
                <div
                  key={`${f.source}->${f.target}`}
                  className="inline-flex items-center gap-2 rounded-lg border border-theme-err-border bg-theme-err-bg px-3 py-1.5 text-xs text-theme-err-fg"
                >
                  <span className="font-semibold">{f.source}</span>
                  <span aria-hidden="true">&rarr;</span>
                  <span className="font-semibold">{f.target}</span>
                  <span className="rounded bg-black/15 px-1.5 py-0.5 font-theme-mono text-[11px]">
                    {f.incidentCount}x
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Per-Platform Table */}
        {report.platformHarvesterFunnels.platforms.length === 0 ? (
          <p className="mt-4 rounded-lg border border-dashed border-theme-surface-border p-4 text-sm text-theme-text-dim">
            No platform-harvester gigs, applications, or incidents recorded yet.
          </p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-theme-surface-border text-theme-text-dim">
                  <th scope="col" className="py-2 pr-3 font-medium">Platform</th>
                  <th scope="col" className="px-3 py-2 font-medium">Label</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Listings</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Apps Sent</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Tracked Chains</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Reappeared</th>
                  <th scope="col" className="pl-3 py-2 text-right font-medium">Logged Incidents</th>
                </tr>
              </thead>
              <tbody>
                {report.platformHarvesterFunnels.platforms.map((p) => (
                  <tr
                    key={p.normCompany}
                    className="border-b border-theme-surface-border/60 text-theme-text"
                  >
                    <td className="py-2 pr-3 font-semibold">{p.platform}</td>
                    <td className="px-3 py-2">
                      <span
                        title={labelMeta(p).title}
                        className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-medium ${labelMeta(p).badgeClass}`}
                      >
                        {labelMeta(p).label}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-right font-theme-mono">{p.gigCount}</td>
                    <td className="px-3 py-2 text-right font-theme-mono">{p.appCount}</td>
                    <td className="px-3 py-2 text-right font-theme-mono">{p.chainCount}</td>
                    <td className="px-3 py-2 text-right font-theme-mono">{p.reappearedCount}</td>
                    <td className="pl-3 py-2 text-right font-theme-mono">{p.incidentCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Fraud / Scam / Weirdness Taxonomy + Verifiable Receipts */}
      <section className="rounded-xl border border-theme-surface-border bg-theme-surface p-5 shadow-sm">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-theme-text">
              Fraud, Scam &amp; Market-Weirdness Taxonomy
            </h2>
            <p className="text-xs text-theme-text-dim">
              Select a category card to filter the verified incident receipts ledger
            </p>
          </div>
          {selectedCategory !== "all" && (
            <button
              type="button"
              onClick={() => setSelectedCategory("all")}
              className="text-xs font-medium text-theme-accent hover:underline"
            >
              Show all categories ({report.scamTaxonomy.recentIncidents.length})
            </button>
          )}
        </div>

        {/* Taxonomy Grid */}
        <div className="mt-4 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {report.scamTaxonomy.byCategory.map((item) => {
            const meta = SCAM_CATEGORY_META[item.category];
            const active = selectedCategory === item.category;
            return (
              <button
                key={item.category}
                type="button"
                onClick={() =>
                  setSelectedCategory(active ? "all" : item.category)
                }
                className={[
                  "rounded-lg border p-3 text-left transition",
                  active
                    ? "border-theme-accent bg-theme-accent/10"
                    : "border-theme-surface-border bg-theme-surface-raised hover:border-theme-surface-border-strong",
                ].join(" ")}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-theme-text">
                    {meta.label}
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 font-theme-mono text-xs font-semibold ${
                      item.count > 0
                        ? "bg-theme-err-bg text-theme-err-fg"
                        : "bg-theme-muted-bg text-theme-muted-fg"
                    }`}
                  >
                    {item.count}
                  </span>
                </div>
                <p className="mt-1 text-[11px] text-theme-text-dim">
                  {meta.shortDesc}
                </p>
              </button>
            );
          })}
        </div>

        {/* Verifiable Incident Receipts Table */}
        <div className="mt-5">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-theme-text-dim">
            Verified Incident Receipts ({visibleIncidents.length})
          </h3>
          {visibleIncidents.length === 0 ? (
            <p className="mt-3 rounded-lg border border-dashed border-theme-surface-border p-4 text-sm text-theme-text-dim">
              No verified incidents match this filter. Use <strong>+ Log Incident</strong> or the{" "}
              <code className="font-theme-mono text-xs">record_scam_incident</code> MCP tool to
              record receipts.
            </p>
          ) : (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-theme-surface-border text-theme-text-dim">
                    <th scope="col" className="py-2 pr-3 font-medium">Date</th>
                    <th scope="col" className="px-3 py-2 font-medium">Category</th>
                    <th scope="col" className="px-3 py-2 font-medium">Entity / Funnel</th>
                    <th scope="col" className="px-3 py-2 font-medium">Channel / Sender</th>
                    <th scope="col" className="pl-3 py-2 font-medium">Summary &amp; Evidence</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleIncidents.map((inc) => (
                    <tr
                      key={inc.id}
                      className="border-b border-theme-surface-border/60 align-top text-theme-text"
                    >
                      <td className="whitespace-nowrap py-2.5 pr-3 font-theme-mono text-theme-text-dim">
                        {inc.occurredAt.slice(0, 10)}
                      </td>
                      <td className="px-3 py-2.5">
                        <span className="inline-flex rounded border border-theme-err-border bg-theme-err-bg px-1.5 py-0.5 text-[11px] font-medium text-theme-err-fg">
                          {SCAM_CATEGORY_META[inc.category].label}
                        </span>
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="font-semibold text-theme-text">{inc.entityName}</div>
                        {inc.platformFunnelSource && inc.platformFunnelTarget && (
                          <div className="mt-0.5 font-theme-mono text-[11px] text-theme-warn-fg">
                            {inc.platformFunnelSource} &rarr; {inc.platformFunnelTarget}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-theme-text-dim">
                        <div className="capitalize">{inc.sourceChannel}</div>
                        {inc.senderDomain && (
                          <div className="font-theme-mono text-[11px] text-theme-text-faint">
                            {inc.senderDomain}
                          </div>
                        )}
                      </td>
                      <td className="pl-3 py-2.5">
                        <div className="text-theme-text">{inc.summary}</div>
                        {inc.evidenceExcerpt && (
                          <blockquote className="mt-1 border-l-2 border-theme-surface-border-strong pl-2 text-[11px] italic text-theme-text-dim">
                            {inc.evidenceExcerpt}
                          </blockquote>
                        )}
                        {inc.url && (
                          <a
                            href={inc.url}
                            target="_blank"
                            rel="noreferrer"
                            className="mt-1 inline-block text-[11px] text-theme-accent hover:underline"
                          >
                            View source link &rarr;
                          </a>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </main>
  );
}
