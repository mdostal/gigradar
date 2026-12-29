// Assemble the GitHub Pages artifact (site/_site):
//   /gigradar/          the existing hand-built landing page (docs/index.html + assets)
//   /gigradar/docs/     this Starlight site (dist/)
//   legacy redirects    every page the old Jekyll build of main:/docs served
//                       (e.g. /gigradar/mcp-setup.html) now redirects to its
//                       new home, so links in the wild keep working.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { allPages } from "./manifest.mjs";

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.resolve(SITE, "..");
const OUT = path.join(SITE, "_site");
const BASE = "/gigradar/docs";

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// Landing page: everything in docs/ that is not markdown or a stray template.
for (const entry of fs.readdirSync(path.join(REPO, "docs"), { withFileTypes: true })) {
  if (entry.isFile() && /\.(md|plist)$/.test(entry.name)) continue;
  fs.cpSync(path.join(REPO, "docs", entry.name), path.join(OUT, entry.name), { recursive: true });
}

if (fs.existsSync(path.join(OUT, "docs"))) throw new Error("docs/docs exists; it would collide with the docs site");
fs.cpSync(path.join(SITE, "dist"), path.join(OUT, "docs"), { recursive: true });

const redirect = (to) => `<!doctype html>
<meta charset="utf-8">
<title>Moved</title>
<link rel="canonical" href="${to}">
<meta http-equiv="refresh" content="0; url=${to}">
<p>This page moved to <a href="${to}">${to}</a>.</p>
`;
const route = new Map(allPages(REPO).filter((p) => p.src.startsWith("docs/")).map((p) => [path.basename(p.src, ".md"), `${BASE}/${p.slug}/`]));
let redirects = 0;
for (const file of fs.readdirSync(path.join(REPO, "docs"))) {
  if (!file.endsWith(".md")) continue;
  const name = path.basename(file, ".md");
  const to = route.get(name) || `${BASE}/`;
  fs.writeFileSync(path.join(OUT, `${name}.html`), redirect(to));
  redirects++;
}

// Plain static hosting, no Jekyll pass over the built files.
fs.writeFileSync(path.join(OUT, ".nojekyll"), "");
console.log(`assemble: _site ready (landing page + docs site + ${redirects} legacy redirects)`);

// Internal link check: every same-site href or src in the artifact, absolute
// (/gigradar/...) or relative (resolved against the page's own URL), must
// resolve to a file in it. Fails the build, so a renamed doc or a link the
// sync step failed to rewrite never ships as a dead link.
const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walk(abs);
    else if (e.name.endsWith(".html")) files.push(abs);
  }
})(OUT);
const ORIGIN = "https://site.invalid";
const resolves = (urlPath) => {
  const rel = decodeURIComponent(urlPath.replace(/^\/gigradar\/?/, ""));
  const target = path.join(OUT, rel);
  if (rel === "" || rel.endsWith("/")) return fs.existsSync(path.join(target, "index.html"));
  return fs.existsSync(target) || fs.existsSync(path.join(target, "index.html"));
};
const broken = [];
for (const file of files) {
  const html = fs.readFileSync(file, "utf8");
  const rel = path.relative(OUT, file).split(path.sep).join("/");
  const pageUrl = new URL(`/gigradar/${rel.replace(/(^|\/)index\.html$/, "$1")}`, ORIGIN);
  for (const m of html.matchAll(/(?:href|src)="([^"]*)"/g)) {
    const raw = m[1].replace(/&amp;/g, "&");
    if (raw === "" || /^(#|[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) continue; // anchors, schemes, protocol-relative
    const url = new URL(raw, pageUrl);
    if (url.origin !== ORIGIN) continue;
    if (!url.pathname.startsWith("/gigradar/") && url.pathname !== "/gigradar") {
      broken.push(`${rel} -> ${raw} (outside /gigradar/)`);
      continue;
    }
    if (!resolves(url.pathname)) broken.push(`${rel} -> ${raw}`);
  }
}
if (broken.length) {
  console.error(`assemble: ${broken.length} broken internal link(s):\n  ${[...new Set(broken)].slice(0, 50).join("\n  ")}`);
  process.exit(1);
}
console.log(`assemble: internal links OK across ${files.length} HTML files`);
