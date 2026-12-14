import type { Metadata } from "next";
import type { ReactNode } from "react";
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
import { CodeFreshnessBanner } from "./code-freshness-banner";
import { ImportStatus } from "./import-status";
import { issuesBadgeInfo } from "./issues-badge";
import { NavHeader } from "./nav-header";
import { UpdateNotifier } from "./update-notifier";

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

export default function RootLayout({ children }: { children: ReactNode }) {
  registerCurrentProcess("dashboard");
  const openIssues = listIssues({ open: true });
  const raw = readRawConfig();
  const theme = resolveUiTheme(raw.uiTheme);
  return (
    <html
      lang="en"
      data-theme={theme}
    >
      <body className="theme-body min-h-screen antialiased">
        <div className="mx-auto max-w-[88rem] px-6 pt-6">
          <CodeFreshnessBanner />
          <ImportStatus />
        </div>
        <NavHeader issuesBadge={issuesBadgeInfo(openIssues)} />
        {children}
        <UpdateNotifier />
      </body>
    </html>
  );
}
