// PANT-1556: no MCP tool can submit an application, arm auto-fire or edit
// its rules (ARCHITECTURE.md's "assisted, not auto" rule; docs/t3-integration.md).
// Two independent checks:
// 1. statically, no file under src/mcp imports the submit adapters, the
//    auto-fire evaluator, the scheduler or src/app, or calls a submit-path
//    draft transition;
// 2. behaviourally, approving a draft and recording the user's own
//    submission never call a registered SubmitAdapter, and no tool call can
//    clear the kill switch.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { readRawConfig, saveConfig } from "../../lib/config/save.js";
import { getDraft, getGig, recordScan, saveDraft } from "../../lib/store/index.js";
import { registerSubmitAdapter } from "../../lib/submit/adapter.js";
import { callTool, connectedClient, makeGig, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const mcpDir = path.resolve(here, "..");

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full) : [full];
  });
}

function sourceFiles(): string[] {
  // .js covers the MCP Apps view code (apps/ui/app.js), which runs in the host's iframe.
  return walk(mcpDir).filter((f) => (f.endsWith(".ts") || f.endsWith(".js")) && !f.includes(`${path.sep}__tests__${path.sep}`));
}

/** Source with line and block comments removed, so doc comments naming the rule don't trip it. */
function codeOf(file: string): string {
  return fs
    .readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

function importSpecifiers(code: string): string[] {
  return [...code.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1] ?? "");
}

describe("src/mcp has no submit path (static)", () => {
  it("imports nothing from the submit adapters, auto-fire, the scheduler or src/app", () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const f of files) {
      for (const spec of importSpecifiers(codeOf(f))) {
        const bad = /(^|\/)submit\/|apply\/autofire|(^|\/)scheduler\/|^@\/|(^|\/)app\//.test(spec);
        expect({ file: path.relative(mcpDir, f), spec, bad }).toEqual({ file: path.relative(mcpDir, f), spec, bad: false });
      }
    }
  });

  it("references no submit adapter, auto-fire or in-flight submission transition", () => {
    const forbidden = ["getSubmitAdapter", "listSubmitAdapters", "evaluateAutoFire", "attemptAutoFire", "markDraftSubmitting", "markDraftFailed", ".submit("];
    for (const f of sourceFiles()) {
      const code = codeOf(f);
      for (const word of forbidden) {
        expect({ file: path.relative(mcpDir, f), hit: code.includes(word) ? word : null }).toEqual({ file: path.relative(mcpDir, f), hit: null });
      }
    }
  });

  it("no tool's input schema mentions autoFire or killSwitch", async () => {
    const { client, close } = await connectedClient();
    try {
      const { tools } = await client.listTools();
      for (const t of tools) expect({ tool: t.name, schema: JSON.stringify(t.inputSchema) }).not.toMatchObject({ schema: expect.stringMatching(/autoFire|killSwitch/) });
    } finally {
      await close();
    }
  });
});

describe("src/mcp has no submit path (behaviour)", () => {
  useIsolatedGigradarHome();
  const SOURCE_ID = "mcp-no-submit-source";
  const KEY = `${SOURCE_ID}:1`;
  const submit = vi.fn();
  registerSubmitAdapter({ id: SOURCE_ID, submit });

  it("approving a draft and recording the user's own submission never call a SubmitAdapter", async () => {
    saveConfig(validConfigDoc({ sources: [{ id: SOURCE_ID, enabled: true }], applyProfile: { email: "a@example.com" } }));
    recordScan([{ sourceId: SOURCE_ID, gigs: [{ ...makeGig({ sourceId: SOURCE_ID, externalId: "1", title: "Fractional CTO" }), tier: "green" }] }]);
    saveDraft(KEY, { coverText: "Hi", answers: {} });

    parseJsonResult(await callTool("set_draft_status", { key: KEY, status: "approved" }));
    expect(getDraft(KEY)?.status).toBe("approved");
    expect(getGig(KEY)?.status).toBe("new");
    expect(submit).not.toHaveBeenCalled();

    parseJsonResult(await callTool("mark_draft_submitted", { key: KEY }));
    expect(getDraft(KEY)?.status).toBe("submitted");
    expect(submit).not.toHaveBeenCalled();
  });

  it("once the kill switch is engaged, no config tool can clear it or arm a rule", async () => {
    saveConfig(validConfigDoc({ autoFire: { killSwitch: false, rules: [] } }));
    parseJsonResult(await callTool("engage_kill_switch"));
    const armed = { killSwitch: false, rules: [{ sourceId: "braintrust", tier: "green", enabled: true, minApprovals: 1, dailyCap: 9 }] };
    await callTool("save_config_section", { autoFire: armed });
    await callTool("save_config_section", { schedule: "0 8 * * *", autoFire: armed });
    expect(readRawConfig().autoFire).toEqual({ killSwitch: true, rules: [] });
  });
});
