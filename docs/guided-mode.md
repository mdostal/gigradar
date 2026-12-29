# PANT-3920 · Guided mode (#722)

Guided mode works through the applications waiting on the owner one at a
time, in one visible tab, with a panel on the page and the control for the
current step highlighted. It builds on stuck applications
([park and resume](park-resume.md)): the waiting list is
`listStuckApplications()`, and finishing one goes through the same
`stuck_work` transitions, so the queue, the submit policy and the issues stay
consistent.

## Plan

- `src/lib/apply/guided/extra-steps.ts`: finds the steps a posting asks for
  besides the form ("run this command before applying", "put the word X in
  your cover letter", "send a short email to ..."). The posting is untrusted
  text: a step is shown and must be marked done by a person; nothing in it
  is executed or followed by the agent.
- `src/lib/apply/guided/session.ts`: the pure state machine. One
  application is current; the next opens only when the current one is
  `sent`, `skipped`, `parked` or `blocked`. Steps are numbered and done in
  order. Who may mark a step: `agent` steps by the agent, `owner` steps
  (human checks, owner-only answers, extra steps) by the owner only. The
  submit step cannot be reached while an extra step is open. `sent` needs
  evidence: the site's success page or a confirmation email. A site that
  refuses the owner's completed human check twice on the same form ends the
  application as `blocked` and it is not brought up again.
- `src/lib/apply/guided/recover.ts`: after a failed submit, compares what
  the form should hold (resume file name, phone, answers) with what the page
  shows, lists what was lost, plans the fill actions that put it back and
  says what failed in plain words.
- `src/lib/apply/guided/overlay.ts`: the panel and highlight as one
  self-contained script (shadow DOM, `textContent` only, no page text as
  markup). `guidedPanelScript(view)` returns it; `start_guided_session` and
  `get_guided_session` return it as `panelScript`, and the agent's browser
  runs it again after every page load, which is how the panel comes back
  after a reload. A Playwright page gigradar drives itself gets the same
  from `attachGuidedOverlay(page)`, which re-injects on the page's `load`. `set_guided_highlight` stores the
  CSS selector of the current step's control.
- `src/lib/apply/guided/voice.ts`: the same steps by voice. `speakStep()`
  says the current step; `parseVoiceReply()` turns what the owner says into
  done / back / repeat / skip / park, or a question for the agent. The voice
  program's adapter (Cardea) plugs in through `GuidedVoicePort`; the panel
  stays the base and works without voice. `voice-turn.ts` handles one
  utterance against the stored session (`guided_voice_turn`), and
  `runGuidedVoice()` is the loop over a `GuidedVoicePort`.
- `src/lib/store/guided.ts` + table `guided_sessions`: the session's state
  as JSON (field identifiers and labels only, never answer values) so a
  reload or a restarted agent picks up the same application and step.
- `src/lib/apply/guided/service.ts`: builds the waiting list from stuck
  applications and the gigs table, persists the session, and records
  outcomes: `sent` through `recordApplication()` (channel `guided`), which
  closes the stuck episode; `parked` leaves the episode open and it comes
  back when guided mode is started again; `skipped`/`blocked` abandon the
  episode with a reason.
- MCP tools `start_guided_session`, `get_guided_session`,
  `set_guided_highlight`, `mark_guided_step`, `audit_guided_form` (read-only:
  what a failed submit dropped and how to put it back),
  `report_guided_submit`, `finish_guided_application`, `guided_voice_turn`.

### Limits

- `by: "owner"` is what the caller says. Over MCP the agent reports the
  owner's steps for them, so "the agent never marks an owner step" holds
  for the agent's own marks; the session cannot prove a person pressed the
  button. A human-check refusal counts only when the owner marked the check
  done first.
- The resume link in the panel opens the dashboard settings, not the file.

## Acceptance criteria

1. Three waiting applications are finished in a row without choosing a tab
   or reading a separate list (test: `session.test.ts` and `service.test.ts`
   "three in a row").
2. A posting with an extra step cannot reach the submit step until that
   step is marked done (test: "extra-step gate").
3. Tests cover the order, the reload, a failed submit that drops the resume
   and the extra-step gate.
4. Human checks are never solved by the agent: the agent cannot mark an
   owner step done.
5. "Sent" is recorded only from a success page or a confirmation email.
6. A human check refused twice on one form ends the application as blocked
   and it never comes up again.
7. Submit policy unchanged: guided mode never submits by itself; the agent
   still asks `check_submit` / the engine's `decideSubmit` before the submit
   click.

## Grill

- *Could the posting's extra step be used to make the agent run a command?*
  No: extra steps are always `owner` steps, shown as quoted posting text,
  and nothing executes them.
- *Could an agent fake "sent"?* `sent` needs `success-page` or
  `confirmation-email` evidence; a submit click alone is `failed` or
  `unknown`. The store records it through the same stuck transition every
  other channel uses.
- *Answer values in SQLite?* No: the session stores labels and field
  identifiers. The values for a restore come from the caller at the moment
  of the restore (the agent re-resolves them) and are never persisted.
- *Two agents on one session?* The session row carries a revision; a write
  with a stale revision is refused.
- *Page text in the panel?* Rendered with `textContent` in a closed shadow
  root; the highlight takes a selector only from the driver's own plan.
- *Not verified live:* the panel on real ATS pages and the Cardea adapter;
  everything runs on fixtures with invented data.
