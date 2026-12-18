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
// Or, for a dedicated Mnemosyne instance, name its home instead of a URL
// ("settings": { "home": "mnemosyne", "token": "env:GIGRADAR_MEMORY_TOKEN" });
// the URL is read from `<home>/instance.json` before each health check, so
// an instance started on `--port 0` is found again after a restart.
//
// Plain ES module with no dependencies, so the app can import it as it is.
// The base URL and the token may carry a credential: neither is ever put in
// an error message.
import fs from "node:fs";
import path from "node:path";

const MARKER = /^\[gigradar:([a-z0-9-]+):([^\]\n]+)\]\s*\n?/i;
const DEFAULT_TIMEOUT_MS = 4000;
const STATUSES = ["provisional", "confirmed", "superseded"];
/** Ports refused unless settings.reservedPorts says otherwise: 3000 (Multica's frontend) and 8477 (Mnemosyne's default, Pantheon's shared instance). */
export const DEFAULT_RESERVED_PORTS = [3000, 8477];
const INSTANCE_FILE = "instance.json";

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

function effectivePort(url) {
  if (url.port) return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

function parseBase(value, what) {
  let base;
  try {
    base = new URL(value);
  } catch {
    throw new Error(`memory-http: ${what} is not a valid URL`);
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") throw new Error(`memory-http: ${what} must be http or https`);
  return base;
}

/** The base URL without credentials, path or query: safe to show in a status. */
function displayEndpoint(base) {
  return base ? `${base.protocol}//${base.host}` : null;
}

/**
 * Reads a Mnemosyne instance's `instance.json` (written once its port is
 * bound, removed when it stops). Errors never quote the file.
 */
export function readInstanceFile(home) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(home, INSTANCE_FILE), "utf8");
  } catch {
    throw new Error("memory-http: the memory instance is not running (no instance.json in its home)");
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("memory-http: the memory instance's instance.json is not valid JSON");
  }
  if (!data || typeof data !== "object") throw new Error("memory-http: the memory instance's instance.json is not an object");
  let url = typeof data.url === "string" && data.url ? data.url : undefined;
  if (!url && Number.isInteger(data.port) && data.port > 0) {
    const host = typeof data.host === "string" && data.host && data.host !== "0.0.0.0" && data.host !== "::" ? data.host : "127.0.0.1";
    url = `http://${host.includes(":") ? `[${host}]` : host}:${data.port}`;
  }
  if (!url) throw new Error("memory-http: the memory instance's instance.json names no url or port");
  return {
    url,
    home: typeof data.home === "string" ? data.home : home,
    collectionPrefix: typeof data.collection_prefix === "string" ? data.collection_prefix : null,
    authRequired: data.auth_required === true,
    pid: Number.isInteger(data.pid) ? data.pid : null,
  };
}

function isAlive(pid) {
  if (!pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to another user.
    return !!(e && e.code === "EPERM");
  }
}

/**
 * `settings` comes from `Config.memory.settings`. `context.dataDir` is
 * gigradar's data directory: a relative `home` is resolved against it, and
 * with neither `baseUrl` nor `home` set the home is `<dataDir>/mnemosyne`.
 */
export function createHttpMemoryBackend(settings = {}, context = {}) {
  const baseUrl = setting(settings, "baseUrl");
  const dataDir = typeof context.dataDir === "string" && context.dataDir ? context.dataDir : undefined;
  const homeSetting = setting(settings, "home");
  if (!baseUrl && !homeSetting && !dataDir) {
    throw new Error('memory-http: settings.baseUrl is required (a URL, or an "env:VAR_NAME" reference), or settings.home for a Mnemosyne instance');
  }
  const reservedPorts = Array.isArray(settings.reservedPorts)
    ? settings.reservedPorts.filter((p) => Number.isInteger(p) && p > 0)
    : DEFAULT_RESERVED_PORTS;
  function assertNotReserved(url) {
    const port = effectivePort(url);
    if (reservedPorts.includes(port)) {
      throw new Error(`memory-http: port ${port} is reserved for a shared service; point gigradar at its own memory instance, or change settings.reservedPorts`);
    }
  }
  // A base URL wins; with none, the instance in `home` is discovered on each health check.
  const fixedBase = baseUrl ? parseBase(baseUrl, "settings.baseUrl") : null;
  if (fixedBase) assertNotReserved(fixedBase);
  const home = fixedBase ? null : path.resolve(dataDir ?? process.cwd(), homeSetting ?? "mnemosyne");
  const expectedPrefix = setting(settings, "collectionPrefix");
  const token = setting(settings, "token");
  const writeToken = setting(settings, "writeToken") ?? token;
  const requireVector = settings.requireVector !== false;

  const scope = setting(settings, "scope");
  const strict = settings.strictScope === true;
  if (strict && !scope) throw new Error("strict memory requires a scope");
  const tag = setting(settings, "tag") ?? "gigradar";
  const status = setting(settings, "status") ?? "confirmed";
  if (!STATUSES.includes(status)) throw new Error(`memory-http: settings.status must be one of ${STATUSES.join(", ")}`);
  const branch = setting(settings, "branch") ?? "gigradar";
  if (/\s/.test(branch)) throw new Error("memory-http: settings.branch must not contain whitespace");
  const timeoutMs = typeof settings.timeoutMs === "number" && settings.timeoutMs > 0 ? settings.timeoutMs : DEFAULT_TIMEOUT_MS;

  let base = fixedBase;
  let instance = null;
  let healthy = false;
  let vectorMode = null;

  /** Reads `home`'s instance.json again: the port may have changed since the last call. */
  function discover() {
    if (!home) return;
    const found = readInstanceFile(home);
    if (!isAlive(found.pid)) throw new Error("memory-http: the memory instance is not running (its instance.json names a stopped process)");
    const next = parseBase(found.url, "the instance's url");
    assertNotReserved(next);
    if (expectedPrefix && found.collectionPrefix !== expectedPrefix) {
      throw new Error("memory-http: the memory instance's collection prefix is not settings.collectionPrefix; refusing to use another instance");
    }
    base = next;
    instance = found;
  }

  /** One request. Errors name the method, path and status; never the base URL or a token. */
  async function call(method, path, body, auth) {
    let response;
    const headers = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (auth) headers.authorization = `Bearer ${auth}`;
    try {
      const root = base.href.endsWith("/") ? base.href : `${base.href}/`;
      response = await fetch(new URL(path.replace(/^\//, ""), root), {
        method,
        ...(strict ? { redirect: "error" } : {}),
        headers,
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
      const detail = !strict && data && typeof data.error === "string" ? `: ${data.error.slice(0, 200)}` : "";
      throw new Error(`memory-http: ${method} ${path} returned ${response.status}${detail}`);
    }
    if (data === undefined || data === null || typeof data !== "object") throw new Error(`memory-http: ${method} ${path} did not return JSON`);
    return data;
  }

  /**
   * Checks the service. With settings.requireVector false, a service whose
   * engine is down (GET /health 503) but whose process answers GET /healthz
   * is used anyway, as "degraded".
   */
  async function checkHealth() {
    discover();
    try {
      const health = await call("GET", "/health");
      if (health.ok !== true) throw new Error("memory-http: GET /health did not report ok: true");
      vectorMode = "vector";
    } catch (e) {
      if (requireVector || !/GET \/health (returned 503|did not report ok)/.test(String(e && e.message))) throw e;
      const alive = await call("GET", "/healthz");
      if (alive.alive !== true) throw e;
      vectorMode = "degraded";
    }
  }

  async function ensureHealthy() {
    if (healthy) return;
    await checkHealth();
    healthy = true;
  }

  async function guarded(work) {
    await ensureHealthy();
    try {
      return await work();
    } catch (e) {
      // Check health again before the next call.
      healthy = false;
      // A discovered instance may have restarted on another port. The request
      // never arrived, so finding it again and retrying once sends nothing twice.
      if (home && /could not reach/.test(String(e && e.message))) {
        const before = base.href;
        try {
          await ensureHealthy();
        } catch {
          throw e;
        }
        if (base.href !== before) {
          try {
            return await work();
          } catch (retryError) {
            healthy = false;
            throw retryError;
          }
        }
      }
      throw e;
    }
  }

  return {
    id: "memory-http",

    /** Stores the record as a note. The service is append-only: a record saved again adds a note, it does not replace one. */
    async save(record) {
      const receipt = await guarded(() =>
        call(
          "POST",
          "/remember",
          {
            text: noteText(record),
            ...(scope ? { scope } : {}),
            tag,
            // Explicit provenance: this caller has no git checkout for the service to read it from.
            status,
            source_ref: { branch },
          },
          writeToken,
        ),
      );
      if (strict && (receipt.scope !== scope || receipt.remembered !== true || receipt.rerouted)) {
        throw new Error("Memory service did not confirm the requested scope");
      }
    },

    async search(query) {
      const limit = query.limit ?? 10;
      if (limit <= 0 || !String(query.text ?? "").trim()) return [];
      // More than `limit` is asked for when a kind is wanted, since other kinds are filtered out afterwards.
      const ask = query.kind ? limit * 3 : limit;
      const result = await guarded(() => call("POST", "/recall", { query: query.text, ...(strict ? { escalate: false } : {}), limit: ask, hits: ask, ...(scope ? { scope } : {}) }, token));
      if (strict && !Array.isArray(result.scopes)) throw new Error("Invalid scoped recall");
      const hits = [];
      for (const group of Array.isArray(result.scopes) ? result.scopes : []) {
        if (strict && group?.scope !== scope) continue;
        for (const found of Array.isArray(group?.hits) ? group.hits : []) {
          if (!found || typeof found.text !== "string") continue;
          if (strict && found.scope != null && found.scope !== scope) continue;
          const note = parseNote(found.text);
          if (!note.text) continue;
          // Externally managed read-only scopes can contain native notes.
          if (strict && !note.kind && settings.nativeKind === query.kind) note.kind = query.kind;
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

    /** Where this backend writes and whether it answers. Never throws; never shows a credential. */
    async status() {
      const out = { reachable: false, endpoint: null, home, vectorMode: null, collectionPrefix: null, authRequired: null, detail: null };
      try {
        await checkHealth();
        healthy = true;
        out.reachable = true;
        out.vectorMode = vectorMode;
      } catch (e) {
        healthy = false;
        out.detail = e instanceof Error ? e.message : String(e);
      }
      out.endpoint = displayEndpoint(base);
      if (home && instance) {
        out.collectionPrefix = instance.collectionPrefix;
        out.authRequired = instance.authRequired;
      }
      return out;
    },
  };
}

/** What gigradar's memory adapter loads: `{ id, create(settings) }`. */
export const memoryBackend = {
  id: "memory-http",
  create: createHttpMemoryBackend,
};

export default memoryBackend;
