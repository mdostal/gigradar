// PANT-3093: the shared MCP App components (src/mcp/apps/ui/components/) and
// the one STATUS table. Renders every builder over invented fixtures under
// happy-dom, and pins the static rules: no HTML strings in components or
// screens, and no screen drawing a status glyph, a level color or a count
// format of its own.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { VIEW_FILES, viewSource } from "../apps/html.js";

const uiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "apps", "ui");
const componentFiles = VIEW_FILES.filter((f) => f.startsWith("components/"));
const screenFiles = fs.readdirSync(path.join(uiDir, "screens")).filter((f) => f.endsWith(".js")).map((f) => `screens/${f}`);
const read = (file: string): string => fs.readFileSync(path.join(uiDir, file), "utf8");

interface StatusEntry { glyph: string; word: string; tone: string; token: string; short: string }
type Builder = (model: unknown, opts?: unknown) => HTMLElement;
interface Components {
  STATUS: Record<string, StatusEntry>;
  statusChip: (key: string, opts?: unknown) => HTMLElement;
  fmtCount: (n: unknown, known?: boolean) => string;
  stuckCard: Builder;
  lightsTable: Builder;
  platformLevelChart: Builder;
  levelPill: Builder;
  limitRow: Builder;
  limitTable: (models: unknown[]) => HTMLElement;
}

/** Evaluates ui/components/*.js in VIEW_FILES order and returns their top-level builders. */
function loadComponents(): { c: Components; document: Document } {
  const window = new Window({ url: "https://app.invalid/" });
  const document = window.document as unknown as Document;
  const source = componentFiles.map(read).join("\n");
  const names = ["STATUS", "statusChip", "fmtCount", "stuckCard", "lightsTable", "platformLevelChart", "levelPill", "limitRow", "limitTable"];
  const c = new Function("window", "document", "Node", `"use strict";\n${source}\nreturn { ${names.join(", ")} };`)(
    window, document, window.Node,
  ) as Components;
  return { c, document };
}

const { c } = loadComponents();

const STATUS_KEYS = [
  "stuck", "asked", "reopened", "owner-cleared", "refused", "submitted", "abandoned",
  "worked", "partial", "not-worked", "not-yet", "no-data",
  "limit-open", "limit-near", "limit-closed", "limit-unknown",
  "held", "skipped", "reply", "interview", "rejection",
];

const TEXT_STYLE = "︎";
const strip = (g: string): string => g.replace(/︎/g, "");

/** Every .st chip in `el` shows its STATUS glyph and its word in the same element. */
function expectChipsComplete(el: Element): number {
  const chips = [...el.querySelectorAll(".st")];
  for (const chip of chips) {
    const key = chip.getAttribute("data-status") ?? "";
    const s = c.STATUS[key];
    expect(s, key).toBeDefined();
    const text = chip.textContent ?? "";
    expect(text.startsWith(s!.glyph + " "), `${key}: ${text}`).toBe(true);
    expect(text.includes(s!.short) || text.includes(s!.word.replace(/\{\w+\}/g, "").trim()), `${key}: ${text}`).toBe(true);
    expect(chip.className).toContain(`st-${s!.tone}`);
  }
  return chips.length;
}

// Invented placeholders only: no owner numbers, names or thresholds.
const P1 = { id: "lvl-a", short: "P1", label: "Level A", index: 0, count: 3 };
const P2 = { id: "lvl-b", short: "P2", label: "Level B", index: 1, count: 3 };
const P3 = { id: "lvl-c", short: "P3", label: "Level C", index: 2, count: 3 };

const STUCK_ITEM = {
  gigKey: "example:1",
  state: "stuck",
  reason: "captcha",
  applyPlatform: "ExampleATS",
  foundOn: "ExampleBoard",
  ageMs: 41 * 60_000,
  role: "Example Role",
  company: "Example Co",
  level: P1,
  tier: "green",
  action: "Solve the CAPTCHA, then the agent finishes.",
  evidence: { platform: "ExampleATS", text: "<b>Please verify</b> you are human." },
  timeline: [{ state: "stuck", at: "09:12" }, { state: "reopened", at: "09:20" }, { state: "owner-cleared", at: "09:24" }, { state: "submitted", at: "09:26" }],
  open: false,
};

const BOARDS = {
  boards: [
    { id: "board-a", label: "Board A", light: "worked", crawl: "ok 11:02", applied: { n: 3, of: 5 }, openFit: { n: 0, known: true }, crawled: true, fullyWorked: true },
    { id: "board-b", label: "Board B", light: "partial", cause: "Crawl stopped on page 2.", crawl: "page 2 of 4", applied: { n: 1, of: 5 }, openFit: { n: 4 }, crawled: true, fullyWorked: false, fix: { label: "Retry source", actionId: "retry-source" } },
    { id: "board-c", label: "Board C", light: "not-worked", cause: "No run today.", applied: { n: null, known: false }, openFit: { known: false }, crawled: false, fullyWorked: null },
    { id: "board-d", label: "Board D", light: "no-data" },
  ],
};

const CHART = {
  levels: [P1, P2, P3],
  rows: [
    { key: "unknown", label: "Unknown", segments: [{ level: null, n: 1 }] },
    { key: "ats-a", label: "ATS A", segments: [{ level: P1, n: 2 }, { level: P2, n: 1 }, { level: null, n: 1 }] },
    { key: "ats-b", label: "ATS B", segments: [{ level: P3, n: 3 }] },
  ],
  footnote: "An application on two platforms counts in each row.",
};

describe("STATUS", () => {
  it("has every key, each with a glyph, a word and a color token", () => {
    expect(Object.keys(c.STATUS).sort()).toEqual([...STATUS_KEYS].sort());
    for (const key of STATUS_KEYS) {
      const s = c.STATUS[key]!;
      expect(s.glyph.length, key).toBeGreaterThan(0);
      expect(s.word.length, key).toBeGreaterThan(0);
      expect(s.token, key).toMatch(/^--gr-(red|yellow|green|accent|text|text-2)$/);
    }
  });

  it("refused reads 'Cleared, not allowed yet' in yellow; abandoned is never red", () => {
    expect(c.STATUS.refused!.word).toBe("Cleared, not allowed yet");
    expect(c.STATUS.refused!.token).toBe("--gr-yellow");
    expect(c.STATUS.abandoned!.token).not.toBe("--gr-red");
  });

  it("emoji-prone glyphs carry U+FE0E, and no glyph is an emoji", () => {
    for (const [key, s] of Object.entries(c.STATUS)) {
      if (/[⚠✓✕✉]/.test(s.glyph)) expect(s.glyph.endsWith(TEXT_STYLE), key).toBe(true);
    }
    for (const file of componentFiles) expect(read(file), file).not.toMatch(/\p{Extended_Pictographic}️|[\u{1F300}-\u{1FAFF}]/u);
  });

  it("statusChip fills placeholders and falls back to the short word", () => {
    expect(c.statusChip("limit-closed", { vars: { reset: "03:00" } }).textContent).toBe("‖ Closed until 03:00");
    expect(c.statusChip("limit-closed").textContent).toBe("‖ Closed");
    expect(c.statusChip("not-a-key").textContent).toBe("? Unknown");
  });

  it("fmtCount: 0 is a measured zero, unknown is a dash", () => {
    expect(c.fmtCount(0)).toBe("0");
    expect(c.fmtCount(0, false)).toBe("—");
    expect(c.fmtCount(null)).toBe("—");
  });
});

describe("component render", () => {
  const actions: Array<[string, unknown]> = [];
  const onAction = (id: string, item: unknown): void => { actions.push([id, item]); };

  it("stuckCard in all three densities, every state", () => {
    for (const state of ["stuck", "asked", "reopened", "owner-cleared", "refused", "submitted", "abandoned"]) {
      for (const density of ["card", "row", "timeline"]) {
        const el = c.stuckCard({ ...STUCK_ITEM, state }, { density, onAction });
        expect(el.getAttribute("data-state"), `${state}/${density}`).toBe(state);
        expect(el.querySelector('[data-action="copy-link"]'), `${state}/${density}`).toBeNull();
        expect(expectChipsComplete(el), `${state}/${density}`).toBeGreaterThan(0);
      }
    }
    const card = c.stuckCard(STUCK_ITEM, { density: "card", onAction });
    // Third-party text lands as text, never as markup.
    expect(card.querySelector("b")).toBeNull();
    expect(card.textContent).toContain("Text from ExampleATS: “<b>Please verify</b> you are human.”");
    (card.querySelector('[data-action="work-together"]') as HTMLButtonElement).click();
    expect(actions.at(-1)?.[0]).toBe("work-together");
    const timeline = c.stuckCard(STUCK_ITEM, { density: "timeline" });
    expect([...timeline.querySelectorAll(".st")].map((e) => e.getAttribute("data-status"))).toEqual(["stuck", "reopened", "owner-cleared", "submitted"]);
    // Read-only without onAction: no buttons at all.
    expect(c.stuckCard(STUCK_ITEM, { density: "card" }).querySelector("button")).toBeNull();
  });

  it("stuckCard row: opts.primary replaces the state's primary action (Today's A1 Open gig), null drops it", () => {
    const row = c.stuckCard(STUCK_ITEM, { density: "row", onAction, primary: "open-gig" });
    expect([...row.querySelectorAll("button")].map((b) => b.getAttribute("data-action"))).toEqual(["open-gig"]);
    expect(row.querySelector(".btn-primary")?.textContent).toBe("Open gig");
    expect(c.stuckCard(STUCK_ITEM, { density: "row", onAction, primary: null }).querySelector("button")).toBeNull();
    expect(c.stuckCard(STUCK_ITEM, { density: "row", onAction }).querySelector("button")?.getAttribute("data-action")).toBe("work-together");
  });

  it("lightsTable in live and day modes", () => {
    const live = c.lightsTable(BOARDS, { mode: "live", onAction });
    expect(expectChipsComplete(live)).toBeGreaterThan(0);
    expect(live.querySelector('[data-metric="light-worked"]')?.textContent).toBe("● 1 Worked");
    expect(live.querySelector('[data-metric="applied-board-c"]')?.textContent).toBe("—");
    (live.querySelector('[data-action="retry-source"]') as HTMLButtonElement).click();
    expect(actions.at(-1)?.[0]).toBe("retry-source");
    const day = c.lightsTable(BOARDS, { mode: "day" });
    expect(expectChipsComplete(day)).toBeGreaterThan(0);
    expect(day.querySelector("button")).toBeNull();
    expect(day.querySelector('[data-metric="applied-board-a"]')?.textContent).toBe("3 of 5");
    // The same model gives the same numbers in both modes.
    const metrics = (el: Element): Record<string, string> => Object.fromEntries([...el.querySelectorAll("[data-metric]")].map((m) => [m.getAttribute("data-metric"), m.textContent]));
    expect(metrics(day)).toEqual(metrics(live));
    expect(expectChipsComplete(c.lightsTable({ boards: [] }, { mode: "day" }))).toBe(1);
  });

  it("platformLevelChart: SVG bars, Unknown last, hidden table equals the bars", () => {
    const el = c.platformLevelChart(CHART, {});
    const rows = [...el.querySelectorAll(".pc-row")].map((r) => r.getAttribute("data-row"));
    expect(rows).toEqual(["ats-a", "ats-b", "unknown"]);
    expect(el.querySelector(".pc-chart")?.getAttribute("role")).toBe("img");
    expect(el.querySelector(".pc-chart")?.getAttribute("aria-label")).toBe("Applied by platform and level: ATS A 4, ATS B 3, Unknown 1.");
    const bar = el.querySelector("svg.pc-bar")!;
    expect(bar.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(el.querySelector('[data-metric="applied-total"]')?.textContent).toBe("8");
    const tableTotals = [...el.querySelectorAll(".pc-table tbody tr")].map((r) => [r.getAttribute("data-row"), r.lastElementChild?.textContent]);
    const barTotals = [...el.querySelectorAll(".pc-row")].map((r) => [r.getAttribute("data-row"), r.querySelector(".pc-n")?.textContent]);
    expect(tableTotals).toEqual(barTotals);
    // Levels use the accent ramp (a mix percentage), "No level" is hatched.
    const rects = [...el.querySelectorAll('.pc-row[data-row="ats-a"] rect.gr-level')] as unknown as SVGElement[];
    expect(rects.map((r) => r.style.getPropertyValue("--gr-level-mix"))).toEqual(["100%", "66%", ""]);
    expect(rects[2]?.getAttribute("fill")).toMatch(/^url\(#pc-hatch-/);
    expect(el.textContent).toContain(CHART.footnote);
    // Before levels exist: one plain bar per row and the note.
    const plain = c.platformLevelChart({ rows: CHART.rows }, {});
    expect(plain.querySelectorAll("rect.gr-level").length).toBe(0);
    expect(plain.textContent).toContain("Set priority levels to break this down.");
    expect(expectChipsComplete(c.platformLevelChart({ rows: [] }, {}))).toBe(1);
  });

  it("platformLevelChart: names each cause, unknown hours included", () => {
    const el = c.platformLevelChart({ ...CHART, causes: [{ cause: "hours-unknown", count: 2 }, { cause: "unknown-type", count: 1 }] }, {});
    expect([...el.querySelectorAll("details li")].map((li) => li.textContent)).toEqual(["Weekly hours not stated: 2", "Unknown engagement type: 1"]);
  });

  it("levelPill: short label, the ramp swatch, and No level", () => {
    const pill = c.levelPill(P2, { long: true });
    expect(pill.textContent).toBe("P2Level B");
    expect((pill.querySelector(".lvl-swatch") as HTMLElement).style.getPropertyValue("--gr-level-mix")).toBe("66%");
    const none = c.levelPill(null);
    expect(none.textContent).toBe("No level");
    expect(none.querySelector(".gr-level-none")).not.toBeNull();
  });

  it("limitRow: each state, Budget from, unknown never shows 0, evidence quoted", () => {
    const table = c.limitTable([
      { platform: "ATS A", used: { n: 5 }, budget: { n: 5 }, left: { n: 0 }, state: "limit-closed", resetAt: "03:00", budgetFrom: "learned-lower", evidence: { foundAt: "Dec 1", kind: "hit", resetAt: "03:00", text: "<i>Daily limit</i> reached." } },
      { platform: "ATS B", used: { n: 2 }, budget: { n: 9 }, left: { n: 7 }, state: "limit-open", budgetFrom: "config" },
      { platform: "ATS C", used: { n: 8 }, budget: { n: 10 }, left: { n: 2 }, state: "limit-near", budgetFrom: "learned-higher", learned: 12 },
      { platform: "ATS D", used: { n: 0, known: false }, budget: { known: false }, left: { known: false }, state: "limit-unknown" },
    ]);
    expect(expectChipsComplete(table)).toBe(4);
    const row = (p: string): string[] => [...table.querySelectorAll(`tbody[data-platform="${p}"] > tr:first-child td`)].map((td) => td.textContent ?? "");
    expect(row("ATS A")).toEqual(["ATS A", "5", "5", "learned (lower than yours)", "0", "‖ Closed until 03:00"]);
    expect(row("ATS C")[3]).toBe("your setting (learned 12 is higher, not used)");
    expect(row("ATS D")).toEqual(["ATS D", "—", "—", "—", "—", "? Limit unknown"]);
    expect(table.querySelector("i")).toBeNull();
    expect(table.textContent).toContain("Text from ATS A:");
    expect(table.querySelector('tbody[data-platform="ATS B"] .limit-evidence')).toBeNull();
  });

  it("limitRow renders a platform notice with markup as literal text (PANT-3120)", () => {
    const notice = '<img src=x onerror="alert(1)"><script>steal()</script><b>Limit</b> of 25 reached.';
    const row = c.limitRow({
      platform: "ATS A", used: { n: 25 }, budget: { n: 25 }, left: { n: 0 }, state: "limit-closed", resetAt: "03:00",
      budgetFrom: "learned", evidence: { foundAt: "Dec 1", kind: "hit", resetAt: "03:00", text: notice },
    });
    expect(row.querySelector("img, script, b")).toBeNull();
    expect(row.textContent).toContain(notice);
  });
});

describe("static rules for ui/components/ and ui/screens/", () => {
  it("appHtml() concatenates the components before the screens", () => {
    const src = viewSource();
    const lastComponent = Math.max(...componentFiles.map((f) => src.indexOf(`// ---- ui/${f} ----`)));
    const firstScreen = Math.min(...screenFiles.map((f) => src.indexOf(`// ---- ui/${f} ----`)));
    expect(componentFiles.length).toBeGreaterThanOrEqual(7);
    expect(componentFiles.every((f) => src.includes(`// ---- ui/${f} ----`))).toBe(true);
    expect(screenFiles.every((f) => src.includes(`// ---- ui/${f} ----`))).toBe(true);
    expect(lastComponent).toBeLessThan(firstScreen);
    // Every component file on disk is concatenated.
    const onDisk = fs.readdirSync(path.join(uiDir, "components")).filter((f) => f.endsWith(".js")).map((f) => `components/${f}`).sort();
    expect([...componentFiles].sort()).toEqual(onDisk);
  });

  it.each([...componentFiles, ...screenFiles])("%s writes no HTML or SVG strings", (file) => {
    const src = read(file);
    expect(src).not.toMatch(/\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write\(|DOMParser|createContextualFragment/);
    // No markup in string literals ("<div", '<svg', `<rect ...`).
    expect(src).not.toMatch(/["'`]\s*<\/?[a-zA-Z][\w-]*[\s>/]/);
  });

  it.each(componentFiles)("%s calls no tool and opens no link", (file) => {
    const src = read(file);
    expect(src).not.toMatch(/callTool|callServerTool|openLink|window\.open|location\./);
    if (file !== "components/openInT3Tab.js") expect(src).not.toContain("sendMessage");
  });

  it.each(screenFiles)("%s draws no status glyph, level color or count format of its own", (file) => {
    const src = read(file);
    // ASCII glyphs ("?") also appear as code; every other STATUS glyph is checked.
    for (const [key, s] of Object.entries(c.STATUS).filter(([, e]) => /[^\x00-\x7f]/.test(strip(e.glyph)))) {
      expect(src.includes(strip(s.glyph)), `${file} contains the ${key} glyph ${strip(s.glyph)}`).toBe(false);
    }
    expect(src).not.toMatch(/--gr-level|gr-level/);
    expect(src).not.toMatch(/\.toLocaleString\(/);
  });
});
