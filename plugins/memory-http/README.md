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

In `config.json` (your data directory, not this repo):

```json
"memory": {
  "backend": "memory-http",
  "plugin": "/absolute/path/to/gigradar/plugins/memory-http/index.mjs",
  "settings": { "baseUrl": "env:GIGRADAR_MEMORY_URL" }
}
```

Put the URL in the `.env` beside `config.json` (`GIGRADAR_MEMORY_URL=http://127.0.0.1:PORT`),
or write a plain URL in `baseUrl`. There is no default: with no `memory`
section gigradar uses only its own database.

| Setting | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | none, required | The service's base URL, or an `env:` reference to it. |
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
- If the service is down, slow or unhealthy, gigradar raises an issue and
  uses its own database. Nothing is lost.
- The base URL never appears in an error message or an issue.

## Tests

`plugins/memory-http/__tests__/memory-http.test.ts` runs the shared backend
contract against an in-process fake of the service. It never contacts a real
one.
