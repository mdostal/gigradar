/**
 * Asks a partner's MCP server which tools this key may use (PANT-4914).
 *
 * It sends `initialize` and `tools/list`. Some servers (DealFrame) list their
 * tools to anyone, so for those `testCall` names one tool to call with the key.
 * It is called without arguments, and only while the server marks it as
 * read-only and does not say it costs anything. No other tool is called. The key travels only
 * in the Authorization header, only over https or to this computer, and
 * never past a redirect. The partner's own error text can hold anything, so
 * it is dropped here and callers get a fixed outcome.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";

export type McpAnswer =
  /** `version` is what the server reports about itself, or null. */
  | { outcome: "tools"; version: string | null; tools: string[] }
  | { outcome: "refused" }
  /** The tools were listed, but the test call was refused or was not safe to make, so the key proves nothing. */
  | { outcome: "unconfirmed" }
  | { outcome: "unreachable" }
  /** Something answered, but not as an MCP server. `status` is its HTTP status when it gave one. */
  | { outcome: "failed"; status?: number };

const TIMEOUT_MS = 5000;
const MAX_PAGES = 10;

/** True for an address a key may be sent to: https anywhere, or http on this computer. */
export function safeForKey(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.username || u.password) return false;
    return u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname));
  } catch {
    return false;
  }
}

/** True when a tool's own description says that calling it draws from a paid balance (DealFrame's two documented wordings). */
export const saysItSpends = (description = "") => /^\s*costs actions|metered:\s*spends actions/i.test(description);

export async function listMcpTools(url: string, key: string, testCall?: string, timeoutMs = TIMEOUT_MS): Promise<McpAnswer> {
  if (!safeForKey(url)) return { outcome: "failed" };
  const signal = AbortSignal.timeout(timeoutMs);
  let answered = false;
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
    fetch: async (input, init) => {
      const response = await fetch(input, {
        ...init,
        redirect: "error",
        signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
      });
      answered = true;
      return response;
    },
  });
  const client = new Client({ name: "gigradar", version: "1.0.0" });
  try {
    await client.connect(transport, { timeout: timeoutMs });
    const tools: string[] = [];
    let test: { safe: boolean } | undefined;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await client.listTools(cursor ? { cursor } : undefined, { timeout: timeoutMs });
      tools.push(...result.tools.map((t) => t.name));
      const found = testCall ? result.tools.find((t) => t.name === testCall) : undefined;
      if (found) test = { safe: found.annotations?.readOnlyHint === true && !saysItSpends(found.description) };
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    if (testCall && test) {
      if (!test.safe) return { outcome: "unconfirmed" };
      try {
        if ((await client.callTool({ name: testCall }, undefined, { timeout: timeoutMs })).isError) return { outcome: "unconfirmed" };
      } catch (e) {
        if (e instanceof McpError) return { outcome: "unconfirmed" };
        throw e;
      }
    }
    return { outcome: "tools", version: client.getServerVersion()?.version ?? null, tools };
  } catch (e) {
    if (e instanceof StreamableHTTPError && (e.code === 401 || e.code === 403)) return { outcome: "refused" };
    if (!answered) return { outcome: "unreachable" };
    return { outcome: "failed", ...(e instanceof StreamableHTTPError && e.code && e.code > 0 ? { status: e.code } : {}) };
  } finally {
    await client.close().catch(() => undefined);
  }
}
