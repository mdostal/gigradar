// An in-process stand-in for the memory service, for tests only. It listens
// on a loopback port of its own, keeps notes in an array, and checks
// requests the way the real service does. No test talks to a real service.
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeMemoryService {
  url: string;
  /** Every request received, in order, with its Authorization header (undefined when none). */
  requests: Array<{ method: string; path: string; body: Record<string, unknown> | undefined; authorization?: string }>;
  /** Notes held, in the order they were remembered. */
  notes: Array<{ text: string; scope: string; tag: string | undefined }>;
  /** Adds a note as if something other than gigradar had written it. */
  seed(text: string, source?: string): void;
  /** Change how the service answers. */
  behave(mode: "ok" | "unhealthy" | "error" | "slow" | "not-json"): void;
  close(): Promise<void>;
}

const STATUSES = ["provisional", "confirmed", "superseded"];

function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
}

export interface FakeMemoryServiceOptions {
  /** Like MNEMOSYNE_API_TOKEN: every route but /health and /healthz needs it (or the admin token) as a Bearer token. */
  apiToken?: string;
  /** Like MNEMOSYNE_ADMIN_TOKEN: POST /remember needs it as a Bearer token. */
  adminToken?: string;
}

export async function startFakeMemoryService(options: FakeMemoryServiceOptions = {}): Promise<FakeMemoryService> {
  const requests: FakeMemoryService["requests"] = [];
  const notes: Array<{ text: string; scope: string; tag: string | undefined; source: string }> = [];
  let mode: "ok" | "unhealthy" | "error" | "slow" | "not-json" = "ok";

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      const path = req.url ?? "";
      const authorization = req.headers.authorization;
      requests.push({ method: req.method ?? "", path, body, ...(authorization === undefined ? {} : { authorization }) });
      const send = (status: number, data: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };

      if (mode === "slow") return; // never answers
      if (mode === "not-json") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html>proxy login page</html>");
        return;
      }
      if (req.method === "GET" && path === "/health") {
        return mode === "unhealthy" ? send(503, { ok: false, status: "degraded" }) : send(200, { ok: true, status: "ok" });
      }
      if (req.method === "GET" && path === "/healthz") return send(200, { alive: true });
      const bearer = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : undefined;
      if (options.apiToken && bearer !== options.apiToken && bearer !== options.adminToken) return send(401, { error: "unauthorized" });
      if (options.adminToken && path === "/remember" && bearer !== options.adminToken) return send(403, { error: "write requires the admin token" });
      if (mode === "error") return send(500, { error: "index command errored" });

      if (req.method === "POST" && path === "/remember") {
        const text = body?.text;
        if (typeof text !== "string" || !text.trim()) return send(400, { error: "text is required" });
        const { status, source_ref: ref } = body as { status?: unknown; source_ref?: { branch?: unknown } };
        if ((status === undefined) !== (ref === undefined)) return send(400, { error: "opts.status and opts.sourceRef must both be provided together, or both omitted to auto-detect" });
        if (status !== undefined && !STATUSES.includes(String(status))) return send(400, { error: `invalid status '${String(status)}'` });
        if (ref !== undefined && (typeof ref.branch !== "string" || !/^\S+$/.test(ref.branch))) return send(400, { error: "invalid source_ref: source_ref.branch must be a non-empty string with no whitespace" });
        const scope = typeof body?.scope === "string" ? body.scope : "personal";
        const tag = typeof body?.tag === "string" ? body.tag : undefined;
        notes.push({ text, scope, tag, source: `notes/${notes.length + 1}-${tag ?? "note"}.md` });
        return send(200, { ok: true, scope, chunks_upserted: 1, took_ms: 1 });
      }

      if (req.method === "POST" && path === "/recall") {
        const query = typeof body?.query === "string" ? body.query : "";
        const max = Number(body?.hits ?? body?.limit ?? 5);
        const wanted = words(query);
        const scope = typeof body?.scope === "string" ? body.scope : "personal";
        const hits = notes
          .filter((n) => n.scope === scope)
          .map((n) => {
            const have = new Set(words(n.text));
            const matched = wanted.filter((w) => have.has(w)).length;
            return { n, matched };
          })
          .filter((x) => x.matched > 0)
          .sort((a, b) => b.matched - a.matched)
          .slice(0, max)
          .map(({ n, matched }) => ({
            score: matched / Math.max(1, wanted.length),
            // The real service returns the stored note, including the header comment it adds.
            text: `<!-- remembered via the service scope=${n.scope} status=confirmed -->\n${n.text}`,
            source: n.source,
            location: `${n.source}:1`,
          }));
        return send(200, { query, total_hits: hits.length, scopes: [{ scope, hits }], took_ms: 1 });
      }
      return send(404, { error: "not found" });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    notes,
    seed(text, source = "notes/seeded.md") {
      notes.push({ text, scope: "personal", tag: undefined, source });
    },
    behave(next) {
      mode = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
