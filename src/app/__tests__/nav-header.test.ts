import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { NAV_LINKS } from "../nav-header";

// nav-header.tsx itself is a Client Component (usePathname() for
// active-link highlighting, dashboard-styling-pass) — this repo has no
// React Testing Library dependency (see
// dashboard-filter.test.ts's convention: pull the assertable contract out
// into plain data). NAV_LINKS is that contract: the links NavHeader()
// maps over to render <Link>s, so asserting on it here is equivalent to
// asserting the rendered links/hrefs without needing a DOM.
// PANT-1559 dropped the dashboard pages for T3: "/" is the local fallback
// page (it carries issues, connections, automation, drafts), and the rest
// are the pages that still have no T3 equivalent.
describe("NAV_LINKS", () => {
  it("links only to routes that still exist, the fallback page first", () => {
    expect(NAV_LINKS).toEqual([
      { href: "/", label: "Local page" },
      { href: "/evals", label: "Evals" },
      { href: "/profile", label: "Career profile" },
      { href: "/content", label: "Content" },
      { href: "/apply", label: "Apply" },
      { href: "/applied", label: "Applied" },
      { href: "/pipeline", label: "Pipeline" },
      { href: "/analytics", label: "Analytics" },
      { href: "/profile-assist", label: "Profile assist" },
    ]);
  });

  it("every link has a page file under src/app", () => {
    for (const link of NAV_LINKS) {
      const dir = link.href === "/" ? "src/app" : `src/app${link.href}`;
      expect(existsSync(`${dir}/page.tsx`), link.href).toBe(true);
    }
  });

  it("every link has a non-empty href and label", () => {
    for (const link of NAV_LINKS) {
      expect(link.href.length).toBeGreaterThan(0);
      expect(link.label.length).toBeGreaterThan(0);
    }
  });
});
