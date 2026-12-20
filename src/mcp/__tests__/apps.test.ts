// PANT-1557: the three MCP Apps (Shortlist, Gig detail, Draft review).
// Server side only: the ui:// resources, the open_* tools' metadata and
// payloads, the inlined ext-apps runtime, and static checks on the view
// code (untrusted text never goes through innerHTML; no submit path).
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { describe, expect, it } from "vitest";
import { saveConfig } from "../../lib/config/save.js";
import { saveCounterpartyVerification } from "../../lib/forensics/counterparty-vet.js";
import { recordApplication, recordScan, saveDraft, setDraftStatus } from "../../lib/store/index.js";
import { APP_URIS } from "../apps/register.js";
import { appHtml, inlineExtAppsBundle, viewSource } from "../apps/html.js";
import { CORE_IGNORE_REASONS, copyReadyText, shortlistView } from "../apps/views.js";
import { callTool, connectedClient, expectToolError, makeGig, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

// The whole view code as inlined: ui/components/*.js, ui/screens/*.js and the ui/app.js bootstrap.
const appJs = viewSource();

function seed(): void {
  saveConfig(validConfigDoc() as never);
  recordScan([
    {
      sourceId: "braintrust",
      gigs: [
        { ...makeGig({ sourceId: "braintrust", externalId: "1", title: "Fractional CTO", company: "Acme", description: "Lead the platform." }), tier: "green", matchBand: "in-band", matchScore: 0.9, raw: { secretish: "scraped" } },
        { ...makeGig({ sourceId: "braintrust", externalId: "2", title: "Data Engineer" }), tier: "yellow", matchBand: "near-band" },
        { ...makeGig({ sourceId: "braintrust", externalId: "3", title: "Night Shift" }), tier: "red", matchBand: "out-of-band" },
      ],
    },
  ]);
}

function structured(result: Awaited<ReturnType<typeof callTool>>): Record<string, unknown> {
  expect(result.isError ?? false).toBe(false);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as Record<string, unknown>;
}

describe("app resources", () => {
  it("lists one ui:// resource per app and serves self-contained HTML", async () => {
    const { client, close } = await connectedClient();
    try {
      const { resources } = await client.listResources();
      const uris = resources.map((r) => r.uri).sort();
      expect(uris).toEqual(Object.values(APP_URIS).sort());
      for (const [app, uri] of Object.entries(APP_URIS)) {
        const { contents } = await client.readResource({ uri });
        expect(contents).toHaveLength(1);
        const c = contents[0] as { mimeType: string; text: string; _meta?: { ui?: { csp?: unknown } } };
        expect(c.mimeType).toBe(RESOURCE_MIME_TYPE);
        expect(c.text).toContain(`data-app="${app}"`);
        expect(c.text).toContain("globalThis.McpExtApps=");
        // No external scripts or stylesheets: the sandbox has no network.
        expect(c.text).not.toMatch(/<script[^>]+src=|<link[^>]+stylesheet/i);
        expect(c._meta?.ui?.csp).toEqual({ connectDomains: [], resourceDomains: [] });
      }
    } finally {
      await close();
    }
  });

  it("each app tool points at its app resource", async () => {
    const { client, close } = await connectedClient();
    try {
      const { tools } = await client.listTools();
      const meta = (name: string) => (tools.find((t) => t.name === name)?._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri;
      expect(meta("open_shortlist")).toBe(APP_URIS.shortlist);
      expect(meta("open_gig")).toBe(APP_URIS["gig-detail"]);
      expect(meta("open_draft")).toBe(APP_URIS["draft-review"]);
      expect(meta("get_weekly_review")).toBe(APP_URIS["weekly-review"]);
      expect(meta("open_board_health")).toBe("ui://gigradar/boards.html");
      expect(meta("open_daily_report")).toBe("ui://gigradar/daily-report.html");
    } finally {
      await close();
    }
  });

  it("the inlined runtime's script body can't close its own <script> early", () => {
    const html = appHtml("shortlist");
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(scripts).toHaveLength(2);
    expect(scripts[1]?.[1]).toContain("McpExtApps");
  });
});

describe("inlineExtAppsBundle", () => {
  it("turns the trailing export list into globalThis.McpExtApps", () => {
    const out = inlineExtAppsBundle("var a=1;function b(){return 2}export{a as One,b};");
    const g: Record<string, unknown> = {};
    new Function("globalThis", out)(g);
    expect((g.McpExtApps as Record<string, unknown>).One).toBe(1);
    expect(((g.McpExtApps as Record<string, unknown>).b as () => number)()).toBe(2);
  });

  it("throws on a bundle without a trailing export list", () => {
    expect(() => inlineExtAppsBundle("var a=1;")).toThrow(/bundle shape/);
  });

  it("the real ext-apps bundle exposes App and the theme helpers", () => {
    const html = appHtml("gig-detail");
    const runtime = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0]?.[1] ?? "";
    for (const name of ["App", "applyDocumentTheme", "applyHostStyleVariables"]) {
      expect(runtime).toMatch(new RegExp(`"${name}":`));
    }
  });
});

describe("open_shortlist", () => {
  it("returns the glance header and slim rows (no raw, no description)", async () => {
    seed();
    const view = structured(await callTool("open_shortlist", { view: "all" }));
    expect(view.glance).toMatchObject({ tierCounts: { green: 1, yellow: 1, red: 1, none: 0 }, newCount: 3, openIssues: 0 });
    expect(view.rankBuckets).toEqual(["Top", "Maybe"]);
    const rows = view.rows as Record<string, unknown>[];
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r).not.toHaveProperty("raw");
      expect(r).not.toHaveProperty("description");
    }
    expect(JSON.stringify(view)).not.toContain("scraped");
  });

  it("filters by tier and reports a draft's status on its row", async () => {
    seed();
    saveDraft("braintrust:1", { coverText: "Hi", answers: {} });
    const view = structured(await callTool("open_shortlist", { view: "all", tier: "green" }));
    const rows = view.rows as { key: string; draftStatus: string | null }[];
    expect(rows.map((r) => r.key)).toEqual(["braintrust:1"]);
    expect(rows[0]?.draftStatus).toBe("draft");
  });

  it("works before any setup (empty store, no config)", async () => {
    const view = await shortlistView();
    expect(view.rows).toEqual([]);
    expect(view.total).toBe(0);
  });
});

describe("open_gig", () => {
  it("returns the gig without raw, with per-rule gate reasons", async () => {
    seed();
    const view = structured(await callTool("open_gig", { key: "braintrust:1" }));
    const gig = view.gig as Record<string, unknown>;
    expect(gig.title).toBe("Fractional CTO");
    expect(gig.description).toBe("Lead the platform.");
    expect(gig).not.toHaveProperty("raw");
    const gate = view.gate as { rules: { id: string; outcome: string; reason: string }[] } | null;
    expect(gate).not.toBeNull();
    expect(gate!.rules.length).toBeGreaterThan(0);
    for (const rule of gate!.rules) expect(rule.reason.length).toBeGreaterThan(0);
    expect(view.rankBuckets).toEqual(["Top", "Maybe"]);
  });

  it("is a tool error for an unknown key", async () => {
    seed();
    expect(expectToolError(await callTool("open_gig", { key: "braintrust:nope" }))).toMatch(/nope/);
  });

  it("carries the counterparty warning and its badge on the gig and its shortlist row (PANT-2905)", async () => {
    seed();
    saveCounterpartyVerification({
      key: "entity:acme", domain: null, entityName: "Acme", verdict: "high_risk", riskScore: 85,
      signals: [{ code: "fee", severity: "high_risk", label: "Asks for a fee", detail: "onboarding fee" }],
      rdapCreatedAt: null, rdapCountry: null, checkedAt: "2026-12-19T00:00:00Z", userDisposition: null, dispositionNote: null, updatedAt: "2026-12-19T00:00:00Z",
    });
    const detail = structured(await callTool("open_gig", { key: "braintrust:1" }));
    expect(detail.scamBadge).toEqual({ label: "Scam risk", tone: "danger", title: "Asks for a fee: onboarding fee" });
    const rows = structured(await callTool("open_shortlist", { view: "all" })).rows as { key: string; scamBadge?: unknown }[];
    expect(rows.find((r) => r.key === "braintrust:1")?.scamBadge).toEqual(detail.scamBadge);
    expect(rows.find((r) => r.key === "braintrust:2")).not.toHaveProperty("scamBadge");
  });
});

describe("Ignore reason chips (PANT-3100)", () => {
  it("shortlist and gig payloads carry the core chips, then config ignoreReasons", async () => {
    saveConfig(validConfigDoc({ ignoreReasons: ["Hands-on coding role", "Not a fit"] }) as never);
    recordScan([{ sourceId: "braintrust", gigs: [makeGig({ sourceId: "braintrust", externalId: "1", title: "A" })] }]);
    const expected = [...CORE_IGNORE_REASONS, "Hands-on coding role"];
    expect(structured(await callTool("open_shortlist", { view: "all" })).ignoreReasons).toEqual(expected);
    expect(structured(await callTool("open_gig", { key: "braintrust:1" })).ignoreReasons).toEqual(expected);
  });

  it("without config the chips are the core presets", async () => {
    expect((await shortlistView()).ignoreReasons).toEqual([...CORE_IGNORE_REASONS]);
  });
});

describe("open_draft", () => {
  it("returns the draft with copy-ready text", async () => {
    seed();
    saveDraft("braintrust:1", { coverText: "Hello there", answers: { "Why you?": "Fit." } });
    setDraftStatus("braintrust:1", "approved");
    const view = structured(await callTool("open_draft", { key: "braintrust:1" }));
    expect((view.draft as { status: string }).status).toBe("approved");
    expect(view.copyText).toBe("Hello there\n\nWhy you?\nFit.");
  });

  it("returns draft: null for a gig with no draft, and an error for an unknown key", async () => {
    seed();
    expect(structured(await callTool("open_draft", { key: "braintrust:2" }))).toEqual({ draft: null, gigKey: "braintrust:2", copyText: "" });
    expectToolError(await callTool("open_draft", { key: "nope:1" }));
  });

  it("copyReadyText skips an empty cover text", () => {
    expect(copyReadyText({ content: { coverText: "  ", answers: { Q: "A" } } })).toBe("Q\nA");
  });
});

describe("app view code (viewSource(): ui/components/*.js, ui/screens/*.js and ui/app.js)", () => {
  it("parses as JavaScript", () => {
    expect(() => new Function(appJs)).not.toThrow();
  });

  it("never writes HTML from data", () => {
    expect(appJs).not.toMatch(/\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write\(/);
  });

  it("only calls existing gigradar tools, and never arms auto-fire or saves config", async () => {
    const called = new Set([...appJs.matchAll(/callTool\("([a-z_]+)"/g)].map((m) => m[1]));
    const { client, close } = await connectedClient();
    try {
      const names = new Set((await client.listTools()).tools.map((t) => t.name));
      for (const name of called) expect(names.has(name ?? ""), name).toBe(true);
    } finally {
      await close();
    }
    expect(called.has("mark_draft_submitted")).toBe(true);
    for (const name of called) expect(name).not.toMatch(/kill_switch|autofire|auto_fire|save_config/);
  });

  it("never reaches the system browser: no app.openLink, window.open or frame navigation", () => {
    expect(appJs).not.toContain("app.openLink(");
    expect(appJs).not.toMatch(/window\.open\(|location\.href\s*=/);
  });

  it("offers no Copy link action in any view", () => {
    expect(appJs).not.toMatch(/copy[\s_-]*link/i);
  });

  it("sends chat messages only from ui/components/openInT3Tab.js", () => {
    const files = appJs.split(/^\/\/ ---- ui\/(\S+) ----$/m);
    const callers = files.flatMap((part, i) => (i % 2 === 1 && files[i + 1]?.includes("app.sendMessage(") ? [part] : []));
    expect(callers).toEqual(["components/openInT3Tab.js"]);
  });
});

it("filters before paging and keeps private rules and numeric priority reasons out of every app", async () => {
  seed();
  const key = "braintrust:1";
  const level = { id: "alpha", label: "Alpha", rate: { unit: "hour", atLeast: 876543 } };
  expect(saveConfig(validConfigDoc({ apply: { priorityLevels: [level] } })).ok).toBe(true);
  const { setPriorityLevel } = await import("../../lib/store/gigs.js");
  setPriorityLevel(key, { source: "manual", levelId: level.id, reasons: ["choice 654321"] });
  saveDraft(key, { coverText: "Hello", answers: {} });
  recordApplication({ gigKey: key, channel: "manual", submittedAt: new Date().toISOString(), resumeUsed: null, answersUsed: null, confirmation: null });
  let boardChart: unknown;
  for (const name of ["open_shortlist", "open_gig", "open_draft", "open_today", "open_engagements", "open_board_health", "open_daily_report"]) {
    const result = await callTool(name, name === "open_shortlist" ? { view: "all" } : ["open_gig", "open_draft"].includes(name) ? { key } : {});
    const payload = structured(result);
    expect(JSON.stringify(result), name).not.toMatch(/876543|atLeast|654321|priorityReasons|priorityAssignment/);
    if (name === "open_board_health") boardChart = payload.chart;
    if (name === "open_daily_report") {
      expect(payload.applied).toMatchObject({ totals: [1, 0], levels: [{ id: "alpha", label: "Alpha", index: 0 }] });
      expect(payload.applied).toEqual(boardChart);
    }
    if (name === "open_gig") expect(payload.gig).toMatchObject({ levelLabel: "Alpha", levelIndex: 0, levelId: "alpha" });
  }
  expect(structured(await callTool("open_shortlist", { view: "all", levelId: "alpha" })).rows)
    .toEqual([expect.objectContaining({ key, levelLabel: "Alpha", levelIndex: 0, levelId: "alpha" })]);
  expect(structured(await callTool("open_shortlist", { view: "all", levelId: "_none" })).total).toBe(2);
});
