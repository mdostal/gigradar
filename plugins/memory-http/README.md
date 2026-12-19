# memory-http

A gigradar memory backend that talks plain HTTP to a memory service you run
yourself. It is a plugin: nothing under `src/` imports it or knows the
service exists. See "Memory adapter" in
[`docs/ARCHITECTURE.md`](../../docs/ARCHITECTURE.md) for the contract.

## What the service must offer

| Request | Response |
| --- | --- |
| `GET /health` | JSON with `ok: true` |
| `POST /recall` with `{ "query": string, "limit": number, "hits": number, "scope"?: string }` | `{ query, total_hits, scopes: [{ scope, hits: [{ score, text, source, location }] }] }` |
| `POST /remember` with `{ "text": string, "scope"?: string, "tag"?: string, "status"?: string, "source_ref"?: { "branch": string } }` | any JSON object |

`limit` and `hits` carry the same number; a service reads whichever it knows.

## Turn it on

### gigradar's own Mnemosyne instance (recommended)

Personal memory belongs in an instance of its own, never a shared one.
Start one under gigradar's data directory and leave it running:

```sh
npm run memory:start            # mnemosyne --home <data dir>/mnemosyne --port 8488 --collection-prefix gigradar_
GIGRADAR_MEMORY_PORT=0 npm run memory:start   # let the OS pick a port
```

`MNEMOSYNE_BIN` names the binary if it is not on `PATH`. Mnemosyne writes
`<home>/instance.json` (pid, host, port, collection prefix) once its port is
bound and removes it when it stops; the plugin reads that file, so the port
may change between runs. Port 8477 (Mnemosyne's default, a shared instance)
and 3000 are refused.

In `config.json` (your data directory, not this repo):

```json
"memory": {
  "backend": "memory-http",
  "plugin": "/absolute/path/to/gigradar/plugins/memory-http/index.mjs",
  "settings": {
    "collectionPrefix": "gigradar_",
    "token": "env:GIGRADAR_MEMORY_TOKEN",
    "writeToken": "env:GIGRADAR_MEMORY_ADMIN_TOKEN"
  }
}
```

With no `baseUrl` and no `home`, the home is `<data dir>/mnemosyne`. The
tokens are needed only if the instance was started with
`MNEMOSYNE_API_TOKEN` / `MNEMOSYNE_ADMIN_TOKEN`; put their values in the
`.env` beside `config.json`.

Then copy what gigradar already knows into it, once:

```sh
npm run memory:sync -- --status                 # where memory is written and recalled from
npm run memory:sync -- --dry-run                # what would be sent
npm run memory:sync                             # people, content, career
npm run memory:sync -- --source career --force  # resend one source
```

A re-run sends only records that are new or changed since the last one
(table `memory_sync_ledger`). The MCP tools `get_memory_status` and
`sync_memory` do the same; `get_corpus_status` includes the memory status.

### Any other memory service

```json
"settings": { "baseUrl": "env:GIGRADAR_MEMORY_URL" }
```

Put the URL in the `.env` beside `config.json`
(`GIGRADAR_MEMORY_URL=http://127.0.0.1:PORT`), or write a plain URL in
`baseUrl`. With no `memory` section gigradar uses only its own database.

| Setting | Default | Meaning |
| --- | --- | --- |
| `home` | `<data dir>/mnemosyne` | Mnemosyne home whose `instance.json` names the URL. Relative paths are under the data directory. Ignored when `baseUrl` is set. |
| `baseUrl` | none | A fixed base URL, or an `env:` reference to it. |
| `collectionPrefix` | none | Refuse an instance whose `instance.json` names another prefix. |
| `token` | none | Bearer token for every request but `/health`. |
| `writeToken` | `token` | Bearer token for `/remember` (Mnemosyne's admin token). |
| `reservedPorts` | `[3000, 8477]` | Ports never used, as a base URL or a discovered one. |
| `requireVector` | `true` | `false` uses an instance whose vector engine is down (`/health` 503, `/healthz` alive), reported as `degraded`. |
| `scope` | the service's own default | Scope to write to and recall from. |
| `tag` | `gigradar` | Tag on every note written. |
| `status` | `confirmed` | Status sent with each write: `provisional`, `confirmed` or `superseded`. |
| `branch` | `gigradar` | `source_ref.branch` sent with each write. |
| `timeoutMs` | `4000` | Time allowed for one request. |

## How it behaves

- Each record is written as one note whose first line is
  `[gigradar:<kind>:<key>]`, so a recalled note can be traced back to the
  record it came from. Notes with no such line (written by something else)
  come back as free text.
- The service is append-only here: saving a record again adds a note. The
  current value of a record is always the one in gigradar's own database.
- People and company records are sent as names, roles and what was said.
  Contact handles are not sent.
- If the service is down, slow or unhealthy, or the instance is stopped
  (no `instance.json`, or it names a dead process), gigradar raises one
  issue and uses its own database. Nothing is lost. An instance that
  restarted on another port is found again on the next call.
- `status()` reports the endpoint (no credentials), home, collection
  prefix, vector mode (`vector` or `degraded`) and whether auth is required.
- The base URL and the tokens never appear in an error message or an issue.

## Tests

`plugins/memory-http/__tests__/memory-http.test.ts` runs the shared backend
contract against an in-process fake of the service, and
`dedicated-instance.test.ts` covers `instance.json` discovery, reserved
ports, tokens, the fallback when the instance stops and the backfill. They
never contact a real service.
