// node --test (run from site/: npm test). Invented inputs only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractTitle, rewriteLinks, privacyScrub, yamlScalar, countStories, noteTitle, discoverPages, BASE, REPO_URL } from "../scripts/lib.mjs";

test("extractTitle takes the leading H1 and removes it", () => {
  const { title, body } = extractTitle("# Hello world\n\nBody text\n## Sub\n");
  assert.equal(title, "Hello world");
  assert.equal(body, "Body text\n## Sub\n");
});

test("extractTitle ignores headings in code fences and after prose", () => {
  assert.equal(extractTitle("```\n# not a title\n```\n# Late\n").title, null);
  assert.equal(extractTitle("Some prose first.\n\n# Later heading\n").title, null);
  assert.equal(extractTitle("## Only an H2\n").title, null);
});

const published = new Map([
  ["docs/mcp-setup.md", "/setup/mcp/"],
  ["README.md", "/start/overview/"],
]);
const mirrored = (p) => p.startsWith("docs/m7-ui/");

test("rewriteLinks maps published docs to site routes, keeping anchors", () => {
  const out = rewriteLinks("See [MCP](./mcp-setup.md#tools) and [home](../README.md).", "docs/ARCHITECTURE.md", published, mirrored);
  assert.equal(out, `See [MCP](${BASE}/setup/mcp/#tools) and [home](${BASE}/start/overview/).`);
});

test("rewriteLinks resolves repo-root-relative links from README", () => {
  const out = rewriteLinks("[MCP](docs/mcp-setup.md) [src](src/mcp/server.ts)", "README.md", published, mirrored);
  assert.equal(out, `[MCP](${BASE}/setup/mcp/) [src](${REPO_URL}/blob/main/src/mcp/server.ts)`);
});

test("rewriteLinks sends mirrored assets to /repo and other files to GitHub", () => {
  const out = rewriteLinks("![a](m7-ui/after.webp) [plist](./x.plist) [dir](../plugins/memory-http/)", "docs/m7-ui-review.md", published, mirrored, (p) => p === "plugins/memory-http");
  assert.equal(
    out,
    `![a](${BASE}/repo/docs/m7-ui/after.webp) [plist](${REPO_URL}/blob/main/docs/x.plist) [dir](${REPO_URL}/tree/main/plugins/memory-http)`,
  );
});

test("rewriteLinks rewrites an HTML image the same way, but not one written as code", () => {
  const html = '<img src="m7-ui/after.webp" width="300" alt="A page">';
  const out = rewriteLinks(`${html}\n\n\`${html}\` <img src="https://x.test/a.png">`, "docs/m7-ui-review.md", published, mirrored);
  assert.match(out, /^<img src="[^"]*\/repo\/docs\/m7-ui\/after\.webp" width="300" alt="A page">/);
  assert.ok(out.includes(`\`${html}\``));
  assert.ok(out.includes('src="https://x.test/a.png"'));
});

test("rewriteLinks rewrites links whose text is a code span", () => {
  const out = rewriteLinks("See [`docs/mcp-setup.md`](./mcp-setup.md) and `[z](./mcp-setup.md)`.", "docs/a.md", published, mirrored);
  assert.equal(out, `See [\`docs/mcp-setup.md\`](${BASE}/setup/mcp/) and \`[z](./mcp-setup.md)\`.`);
});

test("privacyScrub masks ssh-style user@host but keeps npm tags and emails", () => {
  const { text, problems } = privacyScrub("ssh someone@boxname then `npx tool@latest`, mail a@example.com", "f.md");
  assert.equal(text, "ssh user@host then `npx tool@latest`, mail a@example.com");
  assert.deepEqual(problems, []);
});

test("rewriteLinks leaves absolute URLs, anchors, code spans and fences alone", () => {
  const src = "[x](https://example.com/a.md) [y](#top) `[z](./mcp-setup.md)`\n```\n[w](./mcp-setup.md)\n```";
  assert.equal(rewriteLinks(src, "docs/a.md", published, mirrored), src);
});

test("privacyScrub replaces home paths and flags real-looking emails", () => {
  const { text, problems } = privacyScrub(
    "run /Users/someone/bin/tool and /home/agent/x\nmail you@example.com or jobalerts-noreply@linkedin.com\nask jane.doe@acme.io",
    "f.md",
  );
  assert.equal(text.split("\n")[0], "run ~/bin/tool and ~/x");
  assert.deepEqual(problems, ['f.md:3: email address "jane.doe@acme.io"']);
});

test("yamlScalar and countStories read epic.yaml", () => {
  const yaml = 'name: demo\ntitle: "A demo epic"\ncreated_at: "2026-01-02T00:00:00Z"\nstories:\n  - id: one\n    title: x\n  - id: two\n    depends_on: []\nlater: 1\n';
  assert.equal(yamlScalar(yaml, "title"), "A demo epic");
  assert.equal(yamlScalar(yaml, "created_at"), "2026-01-02T00:00:00Z");
  assert.equal(countStories(yaml), 2);
  assert.equal(countStories("name: x\n"), 0);
});

test("noteTitle strips ticket bookkeeping from an H1", () => {
  assert.equal(noteTitle("Plugins window (PANT-9001, GitHub #12)"), "Plugins window");
  assert.equal(noteTitle("PANT-9002 · Board outcomes (#34)"), "Board outcomes");
  assert.equal(noteTitle("Weekly checks (#56)"), "Weekly checks");
  assert.equal(noteTitle("Plain title (with a note)"), "Plain title (with a note)");
});

test("discoverPages places unlisted docs under design notes, titled from the H1", () => {
  const docs = {
    "docs/PANT-9001.md": "# Widget review (PANT-9001, GitHub #12)\n\nBody\n",
    "docs/listed.md": "# Listed\n",
    "docs/no-heading.md": "Just prose.\n",
    "docs/clash.md": "# Taken route\n",
  };
  const pages = discoverPages(
    Object.keys(docs),
    (rel) => docs[rel],
    new Set(["docs/listed.md"]),
    new Set(["design/notes/taken-route"]),
  );
  assert.deepEqual(pages, [
    { src: "docs/PANT-9001.md", slug: "design/notes/widget-review", title: "Widget review" },
    { src: "docs/clash.md", slug: "design/notes/clash", title: "Taken route" },
    { src: "docs/no-heading.md", slug: "design/notes/no-heading", title: "no-heading" },
  ]);
});

test("discoverPages never hands out the same route twice", () => {
  const docs = { "docs/a.md": "# Same\n", "docs/b.md": "# Same\n" };
  const pages = discoverPages(Object.keys(docs), (rel) => docs[rel], new Set(), new Set(["design/notes/b"]));
  const slugs = pages.map((p) => p.slug);
  assert.equal(new Set(slugs).size, slugs.length);
  assert.deepEqual(slugs, ["design/notes/same", "design/notes/b-2"]);
});
