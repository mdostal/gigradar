# Updates: release manifests, the release contract and the schema version

Issue #667 asks for one update path for every install: easy updates that
restart in place, and breaking ones that warn, snapshot and can roll back.
This page covers the parts that exist so far and what is still to come.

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

## Still to come

- Publishing the manifest with each release from CI, signed, with the check
  results filled in by the pipeline rather than by hand.
- Verified snapshots (SQLite backup of the database plus the config, with
  secrets kept as references), opened and checked before the update, with a
  configurable expiry.
- The service-install updater: build beside the running copy, wait for
  scans, apply runs, mail sweeps and recorded interviews to finish, move the
  dashboard, scheduler and MCP server together, run the health check and
  restore on failure.
- The dashboard card with running version, newest version, last result and
  a Restore button while a snapshot exists.
- The desktop updater (`src-tauri/src/updater.rs`) reading the same manifest
  and snapshot.
