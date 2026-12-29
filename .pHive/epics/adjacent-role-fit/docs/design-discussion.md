# What work does this adjacent role involve?

M7 · PANT-3139 · [#539](https://github.com/mdostal/gigradar/issues/539) · proposal after PANT-3114 (#514).
This plan introduces no runtime changes.

A product lead might build APIs or manage a budget. The owner wants to see
which duties the description mentions, even when a title rule rejects the gig.
Show that evidence alongside the original decision in gig detail. Only the
owner can broaden the underlying criteria.

## Why a separate assessment?

The early M7 sketch (priority-ladder-and-platform-health design, U5) considered
lifting a title to green on description hits. In `src/lib/matching/tiering.ts`,
core titles win over red words and only then do general keywords apply.
Changing that order could turn a rejection into a pass because
`src/lib/matching/gate.ts:214-227` accepts a green role match as fit evidence.
An AI-only solution would also miss rejected groups because the runner passes
only heuristic matches into verification (`src/lib/apply/runner.ts:379-406`).

Instead, compute a local, read-only fit note per configured group on demand
from the stored gig and current raw group settings. Include unmatched groups
in scope. A gig discarded before storage cannot be recovered here. No extra
fetch, model call, migration or scan is needed. Label the note as current
config so a changed rule cannot be mistaken for a historical scan decision.

## Proposed group configuration

Example fragment for one owner's group, illustrative only.

```json
{
  "adjacentFit": {
    "titles": ["product lead"],
    "includeFunctions": ["build APIs", "design data models"],
    "excludeFunctions": ["manage a budget"]
  }
}
```

Add the optional object to GroupConfig and its schema. Require all three
arrays of trimmed, nonblank literal phrases. Titles and inclusions must be
nonempty. An empty exclusion array deliberately excludes nothing. Reject
unknown keys and invalid shapes on save. Omission disables the feature.
Core supplies no titles, functions, synonyms or fallback lists.

## Decision table

Match case-insensitive whole phrases with normalized whitespace and literal
punctuation. Match titles only against the title. For scoped titles, inspect
only the description for function evidence. First applicable row wins.

| Evidence | Fit note | Example for the configured title |
| --- | --- | --- |
| Disabled or outside title set | No note | A different title with the same duties |
| Missing or blank description | Unknown, explain only | Title-only listing |
| Any exclusion, even alongside an inclusion | Flag for review | “Build APIs and manage a budget” |
| Any inclusion | Explain the match | “Build APIs for internal tools” |
| Neither | Insufficient evidence, explain only | “Coordinate the team” |

Return a reason code and the first matching configured phrase in list order
for each side. Render as text. Never echo listing instructions or interpret
them as commands. Literal matching can catch negated duties or references
to other teams, so describe phrase hits without claiming certainty.

## Safety checks

The only downgrade is a review flag on the fit note. Keep the original
tier visible. Writing a lower tier could select a more permissive per-tier
submit policy. The note has no authority over the gate, matched groups,
score, primary tier, AI flags, priority assignment, overrides or queue.
Never feed it into assignPriorityLevel, evaluateAutoFire or check_submit.

Compare identical fixtures with the feature off and on. A red title with
strong evidence stays red, a failed rate floor stays failed, and an unplaced
gig stays unplaced. A green gig with mixed evidence gets a warning while
retaining its original policy. Two groups may disagree without changing
each other's results. Removing the config removes the note on the next read.
