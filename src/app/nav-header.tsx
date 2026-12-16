"use client";

// Shared nav header, mounted from src/app/layout.tsx above `{children}`.
// After PANT-1559 the dashboard pages are gone: "/" is the local fallback
// page and the other links are the pages that still have no T3 equivalent.
//
// `"use client"` + usePathname(): active-link highlighting needs the
// current route, which a Server Component can't read.
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { IssuesBadgeInfo } from "./issues-badge";

/** Exported so it's directly assertable in tests without rendering. */
export const NAV_LINKS = [
  { href: "/", label: "Today" },
  { href: "/workboard", label: "Workboard" },
  { href: "/pipeline", label: "Pipeline" },
  { href: "/engagements", label: "Engagements" },
  { href: "/profile", label: "Profile" },
  { href: "/settings", label: "Settings" },
] as const;

const BADGE_COLOR_CLASS: Record<IssuesBadgeInfo["color"], string> = {
  red: "bg-red-700 text-white",
  amber: "bg-amber-700 text-white",
};

/**
 * `issuesBadge` is computed server-side (layout.tsx reads `listIssues()`)
 * and passed down as a plain prop. It sits on the "/" link, where the
 * "Needs you" section lists the issues. `null` (zero open issues) renders
 * no badge at all.
 */
export function NavHeader({ issuesBadge = null }: { issuesBadge?: IssuesBadgeInfo | null }) {
  const pathname = usePathname();
  return (
    <header className="sticky top-0 z-20 h-12 border-b border-brand-border bg-brand-bg/95 backdrop-blur supports-[backdrop-filter]:bg-brand-bg/90">
      <nav
        aria-label="Primary navigation"
        className="mx-auto flex h-full max-w-[88rem] items-center justify-between gap-3 px-4"
      >
        <div className="flex items-center gap-1 overflow-x-auto">
          {NAV_LINKS.map((link) => {
            const active =
              link.href === "/" ? pathname === "/" : pathname?.startsWith(link.href);
            return (
              <Link
                key={link.href}
                href={link.href}
                aria-current={active ? "page" : undefined}
                className={[
                  "flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-sm font-medium transition-colors",
                  active
                    ? "bg-brand-accent/15 text-brand-accent ring-1 ring-inset ring-brand-accent/30"
                    : "text-brand-text-dim hover:bg-brand-bg-elevated hover:text-brand-text",
                ].join(" ")}
              >
                {link.label}
                {link.href === "/" && issuesBadge && (
                  <span
                    aria-label={`${issuesBadge.count} open issue${issuesBadge.count === 1 ? "" : "s"}`}
                    className={`inline-flex min-w-[1.25rem] items-center justify-center rounded-full px-1.5 py-0.5 text-xs font-semibold ${BADGE_COLOR_CLASS[issuesBadge.color]}`}
                  >
                    {issuesBadge.count}
                  </span>
                )}
              </Link>
            );
          })}
        </div>
      </nav>
    </header>
  );
}
