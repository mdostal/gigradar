import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "../../../mcp/server.js";
import { closeDb } from "../../store/index.js";
import { parseInstallArgs } from "../../../../scripts/t3-install.js";
import { defaultT3SettingsPath, mergeT3Settings, readT3PluginManifest, t3ServerEntry } from "../plugin.js";

const repo = path.resolve(__dirname, "../../../..");
const manifest = readT3PluginManifest(repo);
const entry = t3ServerEntry(manifest, { repo: "/opt/gigradar", dataHome: "/Users/me/.local/share" });

let tmp: string;
let originalXdgDataHome: string | undefined;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-t3-plugin-"));
  originalXdgDataHome = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = tmp;
});
afterEach(() => {
  closeDb();
  if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalXdgDataHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("the T3 plugin manifest", () => {
  it("lists only tools the server really has, the three apps included", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t3-plugin-test", version: "0.0.0" });
    await Promise.all([createServer().connect(serverTransport), client.connect(clientTransport)]);
    const names = new Set((await client.listTools()).tools.map((t) => t.name));
    await client.close();

    expect(manifest.apps).toEqual(["open_shortlist", "open_gig", "open_draft", "open_today", "open_engagements", "open_board_health", "open_daily_report"]);
    for (const name of [...manifest.apps, ...manifest.engagementTools, ...manifest.knowledgeGraphTools, ...manifest.browserApplyTools]) expect(names, name).toContain(name);
    // Every knowledge graph tool the server has is in the list.
    const graphTools = [...names].filter((n) => /career_(graph|node|nodes|interview|interviews)$|knowledge|deep_dive|corpus|interview_topic/.test(n));
    expect([...manifest.knowledgeGraphTools].sort()).toEqual(expect.arrayContaining(graphTools.sort()));
  });

  it("names skills that exist", () => {
    for (const skill of manifest.skills) expect(fs.existsSync(path.join(repo, skill, "SKILL.md")), skill).toBe(true);
  });

  it("fills in absolute paths, one data home, optional config home and no notifications", () => {
    expect(entry).toEqual({
      command: "npm",
      args: ["--silent", "--prefix", "/opt/gigradar", "run", "mcp"],
      env: { XDG_DATA_HOME: "/Users/me/.local/share", GIGRADAR_DISABLE_NOTIFICATIONS: "1" },
    });
    expect(t3ServerEntry(manifest, { repo: "/opt/gigradar", dataHome: "/data", configHome: "/cfg" }).env).toEqual({
      XDG_DATA_HOME: "/data",
      XDG_CONFIG_HOME: "/cfg",
      GIGRADAR_DISABLE_NOTIFICATIONS: "1",
    });
    expect(() => t3ServerEntry(manifest, { repo: ".", dataHome: "/x" })).toThrow(/absolute/);
    expect(() => t3ServerEntry(manifest, { repo: "/opt/gigradar", dataHome: "/x", configHome: "rel" })).toThrow(/absolute/);
  });
});

describe("mergeT3Settings", () => {
  it("creates the file's content when T3 has no settings yet", () => {
    const merged = mergeT3Settings(undefined, "gigradar", entry);
    expect(merged.changed).toBe(true);
    expect(JSON.parse(merged.text)).toEqual({ mcpServers: { gigradar: entry } });
  });

  it("keeps every other setting and server, and the user's own fields on the entry", () => {
    const existing = JSON.stringify({
      theme: "dark",
      mcpServers: {
        github: { command: "gh-mcp", env: { TOKEN: "${GITHUB_TOKEN}" } },
        gigradar: { command: "old", enabled: false, env: { EXTRA: "1", XDG_DATA_HOME: "/old" } },
      },
    });
    const doc = JSON.parse(mergeT3Settings(existing, "gigradar", entry).text);
    expect(doc.theme).toBe("dark");
    expect(doc.mcpServers.github).toEqual({ command: "gh-mcp", env: { TOKEN: "${GITHUB_TOKEN}" } });
    expect(doc.mcpServers.gigradar).toEqual({ ...entry, enabled: false, env: { EXTRA: "1", ...entry.env } });
  });

  it("changes nothing the second time", () => {
    const once = mergeT3Settings("{}", "gigradar", entry);
    const twice = mergeT3Settings(once.text, "gigradar", entry);
    expect(twice.changed).toBe(false);
    expect(twice.text).toBe(once.text);
  });

  it("refuses a file it cannot read rather than replacing it", () => {
    expect(() => mergeT3Settings("{ not json", "gigradar", entry)).toThrow(/left alone/);
    expect(() => mergeT3Settings("[]", "gigradar", entry)).toThrow(/left alone/);
    expect(() => mergeT3Settings('{"mcpServers": []}', "gigradar", entry)).toThrow(/left alone/);
  });
});

describe("t3:install arguments", () => {
  it("is a dry run on T3's default settings file unless told otherwise", () => {
    const prevConfig = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;
    try {
      const args = parseInstallArgs([]);
      expect(args.write).toBe(false);
      expect(args.settings).toBe(defaultT3SettingsPath());
      expect(args.dataHome).toBe(tmp);
      expect(args.configHome).toBeUndefined();
      expect(parseInstallArgs(["--write", "--settings", "/a/settings.json", "--data-home", "/d", "--config-home", "/c"])).toEqual({
        write: true,
        settings: "/a/settings.json",
        dataHome: "/d",
        configHome: "/c",
      });
      process.env.XDG_CONFIG_HOME = "/env/config";
      expect(parseInstallArgs([]).configHome).toBe("/env/config");
      expect(() => parseInstallArgs(["--settings"])).toThrow(/needs a path/);
      expect(() => parseInstallArgs(["--config-home"])).toThrow(/needs a path/);
      expect(() => parseInstallArgs(["--force"])).toThrow(/unknown argument/);
    } finally {
      if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevConfig;
    }
  });
});
