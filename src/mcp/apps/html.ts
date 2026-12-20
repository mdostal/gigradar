// Builds the single self-contained HTML document every gigradar MCP App is
// served as (PANT-1557). MCP Apps hosts (T3 Code, Claude, ...) render a
// `ui://` resource in a sandboxed iframe with no network access by default,
// so everything has to be inline: the styles (ui/app.css), the ext-apps
// App runtime and our view code (viewSource(), below).
//
// The ext-apps runtime ships as one ES module with its dependencies bundled
// (`@modelcontextprotocol/ext-apps/app-with-deps`) and a single trailing
// `export{...}` statement. We inline it as a classic script by wrapping it
// in a function and turning that export list into `globalThis.McpExtApps`,
// so no bundler or build step is needed and `npm run mcp` keeps working
// straight from source with tsx.
//
// The view code is several plain classic-script files (PANT-3092), joined by
// viewSource() in the fixed order of VIEW_FILES inside one strict-mode
// function so they share one scope: the shared components first
// (ui/components/*.js: h() and svg() in dom.js, the one STATUS table in
// status.js, then the pure builders that read it, PANT-3093), then
// ui/screens/*.js, then the bootstrap ui/app.js, which holds state,
// callTool, banners and the SCREENS table. No imports between the files and
// no bundler.
//
// Every app shares one document; `data-app` on <html> picks the screen
// through SCREENS, and a key with no screen shows a banner error. Gig detail
// and Draft review are also reachable inside the Shortlist app (open a row,
// then its draft), which keeps the sweep -> shortlist -> gig -> draft loop in
// one rendered app.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type AppName = "shortlist" | "gig-detail" | "draft-review" | "weekly-review" | "now-today" | "engagements" | "boards" | "daily-report";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

/**
 * Turns the ext-apps bundle's final `export{a as B,c as D}` into
 * `globalThis.McpExtApps={B:a,D:c}` and wraps the whole module in a
 * function scope so its top-level bindings don't leak. Throws if the bundle
 * shape changes (a new ext-apps release), so the server fails loudly in
 * tests instead of serving an app that can't start.
 */
export function inlineExtAppsBundle(moduleSource: string): string {
  const match = /export\s*\{([^}]*)\}\s*;?\s*$/.exec(moduleSource);
  if (!match || match.index === undefined) {
    throw new Error("gigradar mcp apps: unexpected @modelcontextprotocol/ext-apps bundle shape (no trailing export list)");
  }
  const body = moduleSource.slice(0, match.index);
  const entries = (match[1] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((spec) => {
      const [local, exported] = spec.split(/\s+as\s+/);
      return `${JSON.stringify(exported ?? local)}:${local}`;
    });
  return `(function(){${body};globalThis.McpExtApps={${entries.join(",")}};})();`;
}

let cachedRuntime: string | null = null;

function extAppsRuntime(): string {
  if (cachedRuntime === null) {
    const file = require.resolve("@modelcontextprotocol/ext-apps/app-with-deps");
    cachedRuntime = inlineExtAppsBundle(fs.readFileSync(file, "utf8"));
  }
  return cachedRuntime;
}

/** Keeps inlined code from closing its own <script>/<style> element early. */
function escapeForInlineTag(code: string, tag: "script" | "style"): string {
  return code.replace(new RegExp(`</(${tag})`, "gi"), "<\\/$1");
}

/**
 * The view code files under ui/, in concatenation order: shared helpers,
 * then the screens, then the bootstrap last (it renders on load, so the
 * top-level values the screens define must already be set).
 */
export const VIEW_FILES = [
  "components/dom.js",
  "components/status.js",
  "components/levelPill.js",
  "components/stuckCard.js",
  "components/lightsTable.js",
  "components/platformLevelChart.js",
  "components/limitRow.js",
  "components/openInT3Tab.js",
  "screens/shortlist.js",
  "screens/gig.js",
  "screens/draft.js",
  "screens/weekly.js",
  "screens/today.js",
  "screens/engagements.js",
  "screens/boards.js",
  "screens/daily-report.js",
  "app.js",
] as const;

/** All the view code as the one script inlined into every app. */
export function viewSource(): string {
  const parts = VIEW_FILES.map((file) => `// ---- ui/${file} ----\n${fs.readFileSync(path.join(here, "ui", file), "utf8")}`);
  return `(function () {\n"use strict";\n\n${parts.join("\n")}})();\n`;
}

const TITLES: Record<AppName, string> = {
  shortlist: "GigRadar shortlist",
  "gig-detail": "GigRadar gig",
  "draft-review": "GigRadar draft review",
  "weekly-review": "GigRadar weekly account review",
  "now-today": "GigRadar Today & Now strip",
  engagements: "GigRadar Engagements, Contracts & Invoices",
  boards: "GigRadar Boards",
  "daily-report": "GigRadar Daily report",
};

/** The full HTML document for one app. */
export function appHtml(app: AppName): string {
  const css = fs.readFileSync(path.join(here, "ui", "app.css"), "utf8");
  const js = viewSource();
  return [
    "<!doctype html>",
    `<html lang="en" data-app="${app}">`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${TITLES[app]}</title>`,
    `<style>${escapeForInlineTag(css, "style")}</style>`,
    "</head>",
    "<body>",
    '<main id="root" aria-live="polite"><p class="muted">Loading…</p></main>',
    `<script>${escapeForInlineTag(extAppsRuntime(), "script")}</script>`,
    `<script>${escapeForInlineTag(js, "script")}</script>`,
    "</body>",
    "</html>",
  ].join("\n");
}
