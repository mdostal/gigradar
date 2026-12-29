// Assemble the GitHub Pages artifact (site/_site):
//   /gigradar/          the existing hand-built landing page (docs/index.html + assets)
//   /gigradar/docs/     this Starlight site (dist/)
//   legacy redirects    every page the old Jekyll build of main:/docs served
//                       (e.g. /gigradar/mcp-setup.html) now redirects to its
//                       new home, so links in the wild keep working.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PAGES } from "./manifest.mjs";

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
const route = new Map(PAGES.filter((p) => p.src.startsWith("docs/")).map((p) => [path.basename(p.src, ".md"), `${BASE}/${p.slug}/`]));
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
