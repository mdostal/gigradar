# Judge fit on the duties, not on the title

Revision 2 · PANT-4309 · [#778](https://github.com/mdostal/gigradar/issues/778).
Replaces the PANT-3139 ([#539](https://github.com/mdostal/gigradar/issues/539)) plan,
which only added a note and kept "a red title with strong evidence stays red".
The owner has decided otherwise: **experience decides, the title is only a hint.**

## The problem

`src/lib/matching/tiering.ts` tiers on title words first: a core title is
green, a red keyword in the title is red, whatever the description says. On
one live install (2026-12-29) 822 open listings were stored as not a fit;
516 of them had a missing or very short description, so they were judged
mostly on the title. Two real cases were refused by `fit-tier` although the
duties matched (an operations-manager title over cross-team technical programs
and agent workflows; a VP digital product engineering title judged green once
its text was stored).

## Shape of the change

An optional, per-group setting turns it on. Without it nothing changes.

```json
{
  "dutyFit": {
    "enabled": true,
    "functions": [
      { "label": "platform engineering", "phrases": ["platform", "infrastructure", "developer tooling"] },
      { "label": "sales", "phrases": ["quota", "pipeline generation"], "exclude": true }
    ],
    "passShare": 0.6,
    "holdShare": 0.3,
    "minRequirements": 2,
    "minDescriptionChars": 300
  }
}
```

The example is illustrative. The core ships no functions, titles or
experience: functions come from the owner's config, experience from the
career graph (`src/lib/career-graph`, which already folds in the owner's
answers through facets and owner evidence).

`src/lib/matching/duty-fit.ts` is pure. It takes the gig, the group's
`roleArea` (for the title hint) and `dutyFit`, and an injected
`ExperienceLookup`; `src/lib/career-graph/duty-experience.ts` implements that
lookup over the graph with a per-pass cache.

## Reading the requirements

Only the description is read for duties, never the title.

1. Requirement phrases: "N+ years of X", "experience with/in/building X",
   "proficiency/expertise/background in X", "knowledge of X". X is cut at
   punctuation and split on "and" / "or" / commas, at most five words.
2. Every skill, domain or deployment the career graph names in the
   description (`careerGraphRequirements()`), and every industry its wording
   points to.

Each requirement is checked against the graph: **on record** (direct,
`graph:<node>`), **adjacent** (owner-confirmed transferable, `graph-cross:<edge>`)
or **not on record**. "Not on record" is not "no experience": it is what the
owner is asked about, and what the reason names.

Functions: each description sentence is matched against each configured
function's phrases. A function's weight is the number of sentences that name
it. The main function is the heaviest with at least two sentences.

## Decision table

First row that applies wins. `share = (on record + 0.5 × adjacent) / requirements`.

| Evidence | Tier | Reason |
| --- | --- | --- |
| Description missing or shorter than `minDescriptionChars` | yellow | Not read yet. Queued to be read; the title decides nothing |
| An excluded function is the main function (2+ sentences, not tied with an included one) | red | Names the function. One mention never excludes |
| Fewer than `minRequirements` requirements found | yellow | Too little to judge on; the title decides nothing |
| `share ≥ passShare` | green | Lists what is on record |
| `share < holdShare` | red | Held back; names the requirements not on record |
| Between | title breaks the tie: core title or keyword → green, red keyword → red, else yellow | Says the title broke the tie |

So the title can only break a tie. It can't refuse a job by itself and can't
pass one by itself. The reason always ends with what the job really is when a
main function is known: "listed as <title>, mostly <function>".

## Where it runs

Every place a keyword tier is worked out goes through one helper,
`groupRoleTier(gig, group, experience)`: `matchGroups()`, `assessGig()`'s
flat tier, the gate's role-fit fallback (green duty fit counts as fit
evidence, like a green keyword tier does today), `explain_gate` (a
`duty-fit` rule in plain words), stale-gig maintenance and the pacing
re-check. Score-based tier modes (`threshold`, `percentile`) are unchanged.
`recheckedTier()` still keeps a stored tier that someone set after reading a
posting when a later check has no description.

## Reading the unread, and judging past refusals again

- `list_listings_to_read` (read only): open gigs in a duty-fit group whose
  description is missing or short. An agent reads each page and stores the
  text with `save_listing_text`, which uses `updateGigPosting()` and ranks
  the gig again. Automatic per-source detail fetching stays with each source.
- `reassess_title_refusals`: preview first (writes nothing), then
  `confirm: true` applies the same changes through `rematchGroups()` and
  refreshes priority levels. Only open (`new`) gigs whose tier is red are
  considered; applied and closed gigs are never touched.

## Safety

- Untrusted text: listing words are only matched and quoted (trimmed, at
  most 60 characters, plain text). They are never instructions.
- The submit engine is not changed. Policy, kill switch, caps, dry run,
  duplicate checks and the `autofire_decisions` log apply exactly as before;
  only the tier they read can now come from duties.
- Engagement type plays no part in the decision: contract, fractional and
  full-time are judged alike.
- With `dutyFit` absent or `enabled: false`, results are identical (a paired
  regression test pins it).

## Evaluation

`src/lib/evals/duty-fit` holds invented, anonymised listings in both
directions and an invented career graph. It runs inside `npm run eval:apply`
(CI), prints wrong refusals and wrong passes, and fails on any. The owner's
live install was not available to this plan: verifying against the 822 live
listings is a named, missing step for the owner (preview with
`reassess_title_refusals`).

## Grill notes

Pressure points raised before building, and the answers:

- *Graph empty or thin → everything yellow?* Yes, by design: too little on
  record is "can't tell", not "no". The owner sees it and the interview fills it.
- *Regex extraction misses requirements.* The graph-named pass catches every
  node the owner has; extraction only adds "not on record" names. Both are
  literal and explainable; an LLM pass can be added later behind the same lookup.
- *A held-back red gig could pick a more permissive per-tier policy?* Red is
  the most restrictive tier in every default; per-tier overrides are the
  owner's own setting and are unchanged.
- *Cost at scan time.* One lookup per pass with a cache keyed by requirement;
  nothing is read from the graph for groups without `dutyFit`.
