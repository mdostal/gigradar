// memory-http: a gigradar memory backend that speaks plain HTTP to a memory
// service you run yourself. It lives outside the core (src/) on purpose:
// the core knows the MemoryBackend contract and nothing about any service.
//
// Service shape:
//   GET  /health   -> JSON with `ok: true`
//   POST /recall   {query, limit, hits, scope?}
//                  -> {query, total_hits, scopes: [{scope, hits: [{score, text, source, location}]}]}
//   POST /remember {text, scope?, tag?, status?, source_ref?} -> JSON
//
// Select it in config.json:
//   "memory": {
//     "backend": "memory-http",
//     "plugin": "/absolute/path/to/gigradar/plugins/memory-http/index.mjs",
//     "settings": { "baseUrl": "env:GIGRADAR_MEMORY_URL" }
//   }
//
// Plain ES module with no dependencies, so the app can import it as it is.
// The base URL may carry a credential: it is never put in an error message.

const MARKER = /^\[gigradar:([a-z0-9-]+):([^\]\n]+)\]\s*\n?/i;
const DEFAULT_TIMEOUT_MS = 4000;
const STATUSES = ["provisional", "confirmed", "superseded"];

function setting(settings, key) {
  const value = settings[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** `[gigradar:<kind>:<key>]` on the first line lets a recalled note be traced back to its record. */
export function noteText(record) {
  const provenance = [record.source ? `source: ${record.source}` : null, `saved: ${record.updatedAt}`].filter(Boolean).join("; ");
  return `[gigradar:${record.kind}:${record.key}]\n${record.text}\n(${provenance})`;
}

/** Splits a recalled note into the record it names, if any, and its text. */
export function parseNote(text) {
  const body = String(text ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
  const marker = MARKER.exec(body);
  if (!marker) return { kind: null, key: null, text: body };
  return { kind: marker[1].toLowerCase(), key: marker[2].trim(), text: body.slice(marker[0].length).trim() };
}

export function createHttpMemoryBackend(settings = {}) {
  const baseUrl = setting(settings, "baseUrl");
  if (!baseUrl) throw new Error('memory-http: settings.baseUrl is required (a URL, or an "env:VAR_NAME" reference)');
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new Error("memory-http: settings.baseUrl is not a valid URL");
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") throw new Error("memory-http: settings.baseUrl must be http or https");

  const scope = setting(settings, "scope");
  const tag = setting(settings, "tag") ?? "gigradar";
  const status = setting(settings, "status") ?? "confirmed";
  if (!STATUSES.includes(status)) throw new Error(`memory-http: settings.status must be one of ${STATUSES.join(", ")}`);
  const branch = setting(settings, "branch") ?? "gigradar";
  if (/\s/.test(branch)) throw new Error("memory-http: settings.branch must not contain whitespace");
  const timeoutMs = typeof settings.timeoutMs === "number" && settings.timeoutMs > 0 ? settings.timeoutMs : DEFAULT_TIMEOUT_MS;

  const root = base.href.endsWith("/") ? base.href : `${base.href}/`;
  let healthy = false;

  /** One request. Errors name the method, path and status; never the base URL. */
  async function call(method, path, body) {
    let response;
    try {
      response = await fetch(new URL(path.replace(/^\//, ""), root), {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const reason = e && e.name === "TimeoutError" ? `timed out after ${timeoutMs} ms` : "could not reach the memory service";
      throw new Error(`memory-http: ${method} ${path} ${reason}`);
    }
    let data;
    try {
      data = await response.json();
    } catch {
      data = undefined;
    }
    if (!response.ok) {
      const detail = data && typeof data.error === "string" ? `: ${data.error.slice(0, 200)}` : "";
      throw new Error(`memory-http: ${method} ${path} returned ${response.status}${detail}`);
    }
    if (data === undefined || data === null || typeof data !== "object") throw new Error(`memory-http: ${method} ${path} did not return JSON`);
    return data;
  }

  async function ensureHealthy() {
    if (healthy) return;
    const health = await call("GET", "/health");
    if (health.ok !== true) throw new Error("memory-http: GET /health did not report ok: true");
    healthy = true;
  }

  async function guarded(work) {
    await ensureHealthy();
    try {
      return await work();
    } catch (e) {
      // Check health again before the next call.
      healthy = false;
      throw e;
    }
  }

  return {
    id: "memory-http",

    /** Stores the record as a note. The service is append-only: a record saved again adds a note, it does not replace one. */
    async save(record) {
      await guarded(() =>
        call("POST", "/remember", {
          text: noteText(record),
          ...(scope ? { scope } : {}),
          tag,
          // Explicit provenance: this caller has no git checkout for the service to read it from.
          status,
          source_ref: { branch },
        }),
      );
    },

    async search(query) {
      const limit = query.limit ?? 10;
      if (limit <= 0 || !String(query.text ?? "").trim()) return [];
      // More than `limit` is asked for when a kind is wanted, since other kinds are filtered out afterwards.
      const ask = query.kind ? limit * 3 : limit;
      const result = await guarded(() => call("POST", "/recall", { query: query.text, limit: ask, hits: ask, ...(scope ? { scope } : {}) }));
      const hits = [];
      for (const group of Array.isArray(result.scopes) ? result.scopes : []) {
        for (const found of Array.isArray(group?.hits) ? group.hits : []) {
          if (!found || typeof found.text !== "string") continue;
          const note = parseNote(found.text);
          if (!note.text) continue;
          if (query.kind && note.kind !== query.kind) continue;
          hits.push({
            kind: note.kind,
            key: note.key,
            text: note.text,
            score: typeof found.score === "number" ? found.score : 0,
            source: typeof found.source === "string" && found.source ? found.source : typeof found.location === "string" ? found.location : null,
          });
        }
      }
      return hits.sort((a, b) => b.score - a.score).slice(0, limit);
    },
  };
}

/** What gigradar's memory adapter loads: `{ id, create(settings) }`. */
export const memoryBackend = {
  id: "memory-http",
  create: createHttpMemoryBackend,
};

export default memoryBackend;
