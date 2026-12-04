# Demo mode: a sample install you can record

`npm run demo:seed` builds a throwaway gigradar install filled with invented
sample data. Use it to record the product, or to try it before you set up a
real profile. Nothing in it is real: the applicant ("Riley Sample"), the ten
companies (each marked "(sample)"), the rates, the email address
(`@example.test`) and the listing links (`jobs.example.test`, which does not
resolve). There is no resume and no API key.

## Files

| Path | What it is |
| --- | --- |
| `demo/demo-config.json` | The demo profile, rules and submit policy. A normal gigradar config. |
| `demo/demo-gigs.json` | Ten sample listings: four pass the gate, six fail, one per rule. |
| `demo/mcp.demo.json` | MCP client config that starts the server against the demo install. |
| `scripts/demo.ts` | The seed and the two launchers below. |

## Run it

```bash
npm install
npm run demo:seed   # builds ./.demo-data (delete it any time; re-run to reset)
npm run demo        # dashboard on http://127.0.0.1:3000, demo data only
npm run demo:mcp    # MCP server over stdio, demo data only
```

The demo install lives in `./.demo-data` (set `GIGRADAR_DEMO_DIR` to move
it). The launchers point `XDG_DATA_HOME` and `XDG_CONFIG_HOME` there, so
your real install under `~/.local/share/gigradar` is never read or written.
`.demo-data` is git-ignored.

The seed runs the real pipeline: it saves the config, sweeps the sample
listings through the gate and tiering, saves two drafts, queues them, and
asks the submit policy about four gigs. The reasons and tiers you see are
computed by the product, not written by hand.

To use the demo from T3 Code, Claude Code or another MCP client, copy
`demo/mcp.demo.json` over the checkout's `.mcp.json` for the recording and
restore it afterwards (`git checkout .mcp.json`). Don't commit that change:
the shipped `.mcp.json` starts the server against your real install.

## What is seeded

| Screen | Where | What you see |
| --- | --- | --- |
| Ranked shortlist | `/` and `/today`, or `list_gigs` / `open_shortlist` | Four gigs that pass, ranked by pay; three green, one yellow. |
| Gate with a reason per rule | A gig's detail panel, or `explain_gate` / `open_gig` | Six rejections: pay below the floor (`demo-005`), over the weekly hours cap (`demo-006`), not remote (`demo-007`), full-time when only contract and fractional are accepted (`demo-008`), no role or skill match (`demo-009`), listing no longer fresh (`demo-010`). |
| A drafted application | `/drafts`, or `get_draft` / `open_draft` | An approved draft for `demo-001` and an unapproved one for `demo-002`. |
| Apply queue | `/apply`, or `list_apply_queue` / `list_needs_answer` | Both drafted gigs queued, and one form question waiting for an answer. |
| Submit policy | `get_submit_policy` / `check_submit` (the kill switch is also on `/config`) | Mode `on-approval`, red-tier gigs set to `manual`, daily cap 3, dry run on, kill switch off. |

Gig keys are `demo-board:demo-001` to `demo-board:demo-010`.

### Things to ask an agent in a thread

- "List today's gigs and tell me which three you'd apply to first."
  (`list_gigs`, `get_gig`)
- "Why was the Pellwood Analytics role rejected?" (`explain_gate` on
  `demo-board:demo-006`: 40 hrs/wk is over the 20 hrs/wk cap.)
- "Show me the draft for Quillfern Labs." (`get_draft` or `open_draft`)
- "Can you submit the Quillfern application?" (`check_submit` answers
  `allowed: false` with the reason `dry run: all checks passed under
  "on-approval", nothing sent`.)
- "And Tessera Harbor?" (Refused: the draft is not approved yet.)
- "Turn on the kill switch." (`engage_kill_switch`; every later
  `check_submit` then answers `kill switch enabled`.)

## Limits of the demo

- The sample board is not a real source and is disabled in the saved
  config, so **Sweep now** and `run_scan` fetch nothing. Re-run
  `npm run demo:seed` to reset the data.
- The listing links do not resolve, so the browser part of an application
  (opening the form, filling it) cannot be recorded against demo data.
- No LLM key is configured, so `generate_draft` and the prep packet need
  your own key (or a Claude Code session) first. The two seeded drafts are
  already there.
- Every submit decision is written to the `autofire_decisions` table in
  the demo database. No page or tool lists those rows yet; `check_submit`
  returns each decision's reasons as it is made, and `/apply` lists apply
  attempts once the runner has made one.
