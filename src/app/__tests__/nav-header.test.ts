import { describe, expect, it } from "vitest";
import { groupPillHref, NAV_LINKS } from "../nav-header";

// nav-header.tsx itself is a Client Component (usePathname() for
// active-link highlighting, dashboard-styling-pass) — this repo has no
// React Testing Library dependency (see
// dashboard-filter.test.ts's convention: pull the assertable contract out
// into plain data). NAV_LINKS is that contract: the links NavHeader()
// maps over to render <Link>s, so asserting on it here is equivalent to
// asserting the rendered links/hrefs without needing a DOM.
// `/drafts` was added by the `draft-review-ui` story
// (`assisted-apply-drafting` epic); `/issues` by the `notifications-epic`;
// `/profile-assist` by the `profile-assist` epic; `/chat` by the
// `agent-chat` epic; `/setup` by the `setup-wizard` story
// (`product-review-followups` epic); `/today` by the `daily-shortlist-page`
// story (`gigradar-command-center` epic) -- sits right after Dashboard,
// the fast daily-check-in counterpart to Dashboard's full working view.
// `/metrics` by the `metrics-page` story (same epic) -- the founding
// "weekly throughput overview" success criterion, sits right after Today.
// `/profile` (the career tree) by PANT-1849, right after Drafts.
describe("NAV_LINKS", () => {
  it("has working links to /, /gigs, /today, /metrics, /evals, /drafts, /profile, /applied, /pipeline, /profile-assist, /chat, /issues, /setup, and /config, in that order", () => {
    expect(NAV_LINKS).toEqual([
      { href: "/", label: "Dashboard" },
      { href: "/gigs", label: "All Gigs" },
      { href: "/today", label: "Today" },
      { href: "/metrics", label: "Metrics" },
      { href: "/evals", label: "Evals" },
      { href: "/drafts", label: "Drafts" },
      { href: "/profile", label: "Career profile" },
      { href: "/content", label: "Content" },
      { href: "/apply", label: "Apply" },
      { href: "/applied", label: "Applied" },
      { href: "/pipeline", label: "Pipeline" },
      { href: "/profile-assist", label: "Profile assist" },
      { href: "/chat", label: "Chat" },
      { href: "/issues", label: "Issues" },
      { href: "/setup", label: "Setup" },
      { href: "/config", label: "Config" },
    ]);
  });

  it("every link has a non-empty href and label", () => {
    for (const link of NAV_LINKS) {
      expect(link.href.length).toBeGreaterThan(0);
      expect(link.label.length).toBeGreaterThan(0);
    }
  });
});

// group-switcher-links-to-gigs-not-dashboard story: owner's own words, "the
// all groups seems to be ALL GIGS" -- the pills were always linking to the
// Dashboard route family regardless of the current page.
describe("groupPillHref", () => {
  it("links 'All Groups' to /gigs while already on /gigs", () => {
    expect(groupPillHref("/gigs", null)).toBe("/gigs");
  });

  it("links a specific group to /${groupId}/gigs while on /gigs", () => {
    expect(groupPillHref("/gigs", "full-time")).toBe("/full-time/gigs");
  });

  it("links 'All Groups' to /gigs while on a per-group gigs route", () => {
    expect(groupPillHref("/fractional-hourly/gigs", null)).toBe("/gigs");
  });

  it("links a specific group to its own /${groupId}/gigs while on another group's gigs route", () => {
    expect(groupPillHref("/fractional-hourly/gigs", "full-time")).toBe("/full-time/gigs");
  });

  it("links 'All Groups' to / (Dashboard) while on the Dashboard", () => {
    expect(groupPillHref("/", null)).toBe("/");
  });

  it("links a specific group to /${groupId} (Dashboard) while on the Dashboard", () => {
    expect(groupPillHref("/", "full-time")).toBe("/full-time");
  });

  it("stays on Today when switching line: each group has its own Today page (PANT-1910)", () => {
    expect(groupPillHref("/today", null)).toBe("/today");
    expect(groupPillHref("/today", "full-time")).toBe("/full-time/today");
    expect(groupPillHref("/full-time/today", "fractional-hourly")).toBe("/fractional-hourly/today");
    expect(groupPillHref("/full-time/today", null)).toBe("/today");
  });

  it("falls back to Dashboard-family links on a route with no per-group equivalent (e.g. /metrics)", () => {
    expect(groupPillHref("/metrics", null)).toBe("/");
    expect(groupPillHref("/metrics", "full-time")).toBe("/full-time");
  });
});
