import type { Metadata } from "next";
import { Suspense, type ReactNode } from "react";
import { headers } from "next/headers";
import "@fontsource-variable/oxanium";
import "@fontsource-variable/ibm-plex-sans";
import "@fontsource-variable/public-sans";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "@fontsource/ibm-plex-mono/600.css";
import "./globals.css";
import { resolveAppIcon } from "@/lib/app-icons";
import { readRawConfig } from "@/lib/config/save";
import { listIssues } from "@/lib/notify/issues";
import { registerCurrentProcess } from "@/lib/status/code-freshness";
import { resolveUiTheme } from "@/lib/ui-theme";
import { getPluginRegistrySnapshot } from "@/lib/plugins/registry";
import { listEngagements } from "@/lib/store/engagements";
import { detectEngagementDrift } from "@/lib/contracts/drift-detector";
import { listCalendarPlaceholders } from "@/lib/scheduling/calendar-placeholders";
import { AppShell } from "./app-shell";
import { CodeFreshnessBanner } from "./code-freshness-banner";
import { issuesBadgeInfo } from "./issues-badge";
import { UpdateNotifier } from "./update-notifier";
import { DEFAULT_SUBMIT_DAILY_CAP } from "@/lib/apply/submit-policy";

/**
 * Dynamic (not a static `export const metadata`) so the favicon reflects
 * the user's `Config.appIcon` pick (`icon-picker` story) on every request —
 * reads via `readRawConfig()` (config-write-path's save.ts), the same
 * non-resolving, ENOENT-tolerant reader status-strip.ts/config/page.tsx
 * already use. `appIcon` is cosmetic, never a secret, so raw (unresolved)
 * is the correct read here regardless.
 */
export async function generateMetadata(): Promise<Metadata> {
  const raw = readRawConfig();
  const icon = resolveAppIcon(typeof raw.appIcon === "string" ? raw.appIcon : undefined);
  return {
    title: "gigradar",
    description: "Find and interact with fractional/contract engagements.",
    icons: { icon: icon.path },
  };
}

/**
 * Reads open issues directly (a Server Component, unlike NavHeader itself)
 * so the nav badge is real on every navigation. `resolveIssueAction` calls
 * `revalidatePath("/")` after a resolve, so the badge updates without a
 * manual reload.
 */
/**
 * Every configured group's `{id, label}`, tolerant-extracted from the raw
 * (unresolved) config. A missing or malformed `groups` array (first run,
 * no config yet) yields `[]`.
 */
export function extractGroupSummaries(rawConfig: Record<string, unknown>): { id: string; label: string }[] {
  const groups = rawConfig.groups;
  if (!Array.isArray(groups)) return [];
  const result: { id: string; label: string }[] = [];
  for (const g of groups) {
    if (typeof g !== "object" || g === null) continue;
    const { id, label } = g as Record<string, unknown>;
    if (typeof id === "string" && typeof label === "string") result.push({ id, label });
  }
  return result;
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  registerCurrentProcess("dashboard");
  const openIssues = listIssues({ open: true });
  const raw = readRawConfig();
  const theme = resolveUiTheme(raw.uiTheme);
  const pluginRegistry = getPluginRegistrySnapshot();

  let retainerAlertCount = 0;
  try {
    const activeEngagements = listEngagements();
    for (const eng of activeEngagements) {
      if (eng.status === "ended") continue;
      const report = detectEngagementDrift(eng.id);
      if (report && report.findings.length > 0) {
        retainerAlertCount += 1;
      }
    }
  } catch {
    // Store may not be initialized yet in fresh environments.
  }

  const submitPolicy =
    typeof raw.submitPolicy === "object" && raw.submitPolicy !== null
      ? (raw.submitPolicy as Record<string, unknown>)
      : {};
  const submitMode = typeof submitPolicy.defaultMode === "string" ? submitPolicy.defaultMode : "manual";
  const dailyCap = typeof submitPolicy.dailyCap === "number" ? submitPolicy.dailyCap : DEFAULT_SUBMIT_DAILY_CAP;

  let initialEmbedJanus = false;
  try {
    const hdrs = await headers();
    initialEmbedJanus = hdrs.get("x-pantheon-embed")?.toLowerCase() === "janus";
  } catch {
    // Outside request context (e.g. static/test).
  }

  let placeholders: {
    id: string;
    contactName: string;
    organization: string | null;
    windowLabel: string;
    status: string;
    signalKind: string;
    gigKey: string | null;
    prepContext: string | null;
  }[] = [];
  try {
    placeholders = listCalendarPlaceholders({ activeOnly: true, limit: 5 }).map((p) => ({
      id: p.id,
      contactName: p.contactName,
      organization: p.organization,
      windowLabel: p.windowLabel,
      status: p.status,
      signalKind: p.signalKind,
      gigKey: p.gigKey,
      prepContext: p.prepContext,
    }));
  } catch {
    // Store may not be initialized yet in fresh environments.
  }

  const nowStrip = {
    openIssuesCount: openIssues.length,
    retainerAlertCount,
    appliedToday: 0,
    dailyCap,
    submitMode,
    nextCallLabel: placeholders[0] ? `${placeholders[0].contactName} (${placeholders[0].windowLabel})` : null,
    activePluginCount: pluginRegistry.activeCount,
    placeholders,
  };

  return (
    <html
      lang="en"
      data-theme={theme}
    >
      <body className="theme-body min-h-screen antialiased">
        <Suspense fallback={null}>
          <AppShell
            issuesBadge={issuesBadgeInfo(openIssues)}
            nowStrip={nowStrip}
            pluginRegistry={pluginRegistry}
            initialEmbedJanus={initialEmbedJanus}
          >
            <div className="mx-auto max-w-6xl px-4 pt-3 empty:hidden">
              <CodeFreshnessBanner />
            </div>
            {children}
          </AppShell>
        </Suspense>
        <UpdateNotifier />
      </body>
    </html>
  );
}
