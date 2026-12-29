// The T3 Code project files (PANT-1559): t3.json's actions must run scripts
// that exist, and the project skills may only name MCP tools the server
// really registers, so neither drifts when a script or tool is renamed.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { connectedClient, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const root = path.resolve(__dirname, "../../..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

interface T3Script {
  name: string;
  command: string;
  icon?: string;
  previewUrl?: string;
}

describe("t3.json", () => {
  const t3 = JSON.parse(read("t3.json")) as {
    iconPath?: string;
    defaultThreadEnvMode?: string;
    scripts: T3Script[];
  };
  const npmScripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;

  it("only runs npm scripts that exist", () => {
    expect(t3.scripts.length).toBeGreaterThan(0);
    for (const script of t3.scripts) {
      const match = /^npm (?:run )?([\w:-]+)$/.exec(script.command);
      expect(match, `${script.name}: ${script.command}`).not.toBeNull();
      const target = match?.[1] ?? "";
      if (target !== "ci") expect(npmScripts, script.name).toHaveProperty(target);
    }
  });

  it("uses values T3 accepts and an icon that exists", () => {
    expect(["local", "worktree"]).toContain(t3.defaultThreadEnvMode);
    expect(existsSync(path.join(root, t3.iconPath!))).toBe(true);
    for (const script of t3.scripts) {
      if (script.icon) expect(["play", "test", "lint", "configure", "build", "debug"]).toContain(script.icon);
    }
  });

  it("previews the local page on loopback only", () => {
    const previews = t3.scripts.flatMap((s) => (s.previewUrl ? [s.previewUrl] : []));
    expect(previews.map((url) => new URL(url).hostname)).toEqual(["127.0.0.1"]);
  });
});

describe("project skills", () => {
  it.each(["gigradar", "gigradar-apply", "gigradar-hiring-posts"])("%s names only registered MCP tools", async (skill) => {
    const text = read(`.claude/skills/${skill}/SKILL.md`);
    expect(text).toMatch(new RegExp(`^---\\nname: ${skill}\\ndescription: .+\\n---\\n`));
    // A backticked snake_case word, optionally followed by a call: `run_scan`, `list_gigs(view: ...)`.
    const named = new Set([...text.matchAll(/`([a-z]+(?:_[a-z]+)+)(?:\(|`)/g)].flatMap((m) => (m[1] ? [m[1]] : [])));
    expect(named.size).toBeGreaterThan(0);
    const { client, close } = await connectedClient();
    try {
      const registered = new Set((await client.listTools()).tools.map((t) => t.name));
      expect([...named].filter((name) => !registered.has(name))).toEqual([]);
    } finally {
      await close();
    }
  });
});
