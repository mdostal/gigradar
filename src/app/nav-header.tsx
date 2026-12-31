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
import { SearchProfileSwitcher, type SearchProfileNav } from "./search-profile-switcher";

/** Exported so it's directly assertable in tests without rendering. */
export const NAV_LINKS = [
  { href: "/", label: "Today" },
  { href: "/two", label: "Two for today" },
  { href: "/inbox", label: "Inbox" },
  { href: "/pipeline", label: "Pipeline" },
  { href: "/engagements", label: "Engagements" },
  { href: "/in-person", label: "In person" },
  { href: "/avenues", label: "Other Avenues" },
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
 *
 * `searchProfiles` (#660) is set only when the install runs more than one
 * search; the switcher then names the profile every page shows.
 */
export function NavHeader({
  issuesBadge = null,
  searchProfiles = null,
}: {
  issuesBadge?: IssuesBadgeInfo | null;
  searchProfiles?: SearchProfileNav | null;
}) {
  const pathname = usePathname();
  return (
    <header className="sticky top-0 z-20 h-12 border-b border-brand-border bg-brand-bg/95 backdrop-blur supports-[backdrop-filter]:bg-brand-bg/90">
      <nav
        aria-label="Primary navigation"
        className="mx-auto flex h-full max-w-6xl items-center justify-between gap-3 px-4"
      >
        <div className="-mx-1 flex min-w-0 items-center gap-0.5 overflow-x-auto px-1 [scrollbar-width:none] max-sm:pr-6 max-sm:[mask-image:linear-gradient(to_right,#000_calc(100%-1.5rem),transparent)] sm:gap-1">
          {NAV_LINKS.map((link) => {
            const active =
              link.href === "/" ? pathname === "/" : pathname?.startsWith(link.href);
            return (
              <Link
                key={link.href}
                href={link.href}
                aria-current={active ? "page" : undefined}
                className={[
                  "flex min-h-9 shrink-0 max-sm:min-h-11 items-center gap-1.5 rounded-md px-2 py-1 text-[13px] font-medium transition-colors motion-reduce:transition-none sm:px-2.5 sm:text-sm",
                  active
                    ? "bg-brand-accent/15 text-theme-text ring-1 ring-inset ring-brand-accent/40"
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
        {searchProfiles && <SearchProfileSwitcher nav={searchProfiles} />}
        <button
          type="button"
          onClick={() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "?" }))}
          className="hidden shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs text-brand-text-dim hover:bg-brand-bg-elevated hover:text-brand-text pointer-fine:inline-flex"
          aria-label="Keyboard shortcuts"
        >
          <kbd className="rounded border border-brand-border px-1 font-theme-mono">?</kbd>
          <span>Shortcuts</span>
        </button>
      </nav>
    </header>
  );
}
