// Build-time content sync for the docs site.
//
// Reads the curated sources listed in manifest.mjs (README, docs/, the
// .pHive design records and brand sidecars) and writes them into the
// Starlight content tree (src/content/docs, gitignored) and public/repo
// (gitignored). The repo's markdown stays the single source of truth; the
// site never holds a hand-edited copy.
//
// Fails (exit 1) when a listed source is missing or when the privacy guard
// finds something that looks like personal data: the site is public.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { allPages as manifestPages, autoPages, MIRROR } from "./manifest.mjs";
import {
  extractTitle,
  frontmatter,
  privacyScrub,
  rewriteLinks,
  yamlScalar,
  countStories,
  escapeTableCell,
  BASE,
} from "./lib.mjs";

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.resolve(SITE, "..");
const CONTENT_OUT = path.join(SITE, "src/content/docs");
const PUBLIC_REPO = path.join(SITE, "public/repo");
const HANDWRITTEN = path.join(SITE, "content");

const problems = [];
const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(REPO, rel));
const isDir = (rel) => exists(rel) && fs.statSync(path.join(REPO, rel)).isDirectory();

function writeOut(rel, text) {
  const file = path.join(CONTENT_OUT, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// 1. Fresh output dirs.
for (const dir of [CONTENT_OUT, PUBLIC_REPO]) fs.rmSync(dir, { recursive: true, force: true });

// 2. Design records: one page per epic that has a design discussion.
const epicsDir = path.join(REPO, ".pHive/epics");
const epics = fs
  .readdirSync(epicsDir)
  .filter((name) => fs.existsSync(path.join(epicsDir, name, "epic.yaml")))
  .map((name) => {
    const yaml = fs.readFileSync(path.join(epicsDir, name, "epic.yaml"), "utf8");
    const design = `.pHive/epics/${name}/docs/design-discussion.md`;
    return {
      name,
      title: yamlScalar(yaml, "title") || name,
      created: yamlScalar(yaml, "created_at") || "",
      stories: countStories(yaml),
      design: exists(design) ? design : null,
    };
  })
  .sort((a, b) => a.created.localeCompare(b.created) || a.name.localeCompare(b.name));

const records = epics
  .filter((e) => e.design)
  .map((e) => ({ src: e.design, slug: `design/records/${e.name}`, title: e.title }));

// 3. Map of every published markdown source to its route, for link rewriting.
//    Unlisted docs/*.md are placed automatically; name them so the manifest
//    can give them a deliberate home later.
for (const p of autoPages(REPO)) console.log(`sync-docs: auto-placed ${p.src} at /${p.slug}/ (not in manifest PAGES)`);
const allPages = [...manifestPages(REPO), ...records];
const published = new Map(allPages.map((p) => [p.src, `/${p.slug}/`]));
const mirrored = (rel) => MIRROR.some((m) => rel === m || rel.startsWith(`${m}/`));

// 4. Curated pages and records.
for (const page of allPages) {
  if (!exists(page.src)) {
    problems.push(`${page.src}: listed in the manifest but missing`);
    continue;
  }
  const { title: ownTitle, body } = extractTitle(read(page.src));
  const linked = rewriteLinks(body, page.src, published, mirrored, isDir);
  const { text, problems: found } = privacyScrub(linked, page.src);
  problems.push(...found);
  const scrubbedTitle = privacyScrub(page.title || ownTitle || path.basename(page.src, ".md"), `${page.src} (title)`);
  problems.push(...scrubbedTitle.problems);
  const fm = {
    title: scrubbedTitle.text,
    sidebar: page.order ? { order: page.order } : undefined,
  };
  const source = `\n\n---\n\n<small>Source: [\`${page.src}\`](https://github.com/mdostal/gigradar/blob/main/${page.src})</small>\n`;
  writeOut(`${page.slug}.md`, frontmatter(fm) + text + source);
}

// 5. Hand-written pages (home, design overview). The epic timeline is
//    generated into the design overview at <!-- EPIC_TIMELINE -->.
const timeline = [
  "| Started | Epic | Stories | Design record |",
  "| --- | --- | ---: | --- |",
  ...epics.map(
    (e) =>
      `| ${e.created.slice(0, 10) || "n/a"} | ${escapeTableCell(e.title)} | ${e.stories} | ${
        e.design ? `[design discussion](${BASE}/design/records/${e.name}/)` : "none"
      } |`,
  ),
].join("\n");

function copyHandwritten(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      copyHandwritten(abs);
      continue;
    }
    const rel = path.relative(HANDWRITTEN, abs);
    let text = fs.readFileSync(abs, "utf8")
      .replaceAll("<!-- EPIC_TIMELINE -->", timeline)
      .replaceAll("<!-- EPIC_COUNT -->", String(epics.length))
      .replaceAll("<!-- RECORD_COUNT -->", String(records.length));
    const { text: clean, problems: found } = privacyScrub(text, `site/content/${rel}`);
    problems.push(...found);
    writeOut(rel, clean);
  }
}
copyHandwritten(HANDWRITTEN);

// 6. Mirror static design artifacts verbatim (text files are scanned too).
function mirror(rel) {
  const src = path.join(REPO, rel);
  if (!fs.existsSync(src)) {
    problems.push(`${rel}: listed in MIRROR but missing`);
    return;
  }
  if (fs.statSync(src).isDirectory()) {
    for (const child of fs.readdirSync(src)) mirror(`${rel}/${child}`);
    return;
  }
  const dest = path.join(PUBLIC_REPO, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (/\.(html|md|svg|txt|css|json)$/i.test(rel)) {
    const { text, problems: found } = privacyScrub(fs.readFileSync(src, "utf8"), rel);
    problems.push(...found);
    fs.writeFileSync(dest, text);
  } else {
    fs.copyFileSync(src, dest);
  }
}
MIRROR.forEach(mirror);

if (problems.length) {
  console.error(`sync-docs: ${problems.length} problem(s):\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`sync-docs: ${allPages.length} pages (${records.length} design records), ${MIRROR.length} mirrored paths`);
