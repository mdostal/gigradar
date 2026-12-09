# Pantheon adapter

When gigradar runs as a Pantheon plugin, Pantheon drives it through a small
HTTP API on gigradar's own port, under `/api/pantheon/*`. The adapter can
trigger a radar run, report run status, return the shortlist with the gate's
reasons, and stage a draft. Authenticated callers can explicitly review
or request submission of an existing draft under the saved submit policy.

The code is in `src/lib/pantheon/` (logic) and `src/app/api/pantheon/`
(route handlers). It uses Pantheon's core-api for credentials.

## Auth

Every request must send gigradar's inbound caller token, in the header
core-api sends it in:

```
x-pantheon-operator-token: <token>
```

gigradar resolves the expected token through Pantheon's secrets facade
(below) using the selector `provider=pantheon,kind=caller-token,caller=gigradar-inbound`
(`GIGRADAR_INBOUND_TOKEN_TAGS` overrides it; core-api reads the same variable to
pick the token it sends). It is gigradar's own token, not Pantheon's operator
token: core-api does not hand the operator token to gigradar.
It re-resolves at most once a minute and keeps the last good token if a
refresh fails. A missing or wrong token gets `401`. If the token has never
resolved, every request gets `503`. The adapter fails closed and never
serves an unauthenticated request.

## Endpoints

| Method | Path | What it does |
|---|---|---|
| `POST` | `/api/pantheon/runs` | Starts a run in the background (`runRadar()`, the same pipeline `npm run radar` runs). Returns `202 {run}`. If a run is already going, returns `409 {error, run}` with that run. |
| `GET` | `/api/pantheon/runs` | The latest run: `{run}`. `404` before the first run. |
| `GET` | `/api/pantheon/runs/:id` | One run: `{run}`. |
| `GET` | `/api/pantheon/shortlist[?runId=]` | `{run, passed[], rejected[]}` for the given run, or the latest **succeeded** run. Returns `409` for a run that hasn't succeeded. |
| `POST` | `/api/pantheon/drafts` | Body `{key, runId?, resumeId?}`. Stages a draft for a gig that made that run's shortlist and returns `201 {draft}`. Staging alone leaves it in `draft`. |
| `PATCH` | `/api/pantheon/drafts` | Body `{key, action}`. Accepts `approve`, `reject`, or `submit`. Returns `{draft, submit?}` from the shared review and submission path, including the outcome for an attempted send. |

A `run` is `{id, status, startedAt, finishedAt, sourcesTotal, passedCount,
rejectedCount, newCount, errors[], error}`. `status` is one of `running`,
`succeeded`, `failed` (config or credentials failed to load, or the run
threw; `error` says why), or `interrupted` (the process restarted
mid-run). `errors[]` lists each source that failed (`{sourceId, message}`)
inside a run that otherwise succeeded. A source that errored is reported
there; it never shows up as zero results.

Each shortlist gig has the fields `key`, `sourceId`, `externalId`, `title`,
`company`, `url`, `tier`, `matchBand`, `score`, `pass`, `reasons`, `checks`,
`status`, `unavailableSince`, `rate`, `weeklyHours`, `remote`, `postedAt`,
`stage`, `firstSeen`, `lastSeen`, and `draft`:

- `reasons` is exactly what `runRadar()` returned for that gig, in order.
  It holds every gate rule (`✓ …` / `✗ …`) followed by the tiering note.
- `checks` is the same list with each line tagged `pass` (`✓`), `fail`
  (`✗`), or `info` (anything else). The text is unchanged.
- `status` is the gig's current pipeline status in the store, which may
  have changed since the run.
- `rate`, `weeklyHours`, `remote`, `postedAt` and `stage` are what the
  listing said, as gated in that run. A field the source did not state is
  absent, never zero.
- `firstSeen`/`lastSeen` are when any scan first and last saw the gig.
- `draft` is present only when the gig has an application draft:
  `{status, format?, coverText, answers, generatedAt, approvedAt,
  submittedAt}`. It is read-only; reading the shortlist never changes it,
  and `draft`/`approved` mean it has not been sent.

`Gig.raw` (the source's original payload) is never returned.

The reasons come from the run that produced them, stored per run in
`adapter_runs`/`adapter_run_results`. They are not recomputed on read, so
a config edit made after a run can't change what that run reported.

## Credentials: the secrets facade

Credentials are not read from a committed file or a baked env. Before each
run, gigradar asks core-api for them:

```
POST $PANTHEON_CORE_API_URL/api/secrets/inject
{"tags": "<selector>", "target": "file", "path": "$PANTHEON_SECRETS_SHARED_DIR/gigradar-<uuid>.env",
 "format": "env", "key": "<VAR>"}
```

It then reads `VAR=value` from that file and deletes the file. Values are
never logged, returned, or put in an error message.

| Env var | Default | Meaning |
|---|---|---|
| `PANTHEON_CORE_API_URL` | `http://core-api:3012` | core-api base URL (the compose-network hostname) |
| `PANTHEON_SECRETS_SHARED_DIR` | `/pantheon-secrets` | the shared `pantheon-secrets` volume, which gigradar's container must mount |
| `GIGRADAR_PANTHEON_SECRETS` | unset | `;`-separated `VAR=selector` mappings, e.g. `ANTHROPIC_API_KEY=provider=anthropic,kind=api-key;BRAINTRUST_API_KEY=provider=braintrust`. Each entry splits on its first `=`. |

Each mapped value is resolved fresh for every run, so a rotation takes
effect on the next run. For that run it overrides `.env`:

- It satisfies `config.json`'s `"env:VAR"` references. It is overlaid on
  `process.env` only for the `loadConfig()` call, then restored.
- It also supplies the LLM credential (`resolveLlmCredential()`).

If any mapped secret fails to resolve, the run fails. It never runs with a
partial set of credentials.

## Browser sessions

For a browser-session source, set `sources[].settings.sessionBackend` to
`"pantheon"`. The default is `"local"`, which stores sessions in the
encrypted local vault.

Import the site's Playwright storageState as compact JSON with `cookies`
and `origins` into your vault. Tag it with
`provider=<source-id>,kind=browser-session,project=gigradar`.
Add that exact selector to the GigRadar entry in the facade’s caller
registry (`inject.selectors`). The app reads the latest value on each use and
filters it to the source's allowed origins. Update or rotate the session
in the vault. The Pantheon adapter supports replay only.

The container needs a reachable `PANTHEON_CORE_API_URL`, the same private
`PANTHEON_SECRETS_SHARED_DIR` mounted at the same path as the facade, and
Playwright Chromium with its runtime libraries. To keep session bytes off
persistent storage, use memory-backed mounts for the caller’s secrets
directory and the facade’s staging directory. GigRadar removes the
transient handoff file after reading. The source needs no `sessionStatePath` or host
Portunus executable.

## Why HTTP and not the MCP server

`src/mcp/server.ts` speaks MCP over **stdio**. A client has to spawn it as
a child process, which core-api can't do across containers. Its `run_scan`
also waits for the whole scan and returns only counts, so the gate's
reasons never reach the caller. The adapter is HTTP on the app's own port
for both reasons. The MCP server is unchanged and still serves local agent
clients (Claude Desktop/Code).
