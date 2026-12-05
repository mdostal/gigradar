// config-dashboard-and-section-pages story: the single source of truth for
// the 6 real config sections — shared between the collapsible sidebar
// (config-sidebar.tsx) and the dashboard home's card grid (page.tsx) so
// the two navigation surfaces can never drift out of sync with each other.
//
// config-detail-and-scan-hardening epic, config-dashboard-rich-cards story:
// `summary()` (a single line) replaced by `details()` (a real, multi-row
// breakdown) — owner's own screenshot comparison against the approved
// "Concept C" design: the shipped cards were far sparser than what was
// designed and confirmed ("this is what i asked for -- not [this]").
// Every row here traces to a real field on `ConfigPageData` — nothing
// fabricated, nothing hardcoded, matching the reasoning `status()` already
// used before this story.
import type { ConfigSection } from "./config-client";
import type { ConfigPageData } from "./config-data";
import { computeProfileComplete, computeSourceCounts } from "@/lib/status/status-strip";
import { describeCron } from "@/lib/schedule/describe-cron";
import {
  DEFAULT_HIDE_OUT_OF_BAND_BY_DEFAULT,
  DEFAULT_NEAR_BAND_TOLERANCE_PCT,
  resolveHideOutOfBandByDefault,
  resolveNearBandTolerancePct,
} from "@/lib/matching/match-band";
import type { EngagementProfile } from "@/lib/types";

export interface ConfigDetailRow {
  label: string;
  value: string;
}

export interface ConfigSectionMeta {
  id: ConfigSection;
  label: string;
  href: string;
  /** Real, computed detail rows — one line each, shown on the dashboard card. Never a placeholder or fabricated value. */
  details: (data: ConfigPageData) => ConfigDetailRow[];
  /** "ok" (checkmark), "warn" (amber, needs a look), "danger" (Auto-fire's own distinct treatment), "neutral" (nothing to flag either way, e.g. Appearance). */
  status: (data: ConfigPageData) => "ok" | "warn" | "danger" | "neutral";
}

/** "$150+/hr" for an hourly profile, "$250k-$400k TC" for a salaried one — real minRate/highRate, never invented numbers. */
function formatRateRange(profile: EngagementProfile): string {
  if (profile.rateUnit === "year") {
    const fmtK = (n: number) => `$${Math.round(n / 1000)}k`;
    return profile.highRate > profile.minRate ? `${fmtK(profile.minRate)}-${fmtK(profile.highRate)} TC` : `${fmtK(profile.minRate)}+ TC`;
  }
  return profile.highRate > profile.minRate ? `$${profile.minRate}-${profile.highRate}/hr` : `$${profile.minRate}+/hr`;
}

/** One row per group's real rate range(s) — a group can carry more than one engagement profile, each formatted and joined. */
function groupRateSummary(profiles: readonly EngagementProfile[]): string {
  if (profiles.length === 0) return "no rate profile configured";
  return profiles.map(formatRateRange).join(" / ");
}

export const CONFIG_SECTIONS: readonly ConfigSectionMeta[] = [
  {
    id: "profile",
    label: "Profile",
    href: "/config/profile",
    details: (data) => {
      const p = data.initial.profile;
      // resume-management-discoverable-from-dashboard story: a live simman
      // exploration of the real running Config Dashboard found zero
      // indication anywhere that resume management (PR #181) exists -- the
      // upload/list/remove UI lives inside this same Profile section's own
      // detail page, but nothing on the card summary hinted at it. Shown
      // unconditionally (unlike Rate anchor/Home base/Timezone below, which
      // only appear once set) so an empty state ("No resume on file yet")
      // is itself the discoverability signal, same convention Sources'
      // "Configured: N" and Groups' "None configured" already use.
      const resumeCount = data.initial.applyProfile?.resumes?.length ?? 0;
      const resumeRow: ConfigDetailRow = {
        label: "Resumes",
        value: resumeCount > 0 ? `${resumeCount} on file` : "No resume on file yet",
      };
      if (!p.name) return [{ label: "Name", value: "Not filled in yet" }, resumeRow];
      const rows: ConfigDetailRow[] = [
        { label: "Name", value: p.name },
        { label: "Roles", value: p.roles.slice(0, 2).join(", ") || "None set" },
      ];
      if (data.initial.applyProfile?.rateAnchor) rows.push({ label: "Rate anchor", value: `$${data.initial.applyProfile.rateAnchor}/hr` });
      if (p.homeBase?.city) rows.push({ label: "Home base", value: p.homeBase.city });
      if (p.timezone) rows.push({ label: "Timezone", value: p.timezone });
      rows.push(resumeRow);
      return rows;
    },
    status: (data) => (computeProfileComplete(data.initial as unknown as Record<string, unknown>) ? "ok" : "warn"),
  },
  {
    id: "sources",
    label: "Sources",
    href: "/config/sources",
    details: (data) => {
      const { configured } = computeSourceCounts(data.initial as unknown as Record<string, unknown>);
      const readiness = Object.values(data.sessionReadiness);
      const healthy = readiness.filter((r) => r === "connected" || r === "no-login-needed").length;
      const needsLogin = readiness.filter((r) => r === "needs-login").length;
      const rows: ConfigDetailRow[] = [{ label: "Configured", value: String(configured) }];
      if (readiness.length > 0) {
        rows.push({ label: "Healthy", value: String(healthy) });
        if (needsLogin > 0) rows.push({ label: "Needs login", value: String(needsLogin) });
      }
      return rows;
    },
    status: (data) => (computeSourceCounts(data.initial as unknown as Record<string, unknown>).needingAttention > 0 ? "warn" : "ok"),
  },
  {
    // PANT-1941: every board, network and public profile the owner keeps
    // an account on. Per-account health needs a session check per source,
    // so it is shown on the page itself; the card shows what config holds.
    id: "accounts",
    label: "Accounts",
    href: "/config/accounts",
    details: (data) => {
      const accounts = data.initial.accounts ?? [];
      const rows: ConfigDetailRow[] = [
        { label: "Accounts", value: accounts.length > 0 ? String(accounts.length) : "None recorded yet" },
      ];
      const programs = accounts.reduce((n, a) => n + (a.programs?.length ?? 0), 0);
      if (programs > 0) rows.push({ label: "Programs joined", value: String(programs) });
      if (data.accountOffers.length > 0) {
        rows.push({ label: "No account entry", value: data.accountOffers.map((o) => o.label).join(", ") });
      }
      return rows;
    },
    status: (data) => {
      if (data.accountOffers.length > 0) return "warn";
      return (data.initial.accounts ?? []).length > 0 ? "ok" : "neutral";
    },
  },
  {
    id: "mail",
    label: "Mail",
    href: "/config/mail",
    details: (data) => {
      const { mailboxes, connected, unreadAddresses } = data.mail;
      if (mailboxes.length === 0) return [{ label: "Mailboxes", value: "None connected" }];
      const needsSignIn = mailboxes.filter((m) => m.enabled && m.state === "needs-sign-in").length;
      const rows: ConfigDetailRow[] = [{ label: "Mailboxes", value: `${connected} of ${mailboxes.length} connected` }];
      if (needsSignIn > 0) rows.push({ label: "Needs sign-in", value: String(needsSignIn) });
      if (unreadAddresses.length > 0) rows.push({ label: "Addresses not read", value: String(unreadAddresses.length) });
      return rows;
    },
    // Nothing to flag while there are no applications to hear back about.
    status: (data) => {
      const { mailboxes, outcomesUnread, unreadAddresses } = data.mail;
      if (outcomesUnread || unreadAddresses.length > 0) return "warn";
      if (mailboxes.some((m) => m.enabled && m.state !== "connected")) return "warn";
      return mailboxes.length > 0 ? "ok" : "neutral";
    },
  },
  {
    id: "groups",
    label: "Groups & Needs",
    href: "/config/groups",
    details: (data) => {
      if (data.initial.groups.length === 0) return [{ label: "Groups", value: "None configured" }];
      return data.initial.groups.map((g) => ({
        label: g.label,
        value: `${groupRateSummary(g.needs.engagementProfiles)} · AI-verify ${g.aiVerify ? "on" : "off"}`,
      }));
    },
    status: (data) => (data.initial.groups.every((g) => g.needs.engagementProfiles.length > 0) ? "ok" : "warn"),
  },
  {
    id: "match-quality",
    label: "Match Quality",
    href: "/config/match-quality",
    details: (data) => {
      if (data.initial.groups.length === 0) return [{ label: "Match Quality", value: "None configured" }];
      return data.initial.groups.map((g) => ({
        label: g.label,
        value: `${resolveNearBandTolerancePct(g)}% tolerance · hide out-of-band ${resolveHideOutOfBandByDefault(g) ? "on" : "off"}`,
      }));
    },
    // "neutral" (nothing to flag) when every group's RESOLVED values still
    // match the documented defaults; "ok" once at least one group's real
    // value actually differs. Compares resolved values, not
    // `matchQuality`'s mere presence (grill-pass fix) -- match-quality-
    // client.tsx's Save always writes a full object for every group, so a
    // no-op Save (defaults, re-saved unchanged) must never flip this to
    // "ok" -- same "distinguishable from an untouched default" signal
    // Automation's own status() already gives kill-switch/rules.
    status: (data) =>
      data.initial.groups.some(
        (g) => resolveNearBandTolerancePct(g) !== DEFAULT_NEAR_BAND_TOLERANCE_PCT || resolveHideOutOfBandByDefault(g) !== DEFAULT_HIDE_OUT_OF_BAND_BY_DEFAULT,
      )
        ? "ok"
        : "neutral",
  },
  {
    id: "rank-buckets",
    label: "Rank Buckets",
    href: "/config/rank-buckets",
    details: (data) => {
      if (data.initial.groups.length === 0) return [{ label: "Rank Buckets", value: "None configured" }];
      return data.initial.groups.map((g) => {
        const buckets = g.rankBuckets ?? [];
        if (buckets.length === 0) return { label: g.label, value: "No buckets configured" };
        return {
          label: g.label,
          value: `${buckets.map((b) => b.label).join(", ")}${g.rankBucketAiOverlay ? " · AI overlay on" : ""}`,
        };
      });
    },
    status: (data) => (data.initial.groups.some((g) => (g.rankBuckets ?? []).length > 0) ? "ok" : "neutral"),
  },
  {
    id: "schedule",
    label: "Schedule",
    href: "/config/schedule",
    details: (data) => {
      if (!data.initial.schedule) return [{ label: "Schedule", value: "Not set — runs on-demand only" }];
      const described = describeCron(data.initial.schedule);
      return [{ label: described ? "Runs" : "Cron", value: described ?? data.initial.schedule }];
    },
    status: (data) => (data.initial.schedule ? "ok" : "neutral"),
  },
  {
    id: "automation",
    label: "Automation",
    href: "/config/automation",
    details: (data) => {
      const rules = data.initial.autoFire?.rules ?? [];
      const armed = rules.filter((r) => r.enabled).length;
      const killSwitch = data.initial.autoFire?.killSwitch ?? false;
      return [
        { label: "Kill switch", value: killSwitch ? "Engaged — nothing can fire" : "Off" },
        { label: "Rules", value: `${armed} of ${rules.length} armed` },
      ];
    },
    status: (data) => {
      const rules = data.initial.autoFire?.rules ?? [];
      const armed = rules.some((r) => r.enabled);
      return armed && !data.initial.autoFire?.killSwitch ? "danger" : "neutral";
    },
  },
  {
    id: "appearance",
    label: "Appearance",
    href: "/config/appearance",
    details: () => [{ label: "Appearance", value: "Icon & theme" }],
    status: () => "neutral",
  },
] as const;
