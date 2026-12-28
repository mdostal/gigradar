// Runs guard/send_guard.py the way Claude Code runs a hook: one process per event, JSON on standard input.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const GUARD = fileURLToPath(new URL("../send_guard.py", import.meta.url));
export const { expression: READ, click: CLICK } = JSON.parse(execFileSync("python3", [GUARD, "read"], { encoding: "utf8" })) as
  { expression: string; click: { action: string; selector: string } };

const T3 = "mcp__t3-code__preview_";

export function guardIn(votum?: { socket: string; openerFile: string }) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "gr-guard-"));
  const setUp = (value: unknown) => fs.writeFileSync(path.join(state, "votum.json"), JSON.stringify(value));
  const allow = (sites: string[]) => votum && setUp({ socket: votum.socket, tokenFile: votum.openerFile, sites });
  allow(["mail.google.com"]);
  let calls = 0;

  const run = (event: Record<string, unknown>) => new Promise<{ blocked: boolean; says: string }>((resolve, reject) => {
    const child = spawn("python3", [GUARD], { env: { ...process.env, SEND_GUARD_STATE: state }, stdio: ["pipe", "ignore", "pipe"] });
    let says = "";
    child.stderr.on("data", (chunk) => { says += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ blocked: code !== 0, says }));
    child.stdin.end(JSON.stringify(event));
  });
  const pre = (tool: string, input: unknown, session = "s1", id = `c${++calls}`) =>
    run({ hook_event_name: "PreToolUse", session_id: session, tool_use_id: id, tool_name: tool, tool_input: input });
  const post = (tool: string, input: unknown, response: unknown, session = "s1", id = `c${calls}`) =>
    run({ hook_event_name: "PostToolUse", session_id: session, tool_use_id: id, tool_name: tool, tool_input: input, tool_response: response });
  const content = (value: unknown) => [{ type: "text", text: JSON.stringify(value) }];

  return {
    state, allow, pre, post, content,
    atPage: (url: string, tab = "tab-1") => post(`${T3}status`, { tabId: tab }, content({ tabId: tab, url })),
    release: (release: object, session = "s1", tab = "tab-1") =>
      post("mcp__gigradar__release_outreach", { id: 1, tabId: tab }, content({ released: true, release }), session, "r1"),
    async read(page: unknown, session = "s1", tab = "tab-1", expression = READ) {
      const before = await pre(`${T3}evaluate`, { tabId: tab, expression }, session);
      if (before.blocked) return before;
      return post(`${T3}evaluate`, { tabId: tab, expression }, content({ value: page }), session);
    },
    click: (session = "s1", tab = "tab-1", more = {}) => pre(`${T3}act`, { ...CLICK, tabId: tab, ...more }, session),
    close: () => fs.rmSync(state, { recursive: true, force: true }),
  };
}
