# Research brief: people-and-memory-split

Checked 2026-12-26 against `origin/dev` of gigradar (080cb20f), rolodex (bdaa65a), mnemosyne (c0d474e) and cardea. This repo is public: record counts from the owner's install are kept out of it.

## What exists

| Where | What it already does with people or memory |
| --- | --- |
| gigradar `src/lib/store/people.ts` | Its own people book: `people`, `person_handles`, `companies`, `interactions`, `person_applications`, `company_applications`, `person_relationships`. Synchronous SQLite. |
| gigradar foreign keys to `people(id)` | `networking_people`, `warm_leads` (twice), `person_handles`, `person_applications`, `interactions`, `person_relationships`. |
| gigradar callers of the people store | `apply/prep.ts`, `episodes/consolidate.ts`, `inbox/gmail-sweep.ts`, `inbox/networking.ts`, `memory/backfill.ts`, `trackers/threads.ts`, MCP `drafts`, `people`, `warm-leads`. |
| gigradar `src/lib/memory/backend.ts` | A backend registry (`registerMemoryBackend`), config section `memory`, a plugin path, fallback to local, `accepts(kind)`. The pattern to copy. |
| gigradar `plugins/memory-http` | Bulk path: `sync_memory` sends people, content and career. |
| gigradar `plugins/mnemosyne` + `mnemosyne.layers.yaml` (PANT-2984) | Layered path: only owner-confirmed career records and authored notes may leave. People, content and answers stay local. |
| gigradar `src/lib/episodes/` | Reads recordings, stages proposals, owner decides. |
| gigradar `engagements.rolodex_ids`, `plugins/registry.ts` | Placeholders. There is no Rolodex client. |
| rolodex `rolodex serve` (`src/serve/`) | Signed HTTP, `contacts-slot/1.5`, per-caller grants (PR 79). The `gigradar` caller may read, and may write intros only. Any other write is 403. Binds `0.0.0.0`, no option. |
| rolodex review queue (PR 78, `docs/review.md`) | Writes from a non-operator caller are proposals until accepted. `ROLODEX_AUTO_ACCEPT` is per caller and scope. |
| rolodex PR 72 (open, conflicts in `store.ts` and `CHANGELOG.md`) | Trust tiers, overlap flags, warm-intro check, prospect check, referral terms, layer manifest, optional Mnemosyne mirror. Not exposed through `serve`. |
| cardea `contacts_sink.rolodex`, `contacts_sink.gigradar` | Cardea already offers people to Rolodex and only a meeting opportunity to GigRadar: "Keep all person writes in Rolodex." |
| mnemosyne `/spaces/:space/people/:person` (PRs 93-98) | Per-install, levelled, local-only record of what a caller said to Cardea, with a byte-level forget. |
| mnemosyne `/remember`, `/recall` | One note at a time. Vectors go to the Qdrant in the operator's config, which may be a hosted one. Append-only from GigRadar's side. |

## Constraints

- Core must know nothing about a specific user or name a private service (`CLAUDE.md`). Rolodex is a plugin.
- GigRadar must keep working alone, with no Rolodex and no Mnemosyne.
- Contact details never leave GigRadar in mirrored text or a prompt (`src/lib/people/index.ts`).
- `rolodex/src/serve/contract.ts` is a copy of a contract owned by pantheon-v2.
- GitHub CI is not a dependable gate for rolodex; local suites are.

## INCONSISTENCY_RISK_SIGNALS

- Three stores call something "a person": gigradar `people`, rolodex `contacts`, mnemosyne `spaces/people`.
- Trust tier (rolodex), warmth tier (gigradar), verdict (rolodex card) and level (cardea, mnemosyne) are four words for near things.
- `interactions` exists in both gigradar and rolodex with different kinds.
- `plugins/memory-http` README recommends a bulk copy that the owner has ruled out.
- `mnemosyne` recall defaults to one scope and `remember` to another (`personal`), so a note can be saved and then not found.
