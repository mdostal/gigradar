/**
 * Asks a partner's MCP server which tools this key may use (PANT-4914).
 *
 * It sends `initialize` and `tools/list` and nothing else: no tool is
 * called, so no record is read and nothing is changed. The key travels only
 * in the Authorization header, only over https or to this computer, and
 * never past a redirect. The partner's own error text can hold anything, so
 * it is dropped here and callers get a fixed outcome.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export type McpAnswer =
  /** `version` is what the server reports about itself, or null. */
  | { outcome: "tools"; version: string | null; tools: string[] }
  | { outcome: "refused" }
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

export async function listMcpTools(url: string, key: string, timeoutMs = TIMEOUT_MS): Promise<McpAnswer> {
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
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await client.listTools(cursor ? { cursor } : undefined, { timeout: timeoutMs });
      tools.push(...result.tools.map((t) => t.name));
      cursor = result.nextCursor;
      if (!cursor) break;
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
