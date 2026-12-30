# PANT-2608 · Interview learning handoff

GigRadar owns the recording and checklist. Suada owns practice, approval and mastery.
Only explicit offloads of current learning items enter the pull feed. Delivery and
framing remain local per PANT-2607. Preview the same projection used for export.
Use a fixed technical vocabulary and short owner excerpts since removing known
names cannot catch unknown NDA terms. Never pass through judge prose.

Test late offloads, repeated topics across distinct recordings, stale transcripts,
replays, manual closure and rejected approvals. A verified badge must require a
matching queued gap and positive Suada evidence. External rubric results alone
never close a gap. Check against Suada core's adapter validator and exercise
the SQLite → MCP → prep and cheatsheet path with synthetic recordings.

## Adapter integration

On the scorecard, expand the stripped preview and choose Offload to Suada
for one gap or the batch. This queues a snapshot locally. The client can
also queue a specific approved item through update_interview_improvement.
Dismissal or reopening withdraws a queue entry from future reads. This
cannot revoke copies already pulled. Older local status flags without a
queue entry require reopening and explicit offload.

Call `list_learning_signals` with an optional `cursor` and `limit` (1–100).
Upsert `items` by sourceRef and checkpoint `next` after processing each page.
Continue until empty. Keep the last cursor for incremental pulls. The feed
uses the evaluation time for observedAt and emits an external score on a
0–10 scale. Recurrence counts distinct current recordings of the same topic
at queue time. An unrecognized topic falls back to a broad skill, with no
demand signal. Evidence omits passage when no safe fragment matches.

A `gap` item's `detail` carries `severity` and `category`, plus three
optional fields (PANT-4335) that readers may ignore:

- `roundType`: the round the recording was scored against, from the fixed
  round vocabulary (`recruiter`, `hiring-manager`, `technical`, `panel`,
  `ai-recorded`, `assessment`, `offer`, `other`). An unknown value reads
  as `other`.
- `interviewedAt`: the UTC calendar day of the recording (`YYYY-MM-DD`).
  Left out when the recording has no valid date.
- `queuedAt`: the UTC time the owner offloaded the gap. Reopening and
  offloading again gives a new `queuedAt` and a new cursor position, so a
  repeat handover can be told apart from the first.

These carry no company, role, person, link, note or pay figure. The preview
shows `roundType` and `interviewedAt` as sent and marks `queuedAt` as set
when you offload.

The local stdio MCP caller is trusted to obtain learner approval and attest
to the attempt record. The two Suada LearningEvent variants do not carry
approval or sourceRef. Wrap the original event in `accept_learning_event`
with the exact gap reference, subject and actual UTC attempt time, e.g.

```json
{
  "sourceRef": "interview-gap-42",
  "approved": true,
  "event": { "type": "learning.marked", "concept": "Caching", "attempts": 3, "at": "2026-12-15T05:00:00Z" }
}
```

For `learning.mastery.changed` include a positive `verifiedAttempts` alongside
`event`. Use probability for from and to. Require a gain to at least 0.7
(Suada's default pass probability). Events must be dated between queueing
and receipt. Repeated deliveries return the same closed status.

Suada dev a374b44 only forwards approved learning.writeback career statements.
Its adapter still needs to opt in to these pulls and separately approved
event deliveries. Never forward private mastery changes automatically.
