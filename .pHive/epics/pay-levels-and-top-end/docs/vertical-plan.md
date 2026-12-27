# Vertical plan: pay levels and the top end

Ten slices, 14 stories. One story is one small pull request to `dev`. The layer names L1 to L11 come from `horizontal-plan.md`.

## 1. Slicing Strategy

The failure we already had was "built, but with no effect". So the cut follows one rule: after each slice the owner can see something different on a live install, and one person can say where a bug came from.

The first slice is a true end-to-end step. A stored gig that is closed stops appearing in the batch an agent reads. It also delivers the tool that says why levels are not working yet. Slice 4 then puts one scheduled slot on core early, before turns and scoring, because a thin real run teaches more than another month of parts.

The order inside the plan follows cause and effect. Data must be honest before more pay is allowed to count. Gigs must have levels before the queue fills by level. The queue must hold work before a run depends on it. The score is freed from its cap only after unknown pay is neutral.

Slices 1, 2, 3 and 8 are split into two pull requests. In each, one half fixes data and the other changes behavior.

**Done means the same for every story:** merged to `dev`, deployed to a live install, all clients restarted, switched on, and checked there. The check is recorded as counts, never as pay figures.

## 2. Vertical Slice Plan

### Step 1: the queue tells the truth

**Stories:** `plt-01-queue-skips-dead-rows`, `plt-02-level-readiness`

- **What works after:** `list_apply_batch` shows only live work and says why each other row was left out. `get_level_readiness` names each setting that stops levels.
- **Layers:** L1, L4, L5, L7, L11.
- **Not yet:** gigs without a type still have no level. Nothing fills the queue.
- **Verified by:** tests for closed, applied and unavailable gigs and for a row that needs a check; the `k` parse; the readiness result for an empty and a full config. Live: the batch holds no closed gig.
- **The commit represents:** a queue that can be believed.
- **Depends on:** nothing.

### Step 2: levels reach every gig

**Stories:** `plt-03-infer-work-type`, `plt-04-check-pay`

- **What works after:** hourly gigs with no stated type land in a level, including gigs already stored. Doubtful pay is marked "check pay", stays near the top and never holds a send.
- **Layers:** L2, L3, L4, L6, L7, L10, L11.
- **Not yet:** the queue still holds only what someone added.
- **Verified by:** the invented gigs from the research brief; a test that no gig goes from pass to reject; before and after counts per level on the live store.
- **The commit represents:** levels that see the whole store.
- **Depends on:** Step 1.

### Step 3: the queue fills itself by level

**Stories:** `plt-05-good-gigs-keep-their-place`, `plt-06-queue-fills-by-level`

- **What works after:** a new well-paid gig is in the queue after the next scan. A good gig with no posted pay has its own visible place. Each fill explains what it left out.
- **Layers:** L3, L4, L5, L6, L7, L11.
- **Not yet:** levels do not take turns. The config accepts `turnGroup` but ignores it.
- **Verified by:** fill, dedupe and revival tests; a live dry run, then one live fill whose counts match the dry run for the same snapshot.
- **The commit represents:** work arriving without a person adding it.
- **Depends on:** Step 2.

### Step 4: the first real run takes work from core

**Story:** `plt-07-first-run-from-core`

- **What works after:** one scheduled slot applies in the order core gives, on a build that core has checked.
- **Layers:** L5, L7, L8, L9, L11.
- **Not yet:** the other slots still use the old prompt.
- **Verified by:** tests for the batch output, dry-run message and version check. Live: the pass conditions in `get_level_readiness` for that slot's day.
- **Hard gate:** the slot passes only with at least 10 live leveled rows at the start and at least 3 applications taken from core that day. Both are arguments with defaults. An empty day fails and is repeated. Slices 6 to 9 may be built meanwhile, but Step 10 may not start until this gate passes.
- **The commit represents:** levels deciding a real application.
- **Depends on:** Step 3.

### Step 5: the application snapshot

**Story:** `plt-08-application-snapshot`

- **What works after:** each new live application keeps resume id and hash, posting, posted range, level and ask. `record_application` names what is missing.
- **Layers:** L4, L7, L11.
- **Not yet:** nothing reads the snapshots.
- **Verified by:** a test that rewrites the gig after applying and proves the snapshot does not move; tests that imports stay unknown. Live: 90% of new rows complete over seven days.
- **The commit represents:** facts that later scans cannot change.
- **Depends on:** nothing. It may start on day one, beside Steps 1 to 4, because its files do not overlap with theirs.

### Step 6: two levels side by side

**Story:** `plt-09-levels-take-turns`

- **What works after:** two levels at one position alternate in the preview, in agent reservations, in the daily drain and in the fill.
- **Layers:** L3, L4, L5, L6, L11.
- **Not yet:** pay inside a level still stops rising at one figure.
- **Verified by:** "preview equals claims" for one snapshot and one platform scope, with an empty level, a ceiling, a held platform and two lanes. Without `turnGroup` the order is unchanged.
- **The commit represents:** full-time and part-time work going out together.
- **Depends on:** Steps 3 and 4.

### Step 7: a pay score that never stops rising

**Story:** `plt-10-pay-score-keeps-rising`

- **What works after:** inside a level, more pay always ranks higher when all else is equal. Unknown pay sits in the middle. A typo no longer flattens the brief or company slots.
- **Layers:** L3, L5, L6, L9, L11.
- **Not yet:** the five-part score (#658).
- **Verified by:** strict-increase tests, a neutral-pay order test, an outlier test, and a snapshot test for installs without levels.
- **The commit represents:** the top end counting.
- **Depends on:** Steps 2 and 6.

### Step 8: high-pay searches

**Stories:** `plt-11-sources-keep-pay`, `plt-12-high-pay-searches-in-runs`

- **What works after:** Himalayas gigs carry their pay, each source shows what it yields, and due high-pay searches appear in the run plan.
- **Layers:** L1, L3, L4, L7, L8, L9, L11.
- **Not yet:** boards whose filter was not seen working get a plain search URL and a note.
- **Verified by:** card fixtures; a test that the normal search still runs; a due and overdue test. Live: one search opened from the plan and its time recorded.
- **The commit represents:** more top-level gigs coming in.
- **Depends on:** Step 3 for `plt-11`; Step 4 as well for `plt-12`.

### Step 9: market check, first version

**Story:** `plt-13-market-check`

- **What works after:** one report compares asks with posted ranges, shows unposted share and open gigs per level and source, and says how many more replies are needed.
- **Layers:** L4, L9, L11.
- **Not yet:** it names no winner until the numbers allow it.
- **Verified by:** fixed samples: no replies, overlapping intervals, a clear difference; a rate that cannot pass 100%.
- **The commit represents:** an honest first answer about pay.
- **Depends on:** Steps 5 and 8 (`plt-11`).

### Step 10: every slot on core

**Story:** `plt-14-all-slots-on-core`

- **What works after:** all scheduled slots take work from core, a standing measure shows it, and the old prompt is archived.
- **Layers:** L4, L7, L8, L9, L11.
- **Not yet:** nothing; the epic closes here.
- **Verified by:** measure and warning tests. Live: one clean day under the same pass conditions as Step 4, for every slot.
- **Hard gate:** the old prompt stays available until the clean day has passed.
- **The commit represents:** one source of order.
- **Depends on:** Steps 4, 6, 7, 8 and 9.

## 3. Overlay Diagram

```mermaid
graph TD
  accTitle: Overlay Diagram
  accDescr: Vertical slices overlaid on horizontal layers, with their order
  S1[Step 1 truth: L1 L4 L5 L7] --> S2[Step 2 levels: L2 L3 L4 L6 L10]
  S2 --> S3[Step 3 fill: L3 L4 L5 L6 L7]
  S3 --> S4[Step 4 first run: L5 L7 L8 L9]
  S5[Step 5 snapshot: L4 L7] --> S9[Step 9 market check: L4 L9]
  S4 --> S6[Step 6 turns: L3 L4 L5 L6]
  S6 --> S7[Step 7 pay score: L3 L5 L6 L9]
  S3 --> S8a[Step 8a sources: L1 L3 L9]
  S8a --> S8b[Step 8b searches: L3 L4 L7 L8]
  S4 --> S8b
  S8a --> S9
  S7 --> S10[Step 10 all slots: L4 L7 L8 L9]
  S8b --> S10
  S9 --> S10
```

## 4. Deferred Items

| Item | Why |
|---|---|
| Five-part score | Owned by #658. It reuses our pay curve |
| Hourly pay turned into yearly pay | The code forbids it as a guess. Level position compares part-time and full-time work |
| Skills-first resume and A/B assignment | Owned by #666 |
| Exact text sent with an application | Owned by #668 |
| Market price ranges | Owned by #680 |
| Filling old applications with today's facts | It would invent history |
| Placing title-only imports in a level | Readiness counts them first |
| More than 10 levels | Pairing covers the known need |

## 5. Risk by Slice

| Step | Risk | Dominant risk |
|---|---|---|
| 1 | Low | A deploy drops patches carried only by a live copy |
| 2 | High | A changed rule moves many gigs at once |
| 3 | Medium | The first fill floods the queue |
| 4 | High | An old client serves the run |
| 5 | Medium | Callers do not send the ask or resume |
| 6 | High | Preview and claim disagree |
| 7 | Medium | Order shifts for installs that did not ask for it |
| 8 | Medium | A board ignores the pay filter |
| 9 | Low | The report is read as proof |
| 10 | Medium | The measure starts too late to prove a clean day |

## 6. Moldability Notes

- Step 5 can run at any time before Step 9. Earlier is better, since lost facts do not come back.
- `plt-11` can move ahead of Steps 6 and 7. It needs only Step 3.
- If Step 6 grows, ship the ceiling fix in the daily drain as its own pull request first.
- Steps 6 and 7 must not swap. The new score changes the order that Step 6 has to prove equal.
- If time runs out after Step 4, levels already decide one real run. That is the smallest useful stop.
