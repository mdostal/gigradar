# Reverse offers after a full-time application

PANT-3138 / #538 plans a follow-on to M7. The owner can offer fractional
help to a smaller employer after applying for a senior role. This plan
changes no runtime behavior and authorizes no contact.

The [M7 discussion](https://github.com/mdostal/gigradar/blob/1b7434d2a6cbae69b34c5a880523c1e0cf944e9d/.pHive/epics/priority-ladder-and-platform-health/docs/design-discussion.md#L64-L72)
and [screen review](https://github.com/mdostal/gigradar/blob/1b7434d2a6cbae69b34c5a880523c1e0cf944e9d/.pHive/epics/priority-ladder-and-platform-health/docs/review-ui-designer.md#L168-L193)
inform the following proposed stories, in delivery order.

## 1. When does a role qualify?

[Rule](../stories/flag.yaml) builds on PANT-3114 / #514. Keep application
order, tier and budgets unchanged. Evaluate recorded submissions only,
including late records. A failed outreach update must never roll back an
application. Reconcile from recorded history on the next run.

Use a pure `flagReverseOffer` with an optional owner rule under
`Config.reverseOffer`. Require all of the following.

- The observed engagement matches the configured types (full-time for
  this use case). A source assumption used by `assignPriorityLevel` in
  `src/lib/matching/priority-level.ts` cannot prove engagement.
- The title contains an owner-selected seniority phrase after case and
  punctuation normalization, on word boundaries. If priority level IDs
  are configured, also require a matching #514 result. Priority alone
  cannot establish seniority.
- A sourced company size band lies wholly inside the configured inclusive
  employee range. Store bounds, source and observation time with the
  company. Disjoint bands fail. Missing, conflicting or overlapping but
  inconclusive evidence goes to **Size needed** only if other checks pass.

## 2. What happens when two roles match?

[List](../stories/candidates.yaml) groups by the company ID in
`src/lib/store/people.ts`. Two postings can justify one conversation.
Hold ambiguous company identities for correction. Use a partial unique
index on open `outreach_candidates` per company and unique application
links, even after closure. Replays attach evidence once. A new application
after closure must clear the owner’s cooldown and company contact cap.
Neither a refresh nor a second role resets a dismissal.

`open_outreach({status?})` shows company counts, source roles, size and
evidence, last activity and next action. Keep Size needed separate from
Flagged. Correcting evidence reruns the rule. The normal path is
Flagged → Drafted → Approved → Sent → Replied → Closed. Allow dismissal
before send and closure without reply. Preserve dated history.

## 3. How can a pitch stay private?

[Pitch](../stories/pitch.yaml) keeps positioning, retainer amount,
currency, cadence and template exclusively in private owner config.
No defaults or example values. Mask fields on config reads, edit diffs
and validation errors. Store only a template reference, role ID and
opaque revision IDs. Render company and role as inert data alongside
the configured positioning and terms in an owner-only local preview.
Keep rendered text out of storage, logs, general MCP output and analytics.

The owner edits reusable wording in private config and previews again.
Bind approval to company, recipient, role and exact input revisions.
Changing any input revokes approval. Reject closes the candidate.
Only the approved message may leave the preview during a deliberate
handoff. Missing terms or positioning blocks drafting while the list
remains usable. Wider automation awaits a separate owner decision.

## 4. What proves contact?

[Tracking](../stories/tracking.yaml) uses an injected `OutreachAdapter`
selected by opaque plugin ID. The existing `src/lib/funnel/adapter.ts`
handles pipeline work. Importing its concrete default registry would
couple outreach to a service. Start with an empty registry. Private
plugins own destinations, credentials, field mapping and URL validation.
Retiring existing integrations is separate work.

Before handoff, `check_reverse_offer` reports eligibility and records
reason codes in `autofire_decisions`. Repeat checks atomically when
claiming the approved revision, including current evidence, kill switch,
dry run, cooldown and company cap. Count pending claims against limits.
Pass only an opaque attempt ID, intended recipient and approved message
to the selected plugin. Its `open` action requests a visible T3 tab.
The owner completes the send there. Opening a tab proves nothing about
delivery. An uncertain result stays pending reconciliation by attempt ID,
with repeat handoffs disabled.

The plugin's `observe` action maps owner-attested sequence evidence or
a reply observed in that tab to an attempt ID, event ID, kind, timestamp
and sanitized sequence URL. Require a matching company and attempt,
validate HTTPS evidence and strip credentials and tracking parameters.
Record Sent only with evidence, even if policy changed after contact.
Show the copyable link and mark evidence as agent- or owner-attested.
Deduplicate events by plugin and event ID. Hold early replies for the
send record and preserve closure on late events. No inbox access,
background sending or reply body retention is required.
