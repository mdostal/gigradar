// What the docs site publishes. PAGES places a doc deliberately (section,
// route, title); EXCLUDED keeps one off the public site, with the reason.
// Any other ../docs/*.md is published automatically under design notes,
// titled from its own `# ` heading (see discoverPages in lib.mjs), so a PR
// that adds a doc never breaks the site build. Move it into PAGES to give it
// a better home or a shorter route.
//
// `slug` is the route under the site base, `title` overrides the document's
// own `# ` heading when set.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverPages } from "./lib.mjs";

export const PAGES = [
  // Getting started
  { src: "README.md", slug: "start/overview", title: "Overview and install", order: 1 },
  { src: "CONTRIBUTING.md", slug: "start/contributing", title: "Contributing", order: 2 },
  { src: "CHANGELOG.md", slug: "start/changelog", title: "Changelog", order: 3 },

  // Set up and connect
  { src: "docs/t3-integration.md", slug: "setup/t3-code", title: "T3 Code integration", order: 1 },
  { src: "docs/mcp-setup.md", slug: "setup/mcp", title: "MCP server and clients", order: 2 },
  { src: "docs/gmail-oauth-setup.md", slug: "setup/gmail", title: "Connect Gmail digests", order: 3 },
  { src: "docs/linux-supervision.md", slug: "setup/linux-systemd", title: "Run under systemd on Linux", order: 4 },
  { src: "docs/pantheon-adapter.md", slug: "setup/pantheon-adapter", title: "Pantheon adapter", order: 5 },

  // Using the features
  { src: "docs/content-library.md", slug: "guides/content-library", title: "Content library" },
  { src: "docs/hiring-posts.md", slug: "guides/hiring-posts", title: "Hiring posts" },
  { src: "docs/public-job-search.md", slug: "guides/public-job-search", title: "Public job search" },
  { src: "docs/marketplace-apply.md", slug: "guides/marketplace-apply", title: "Applying through marketplaces" },
  { src: "docs/application-snapshot.md", slug: "guides/application-snapshot", title: "Application snapshot" },
  { src: "docs/research-gate.md", slug: "guides/research-gate", title: "Public research gate" },
  { src: "docs/company-caps.md", slug: "guides/company-caps", title: "Employer application limits" },
  { src: "docs/scam-screen.md", slug: "guides/scam-screen", title: "Scam screening" },
  { src: "docs/closing-asks.md", slug: "guides/closing-asks", title: "Closing asks" },
  { src: "docs/outreach-approval.md", slug: "guides/outreach-approval", title: "Outreach approval" },
  { src: "docs/PANT-2984.md", slug: "guides/layered-memory", title: "Layered memory" },
  { src: "docs/PANT-2906.md", slug: "guides/other-avenues", title: "Other avenues" },
  { src: "docs/PANT-3254.md", slug: "guides/weekly-review", title: "Weekly review setup" },
  { src: "docs/guided-mode.md", slug: "guides/guided-mode", title: "Guided mode" },
  { src: "docs/in-person-sources.md", slug: "guides/in-person-sources", title: "In person event sources" },

  // Process / Design: the design contract and the UI direction
  { src: "docs/ARCHITECTURE.md", slug: "design/architecture", title: "Architecture (design contract)", order: 2 },
  { src: ".pHive/CONTEXT.md", slug: "design/glossary", title: "Glossary", order: 3 },
  { src: "docs/next-gen-ui-spec.md", slug: "design/next-gen-ui", title: "Next-gen UI specification", order: 4 },
  { src: "docs/m7-ui-review.md", slug: "design/m7-ui-review", title: "M7 UI review", order: 5 },

  // Process / Design: short per-feature design notes
  { src: "docs/PANT-2750.md", slug: "design/notes/compensation-verification", title: "Compensation verification" },
  { src: "docs/PANT-2751.md", slug: "design/notes/board-outcomes", title: "Correct board outcomes" },
  { src: "docs/PANT-2986.md", slug: "design/notes/operator-approved-outreach", title: "Operator-approved outreach" },
  { src: "docs/PANT-3157.md", slug: "design/notes/braintrust-company-recovery", title: "Braintrust company recovery" },
  { src: "docs/PANT-3250.md", slug: "design/notes/ladders-settings-checks", title: "Ladders weekly settings checks" },
  { src: "docs/PANT-3251.md", slug: "design/notes/himalayas-profile-review", title: "Himalayas profile review" },
  { src: "docs/PANT-3912.md", slug: "design/notes/in-person-tab", title: "In person tab" },
  { src: "docs/PANT-3926.md", slug: "design/notes/voice-career-interviews", title: "Career interviews by voice" },
  { src: "docs/PANT-3931.md", slug: "design/notes/plugin-manager", title: "Plugins window and plugin manager" },
  { src: "docs/ateam-fast-apply.md", slug: "design/notes/ateam-applied-cards", title: "A.Team Applied cards" },
  { src: "docs/axial-applications.md", slug: "design/notes/axial-applications", title: "Axial Search applications" },
  { src: "docs/gofractional-review.md", slug: "design/notes/gofractional-review", title: "GoFractional account review" },
  { src: "docs/intro-reconciliation.md", slug: "design/notes/community-intro-review", title: "Community intro review" },
  { src: "docs/interview-judge.md", slug: "design/notes/interview-judge", title: "Interview judge" },
  { src: "docs/suada-signals.md", slug: "design/notes/interview-learning-handoff", title: "Interview learning handoff" },
  { src: "docs/outbound-encoding.md", slug: "design/notes/outbound-encoding", title: "Outbound encoding" },
  { src: "docs/park-resume.md", slug: "design/notes/park-resume", title: "One owner action per application" },
  { src: "docs/scam-log.md", slug: "design/notes/scam-log", title: "Private scam log" },
  { src: "docs/session-health.md", slug: "design/notes/session-health", title: "Scheduled session health" },
];

// Markdown under docs/ deliberately left off the site, with the reason.
export const EXCLUDED = {
  "docs/cleanup-1128.md": "one-off backlog triage record, not usage or design",
};

// Static HTML design artifacts (Hive visual-planning sidecars) mirrored
// verbatim under `<base>/repo/<path>`, keeping their repo-relative layout so
// their own relative links and images keep working.
export const MIRROR = [
  ".pHive/brand/brand-guide.html",
  ".pHive/brand/tokens-preview.html",
  ".pHive/brand/logo-explorations",
  "docs/favicon.svg",
  "docs/m7-ui",
  "public/icons/iso-radar.png",
  "docs/assets/readme-listing-check.webp",
];

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** docs/*.md that PAGES and EXCLUDED do not mention, as auto-placed pages. */
export function autoPages(repo = REPO) {
  const files = fs
    .readdirSync(path.join(repo, "docs"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => `docs/${f}`);
  const listed = new Set([...PAGES.map((p) => p.src), ...Object.keys(EXCLUDED)]);
  const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
  return discoverPages(files, read, listed, new Set(PAGES.map((p) => p.slug)));
}

/** Everything published from the manifest: PAGES plus auto-placed docs. */
export function allPages(repo = REPO) {
  return [...PAGES, ...autoPages(repo)];
}
