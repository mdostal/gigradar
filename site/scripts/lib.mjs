// Pure helpers for sync-docs.mjs. No filesystem writes here, so the tests in
// ../test can pin the behavior with invented inputs.
import path from "node:path";

export const REPO_URL = "https://github.com/mdostal/gigradar";
// GitHub links for files the site does not publish point at main: that is
// what the deployed site was built from.
export const REPO_REF = "main";

/** Site base path. Must match `base` in astro.config.mjs. */
export const BASE = "/gigradar/docs";

/**
 * Pull the first `# ` heading out of a markdown document.
 * Returns { title, body } where body no longer contains that heading.
 * Headings inside fenced code blocks are ignored.
 */
export function extractTitle(markdown) {
  const lines = markdown.split("\n");
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const m = /^#\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) {
      const body = [...lines.slice(0, i), ...lines.slice(i + 1)].join("\n").replace(/^\s*\n/, "");
      return { title: m[1].trim(), body };
    }
    // Only a heading before any prose counts as the page title.
    if (line.trim() !== "" && !line.startsWith("<!--")) break;
  }
  return { title: null, body: markdown };
}

/** YAML-safe double-quoted scalar. */
export function yamlString(value) {
  return JSON.stringify(String(value));
}

export function frontmatter(fields) {
  const lines = ["---"];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "object") {
      lines.push(`${k}:`);
      for (const [k2, v2] of Object.entries(v)) {
        lines.push(`  ${k2}: ${typeof v2 === "string" ? yamlString(v2) : v2}`);
      }
    } else {
      lines.push(`${k}: ${typeof v === "string" ? yamlString(v) : v}`);
    }
  }
  lines.push("---", "");
  return lines.join("\n");
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Public sender addresses of the job boards the docs explain how to filter.
const PUBLIC_EMAIL_DOMAINS = new Set(["indeed.com", "linkedin.com"]);

const NPM_TAGS = new Set(["latest", "next", "beta", "alpha", "canary", "rc", "dev", "stable", "lts", "experimental", "nightly", "main"]);

function emailAllowed(email) {
  const [local, domain] = email.toLowerCase().split("@");
  if (!domain) return true;
  if (/(^|\.)example(\.|$)/.test(domain)) return true;
  if (local.includes("noreply") || local.includes("no-reply")) return true;
  if (domain === "users.noreply.github.com") return true;
  return PUBLIC_EMAIL_DOMAINS.has(domain);
}

/**
 * The site is public. Replace machine-specific home paths with `~` and
 * report anything that looks like a real person's email address.
 * Returns { text, problems[] }; the caller fails the build on any problem.
 */
export function privacyScrub(text, label) {
  const scrubbed = text
    .replace(/\/(?:Users|home)\/[A-Za-z0-9_.-]+(?=\/|\b)/g, "~")
    // SSH-style user@host (no TLD) names a person's login and a private
    // machine. npm dist-tags (pkg@latest) and scoped packages are left alone.
    .replace(/(^|[^\w@/.:-])([A-Za-z][\w.-]*)@([A-Za-z][\w-]*)\b(?![.@\w-])/g, (m, pre, _user, host) =>
      NPM_TAGS.has(host.toLowerCase()) ? m : `${pre}user@host`,
    );
  const problems = [];
  const lines = scrubbed.split("\n");
  lines.forEach((line, i) => {
    for (const m of line.matchAll(EMAIL_RE)) {
      if (!emailAllowed(m[0])) problems.push(`${label}:${i + 1}: email address "${m[0]}"`);
    }
  });
  return { text: scrubbed, problems };
}

const ASSET_EXT = /\.(png|jpe?g|gif|webp|svg|avif|ico|pdf|html)$/i;

/**
 * Rewrite relative markdown links (`[x](./a.md#h)`, `![x](img.png)`) and
 * `<img src="img.png">` in a
 * document that lives at `srcPath` (repo-relative).
 *
 * - a published markdown source  -> its site URL (anchor kept)
 * - a mirrored asset             -> `${BASE}/repo/<path>`
 * - any other repo path          -> GitHub blob/tree URL on REPO_REF
 * Absolute URLs, mailto:, and pure `#anchor` links are left alone.
 * Links inside fenced code blocks are left alone.
 *
 * @param {string} markdown
 * @param {string} srcPath   repo-relative path of the document
 * @param {Map<string,string>} published  repo-relative .md path -> site route (no base, leading slash)
 * @param {(repoPath: string) => boolean} isMirroredAsset
 * @param {(repoPath: string) => boolean} isDir
 */
export function rewriteLinks(markdown, srcPath, published, isMirroredAsset, isDir = () => false) {
  const dir = path.posix.dirname(srcPath);
  const rewriteTarget = (target) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#") || target.startsWith("//")) return target;
    const hashAt = target.indexOf("#");
    const rawPath = hashAt === -1 ? target : target.slice(0, hashAt);
    const anchor = hashAt === -1 ? "" : target.slice(hashAt);
    if (rawPath === "") return target;
    let repoPath = rawPath.startsWith("/")
      ? rawPath.slice(1)
      : path.posix.normalize(path.posix.join(dir === "." ? "" : dir, decodeURI(rawPath)));
    repoPath = repoPath.replace(/\/$/, "");
    if (repoPath.startsWith("..")) return target; // escapes the repo; leave it
    const route = published.get(repoPath);
    if (route) return `${BASE}${route}${anchor}`;
    if (ASSET_EXT.test(repoPath) && isMirroredAsset(repoPath)) return `${BASE}/repo/${encodeURI(repoPath)}${anchor}`;
    const kind = isDir(repoPath) ? "tree" : "blob";
    return `${REPO_URL}/${kind}/${REPO_REF}/${encodeURI(repoPath)}${anchor}`;
  };

  const out = [];
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    // One left-to-right scan: a bare code span is kept verbatim (so `[a](b)`
    // written as code stays as is), while a link whose text holds a code span
    // ([`docs/x.md`](./x.md)) is matched whole and rewritten.
    out.push(
      line.replace(
        /(`[^`]*`)|(!?\[(?:`[^`]*`|[^\]`])*\])\(\s*<?([^)\s>]+)>?(\s+"[^"]*")?\s*\)/g,
        (m, code, text, target, title = "") => (code ? m : `${text}(${rewriteTarget(target)}${title})`),
      ).replace(/(`[^`]*`)|(<img\b[^>]*?\ssrc=")([^"]+)"/gi, (m, code, before, src) => (code ? m : `${before}${rewriteTarget(src)}"`)),
    );
  }
  return out.join("\n");
}

/** Read a top-level scalar from a small YAML file without a YAML parser. */
export function yamlScalar(yaml, key) {
  const m = new RegExp(`^${key}:\\s*(.+?)\\s*$`, "m").exec(yaml);
  if (!m) return null;
  let v = m[1];
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
  return v;
}

/** Count the `stories:` list entries of an epic.yaml. */
export function countStories(yaml) {
  const block = /^stories:\s*\n((?:[ \t].*\n?|\s*\n)*)/m.exec(yaml);
  if (!block) return 0;
  return (block[1].match(/^\s{2}-\s+id:/gm) || []).length;
}

export function escapeTableCell(text) {
  return String(text).replace(/\|/g, "\\|").replace(/\n/g, " ");
}

/** Lowercase, dash-separated route segment. */
export function slugify(text) {
  return String(text)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Sidebar title for an auto-discovered doc: its H1 without the ticket
 * bookkeeping ("PANT-2751 · ", "(PANT-3931, GitHub #462)", "(#641)").
 */
export function noteTitle(h1) {
  return String(h1)
    .replace(/^PANT-\d+\s*[·:|-]\s*/i, "")
    .replace(/\s*\((?:[^()]*(?:PANT-\d+|#\d+)[^()]*)\)\s*$/i, "")
    .trim();
}

/** Where an unlisted docs/*.md lands: per-feature design notes. */
export const AUTO_SECTION = "design/notes";

/**
 * Pages for docs/*.md files the manifest does not mention, so a new doc is
 * published without a manifest edit. Each goes under AUTO_SECTION, titled
 * from its H1 (ticket refs stripped) and routed by that title, or by its
 * file name when the title is missing or its route is taken.
 *
 * @param {string[]} files   repo-relative paths, e.g. "docs/PANT-3931.md"
 * @param {(rel: string) => string} read   returns a file's markdown
 * @param {Set<string>} listed   sources already in PAGES or EXCLUDED
 * @param {Set<string>} takenSlugs   slugs already in use
 */
export function discoverPages(files, read, listed, takenSlugs) {
  const taken = new Set(takenSlugs);
  const pages = [];
  for (const src of [...files].sort()) {
    if (!src.endsWith(".md") || listed.has(src)) continue;
    const name = path.posix.basename(src, ".md");
    const h1 = extractTitle(read(src)).title;
    const title = h1 ? noteTitle(h1) || h1 : name;
    let slug = `${AUTO_SECTION}/${slugify(title) || slugify(name)}`;
    if (taken.has(slug)) slug = `${AUTO_SECTION}/${slugify(name)}`;
    for (let n = 2; taken.has(slug); n++) slug = `${AUTO_SECTION}/${slugify(name)}-${n}`;
    taken.add(slug);
    pages.push({ src, slug, title });
  }
  return pages;
}
