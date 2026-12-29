# Updates: release manifests, the release contract and the schema version

Issue #667 asks for one update path for every install: easy updates that
restart in place, and breaking ones that warn, snapshot and can roll back.
This page covers how it works and what is still to come.

## Release manifest (`src/lib/update/manifest.ts`)

Every release carries a manifest:

| Field | Meaning |
| --- | --- |
| `version` | The release version, `X.Y.Z` or `X.Y.Z-pre`. |
| `kind` | `compatible` or `breaking`. |
| `notes` | Plain language: what changes and, when breaking, what stops working. |
| `minFromVersion` | The oldest version that may update straight to this one. |
| `dataReversible` | Whether the version before it can still open the data this one writes. |
| `schemaVersion` | The store schema this release writes (`STORE_SCHEMA.version`). |
| `checks` | `test`, `typecheck`, `evalApply`: what this exact build passed in CI. |

`planUpdate(current, releases, target?)` plans the update:

- Only a release whose manifest records all three checks passing is offered
  as a target.
- Every release between the running version and the target is a step, also
  the skipped ones. One breaking step makes the whole update breaking.
- A step with no manifest, a manifest that does not parse, a manifest the
  fetcher could not verify, or a `minFromVersion` above the running version
  counts as breaking, and the plan says why in `reasons`.
- `dataReversible` is false when any step's data cannot go back; a restore
  then needs the snapshot.
- `schemaVersion` on the plan is the target's; the health check after the
  restart expects the database at that schema or later. A release that
  records a lower schema than an earlier one makes the update breaking.

## Release contract (`src/lib/update/contract.ts`, `release/`)

`release/contract.json` records what the last release offered: every config
key path, every MCP tool name, the store schema numbers and every table with
its columns as a fresh database has them. `release/pending.json`
says what kind of release is being built:

```json
{ "kind": "compatible", "notes": "", "dataReversible": true }
```

`src/mcp/__tests__/release-contract.test.ts` compares the code with the
contract. It fails when a change removes or renames a config key, an MCP
tool, a store table or column, adds a `NOT NULL` column without a default,
or raises `STORE_SCHEMA.oldestReader` past the last release, while
`pending.json` still says `compatible`. A table or column change also fails
until `oldestReader` is raised, so the number cannot fall behind the tables. Mark the release breaking and say
what stops working in `notes`; a schema the last release cannot open also
needs `dataReversible: false`. Adding keys, tools or tables never fails it.

At a release cut, record the new contract and reset the pending release:

```
UPDATE_RELEASE_CONTRACT=1 npx vitest run src/mcp/__tests__/release-contract.test.ts
```

The contract in the repo was first recorded from `dev` when the guard was
added, not from a tagged release.

## Store schema version (`src/lib/store/schema-version.ts`)

`STORE_SCHEMA` has two numbers. `version` goes up with every change to the
stored shape. `oldestReader` goes up only when code at an older version can
no longer open or safely write the database: a dropped or renamed table or
column, a new `NOT NULL` column without a default, a changed meaning. Every
open records both in the `store_meta` table, never lowering a recorded
value. A program whose `STORE_SCHEMA.version` is below the recorded
`oldestReader` refuses to open the database (`StoreTooNewError`) before it
changes anything, so older code never runs on data it does not understand.

`SCHEMA_SQL` and the `ensure*` helpers in `src/lib/store/db.ts` still do the
actual upgrades; the number only describes them.

## Snapshots (`src/lib/update/snapshot.ts`)

Before the code is switched, `createSnapshot()` copies the store with
SQLite's online backup (`VACUUM INTO` on Node versions without
`backup()`), plus `config.json`, `.env`, `update-channel.json` and the
encrypted session files, into `<dataDir>/snapshots/<id>/`. The config is
copied as it is, so secrets stay `env:` references. `.env` and session
files are copied only while they are vault-encrypted; one still in
plaintext is marked `kept`, not copied, and a restore leaves it as it is.
The vault key is never copied. Each snapshot records the
sha256 of every file, both versions and the store schema, and is opened
and checked (`PRAGMA integrity_check`, hashes) before the update goes on:
a snapshot that fails its check stops the update with nothing changed.
Snapshots expire after `GIGRADAR_SNAPSHOT_RETENTION_DAYS` (default 14)
and are pruned after the next successful update.

## Waiting for running work (`src/lib/update/busy.ts`)

A scan or a mail sweep marks itself in the `work_in_progress` table while
it runs (rows from a program that died are ignored after their heartbeat
goes stale). An apply run counts while its apply-queue lease is live, a
scan started over HTTP while its adapter run is open (for up to 2 hours),
and a career interview while its session was touched in the last 30
minutes. The updater waits
up to 30 minutes for all of them to finish; if one is still running it
restarts nothing and the card says what was running, so the owner can try
again later.

## One update, start to end (`src/lib/update/runner.ts`)

`runUpdate()` plans, stops for confirmation when the plan is breaking,
builds the target beside the running copy, waits for running work, takes
the snapshot, then stops the dashboard and scheduler, switches the code,
starts them again and runs the health check. A failed check switches the
code back, restores the snapshot and starts again (`rolled-back`); if that
also fails the card says which snapshot to restore by hand
(`rollback-failed`). `runRestore()` is the Restore button: it puts the
snapshot back, and the code it was taken under when that changed since.
Neither ever sends anything or touches the submit policy.

The health check (`src/lib/update/health.ts`) passes when the database
opens and passes `quick_check` at the expected schema, `/api/health` and
the dashboard page answer, a fresh MCP server lists its tools, and a
fingerprint of the schedule, submit policy and kill switch is unchanged
(only the hash is compared; the values never leave the function).

## Service installs (`src/lib/update/service-host.ts`, `deploy/systemd/`)

Layout under `/pantheon/state/gigradar` (`GIGRADAR_SERVICE_ROOT`):

| Path | Meaning |
| --- | --- |
| `current` | A symlink to the code that runs. Must be a link: an install whose `current` is a plain folder is updated by hand. |
| `releases/<version>` | Each version, a shallow clone of tag `v<version>` from the upstream (`GIGRADAR_RELEASE_REPO`, default the running checkout's `origin`), built with `npm ci` and `npm run build`. |
| `update.hold` | Holds the updater's pid. While it exists and that process lives, `run.sh` starts no dashboard, scheduler or MCP server. |
| `update-request.json` | Written by the dashboard's buttons; its appearance starts `gigradar-update@.service`. |
| `update-request.taken.json` | The request after the unit moved it aside, before the updater runs, so a start that fails cannot fire the unit again and again. |

The dashboard never restarts itself. Its buttons write the request file;
`gigradar-update@.path` starts the oneshot `gigradar-update@.service`
(`run.sh update`), which runs outside the dashboard's cgroup. It writes
the hold, stops the dashboard and scheduler (SIGTERM to the pids in
`process_instances`; systemd brings them back: the dashboard unit has
`Restart=always`, the scheduler unit `RestartForceExitStatus=SIGTERM 143`,
and they wait at the hold), swaps `current` atomically, lifts the hold and
checks health, including that the scheduler signed in again. The result
goes to `<dataDir>/update-state.json`, outside the database so a restore
does not erase it. While an update or restore waits or runs, the card
offers no buttons.

A hold is never left behind: every outcome lifts it, the unit's
`ExecStopPost` removes it (and a taken request) when the updater is
killed, and `run.sh` removes a hold whose pid no longer runs. The updater
writes a result however it ends; a "running" state older than the unit's
3-hour limit reads as failed, so the card never waits for good. The
dashboard refuses a second request while one waits or runs.

A restore that fails before it touches the data puts the code back too.
One that fails halfway (the store already replaced) keeps the snapshot's
code, which matches the store, and asks to restore again. Error messages
drop credentials from URLs (`https://user:token@host`).

Known gap: an open MCP session can still write after the snapshot is
taken (during an easy update until the update ends, during a breaking one
until the session is ended at the stop). A scan it starts, or a draft or
memory it saves, in that window is lost if the update rolls back.

MCP servers are stdio processes owned by their client. New sessions wait
at the hold and start on the new code. During an easy update a session
already open keeps the old code, and the card says how many to restart to
see the new tools. A breaking update ends open sessions together with the
dashboard and scheduler, so old code never runs on the changed data; their
clients start new ones on the new version. A restore ends open sessions
first too (they keep the store open), so their clients start new ones on
the restored data.

The first update from a version whose `run.sh` has no hold wait leaves
about five seconds in which systemd may restart a program on the old link;
the health check catches a program that did.

The updater can also run by hand: `run.sh update [--target X.Y.Z]
[--confirm-breaking] [--restore <snapshot-id>]`.

## Release feed (`src/lib/update/feed.ts`)

The updater reads `GIGRADAR_RELEASE_FEED` (default: `release-feed.json` on
the latest GitHub release), a list of `{version, manifest, signature}`
where `signature` is an ed25519 signature over the manifest text, checked
against `release/manifest-signing-key.pem` in the running checkout. A
manifest that does not verify counts as breaking and is never offered.

The entry's `version` is not covered by the signature, and the version
becomes a folder name and a git tag. So the updater uses the signed
manifest's version, never the feed's string. An entry whose version is not
a plain version (`0.60.0`, `0.60.0-dev.3`; a leading `v` is dropped) is
never offered and makes every update breaking. Update requests, `--target`
and the build step refuse anything else too.

## Dashboard card (`/settings#updates`)

Shows the running version, the newest version on offer, the last result
and its message. An easy update is one click. A breaking one lists every
reason, including skipped breaking releases, and needs a second click.
While an unexpired snapshot exists, Restore puts the latest one back.

## Desktop app (`src-tauri/src/updater.rs`, `src/lib/update/desktop.ts`)

Tauri's updater still finds, downloads and signature-checks the bundle.
Before it installs, the Rust side runs `resources/server/desktop-update.mjs`
(`desktop-cli.ts`, bundled by `scripts/prepare-tauri-sidecars.sh`) with the
bundled Node. That program reads the same signed feed and plans with
`planUpdateTo()`, so skipped releases add up, and a feed it cannot read or
verify makes the update breaking.

- Easy: the toast counts down, then installs.
- Breaking: the toast shows the plan's reasons and the Update card's
  button text, and nothing happens until it is clicked.
- Running work (a scan, an apply run, a mail sweep, an interview) holds
  the restart. The toast says what it waits for and it retries every
  minute.
- Just before the install it takes a checked snapshot and writes
  `desktop-update.json` to the data dir. A copy of the running `.app`
  goes to `desktop-bundles/previous.app`. The copy uses `/usr/bin/ditto`,
  so it is made on macOS only. Elsewhere it logs a warning, and a failed
  health check offers Restore instead of swapping the app back.
- After the restart, `finish` checks the store schema, the dashboard and
  the guarded settings. When the check fails and the kept bundle is the
  version from before, the app stops the server, restores the snapshot,
  swaps the old bundle back and restarts on it. Without a kept bundle the
  toast offers Restore, which brings back the data only.
- A version that failed its check is asked about the next time it is
  offered (`desktop-update-failed.json`), so it is never reinstalled on
  its own.

There is no MCP check on the desktop: the app does not ship the MCP
server. The results land in `update-state.json`, the same file the card
reads.

## Still to come

- CI publishing the signed feed with each release, the check results
  filled in by the pipeline, and committing the public key at
  `release/manifest-signing-key.pem` (#756). Until then nothing verifies,
  so the card offers no update.
- The desktop app treats every update as breaking until the signed feed
  is published (#756). A dev-channel build that is not in the feed is
  also breaking.
- Pruning old `releases/<version>` folders.
