# Project CONTEXT

gigradar: an OSS, generic core for finding and interacting with fractional/contract
engagements — plugin-based sources feed an explainable gate/rank pipeline, with
human-approved assisted apply. Single-user, local install.

## Terminology

- **Source** — a plugin (`{ id, label, auth, fetch(cfg, profile) → Gig[] }`) that
  fetches and normalizes listings from one site/board. Registered via
  `registerSource()`. See `src/lib/sources/source.ts`.
- **Gig** — a normalized listing from any Source. `url` is always the real
  per-listing page, never a search URL (data-integrity rule, non-negotiable).
- **Gate** — the pure, deterministic, explainable GO/NO-GO function
  (`src/lib/matching/gate.ts`). Every gig gets a pass/fail plus one reason per
  rule checked — nothing is silently dropped.
- **Needs** — the user's hard gate constraints: `minRate`/`highRate`,
  `maxHours`/`maxHoursAtHighRate` (a higher rate unlocks more weekly hours),
  `allowContractToHire`, `freshStageOnly`, `remoteOnly`.
- **Profile** — who the user is: `roles` (priority order), `skills`, `timezone`,
  optional `homeBase`. Drives fit-matching.
- **MatchResult** — the gate's verdict: `{ gig, pass, reasons[], score }`.
- **Config** — the user's full runtime config (`profile`, `needs`, `sources`,
  `schedule`). Lives in the user's own storage, never in the OSS repo.
- **FIND / INTERACT** — the two halves of the tool. FIND = Source → Gate → Rank
  → shortlist. INTERACT = drafting an application per gig, then submitting it
  under the owner's submit policy (`Config.submitPolicy`: manual, on-approval,
  graduated or auto). The policy is the owner's setting; "never auto-submit"
  is not a project rule.
- **Level** — the first matching apply priority rule, unless manually set.
  A gig can have no level.
- **Position** — a gig's place in the apply order: its level, "pay not posted",
  or none. Worked out from the config each time, never stored.
- **Pay not posted** — the position of a green gig that no level takes because its
  pay is not posted or cannot be compared. Just before the last level unless
  `apply.payNotPostedBefore` names another. Not a level.
- **Inferred type** — a guess at the engagement type of a gig that states none,
  always with its basis (title word, yearly pay, source default, hourly pay).
  A title or hourly guess only widens: it can add levels a gig fits and
  profiles in the gate, never take one away. It is
  never stored as a stated type, and pay asks do not use it.
- **Queue priority** — the order core uses to claim eligible work. With levels,
  `rankKey` compares verification needs, pay-floor eligibility, position,
  check pay and pacing score. Without levels the existing numeric priority applies.
- **Tier** — green, yellow or red role-area fit from title and keyword rules.
- **Band** — how the rate compares with the applicable profile floor
  (in-band, near-band or out-of-band).
- **Rank bucket** — the first matching owner-defined group for shortlisting.
- **Daily target** — optional owner-local goal shared across lanes. Submitted
  applications and live slots count toward it.
- **Reservation** — a temporary slot for one gig on one platform. A send
  consumes it. Blocking, unanswered questions or expiry free it.
- **Platform limit observation** — a dated notice seen in the visible browser
  stating a cap or a hit. Valid observations can tighten the budget.
- **Stuck work** — an application needing intervention after a blocker,
  missing answer or stalled attempt. The episode tracks one gig until resolved.
- **4-check auto-apply gate (legacy term, not yet ported)** — FIT (tier=green) +
  ECONOMICS (clears rate floor) + LIVE & NEW (not already applied/stale) +
  FILLABLE (a human-reviewed draft exists). All four must pass before a channel
  with working submit automation is allowed to auto-fire.
- **Channel auto-fire capability (legacy term)** — a Source-specific flag,
  separate from the gate: only sources with a working logged-in submit
  automation may ever auto-apply; everything else is draft/surface only.

## Key paths

- `src/lib/types.ts` — source of truth for all domain types; every other module
  imports from here.
- `src/lib/matching/gate.ts` — the gate implementation.
- `src/lib/sources/source.ts` — the Source plugin contract + registry.
- `src/lib/sources/example-source.ts` — reference/demo Source.
- `src/lib/apply/runner.ts` — CLI entry point (`npm run radar`); INTERACT layer
  not yet implemented here.
- `docs/ARCHITECTURE.md` — the design contract; read before touching core.
- `.pHive/project-profile.yaml → legacy_source` — inventory of what to port
  from the private predecessor tool and what to deliberately leave behind.

## Conventions

- Core (`src/lib/*`, future `src/app/*`) must never hard-code any specific
  user's data — adding a source or changing rate rules requires config + a
  plugin only, zero core edits. See `docs/ARCHITECTURE.md`.
- A Source that needs a login throws on auth failure — it must never silently
  return zero results (an expired session must not look like "no matches").
- Secrets are always referenced (env/keychain/session-profile), never stored
  raw in `Config` or committed to the repo.

## Canonical references

- `docs/ARCHITECTURE.md` — full design contract (layers, contracts, auth,
  data-integrity rules, build-out roadmap).
- `README.md` — project pitch and the source-plugin extension example.
- `.pHive/project-profile.yaml` — discovery findings, north_star, and the
  legacy-tool porting inventory.
