# Using gigradar as an MCP tool

gigradar ships an MCP server (`src/mcp/server.ts`) that exposes 30 tools
over stdio, so any MCP client (T3 Code, Claude Code, Claude Desktop, or
another agent) can do everything the dashboard does: sweep, list and filter
gigs, explain a rejection, edit the criteria and schedule, stage, edit and
approve drafts, and work through issues.

Run it directly with:

```
npm run mcp
```

(This runs `NODE_OPTIONS=--experimental-sqlite tsx src/mcp/server.ts`; see
the `mcp` script in `package.json`.) You don't normally run this yourself;
your MCP client (below) starts and stops the process for you.

## The tools

Every tool carries MCP `annotations`, and clients use `readOnlyHint` to
decide whether to ask before a call. **read-only** tools change nothing.
**write** tools change local state. **write, idempotent** tools end in the
same state if called twice. **write, open-world** tools also reach job
sites or an LLM over the network. No tool is marked destructive.
`src/mcp/__tests__/annotations.test.ts` pins every tool to its profile.

| Tool | Annotations | What it does |
| --- | --- | --- |
| `list_gigs` | read-only | List gigs. Filters: `tier`, `status`, `search`, `groupId`, `band`, `hideOutOfBand`, `rankBucket`, `seen` (24h/7d/30d), `sourceId`, `profileId`, `limit`. `view: "today"` also returns the top picks, like `/today`. |
| `get_gig` | read-only | One gig by key, with its gate verdict (each rule's outcome and reason) against its primary group. |
| `explain_gate` | read-only | Why a gig passed or was rejected by a group, rule by rule, in the gate's own words. |
| `get_status_summary` | read-only | Sources configured and needing attention, profile completeness, last scan. |
| `get_metrics` | read-only | The `/metrics` rollups: status and outcome counts, the draft funnel, daily discovered and submitted series. |
| `list_drafts`, `get_draft` | read-only | Drafts (optionally by status), each with a gig summary. |
| `get_prep_packet` | read-only | The stored interview prep packet for a gig. |
| `list_issues` | read-only | Open (or all) issues. |
| `list_sources` | read-only | Configured sources: id, label, enabled, kind. Never settings. |
| `get_source_health` | read-only | Per source: login session state and open issues; plus the last scan cycle. |
| `get_config` | read-only | The raw config document. `env:` references come back as literal strings; any other secret-looking value is masked. |
| `list_role_templates`, `list_source_presets`, `list_resumes` | read-only | The setup catalogs, and the stored resumes (id, label, upload time). |
| `update_gig_status`, `bulk_update_gig_status` | write, idempotent | Set one or many gigs' pipeline status. |
| `confirm_rank_bucket` | write, idempotent | Confirm (or clear) a gig's rank bucket in a group. |
| `resolve_issue` | write, idempotent | Mark an issue resolved. |
| `engage_kill_switch` | write, idempotent | Turn auto-fire **off**. Keeps its rules. No tool can turn it back on. |
| `run_scan` | write, open-world | One sweep across every enabled source. Slow; don't loop it. |
| `reconcile_statuses` | write, open-world | Pull real application status back from GoFractional or Wellfound. |
| `retry_source` | write, open-world | Re-fetch one source and resolve its issues if it now works. |
| `test_custom_source` | write, open-world | Try a custom LLM source URL once and show what it would extract. Persists nothing. |
| `generate_draft` | write | Stage a draft (LLM) for a gig, optionally with a `resumeId`. |
| `update_draft_content` | write | Edit a draft's cover text and answers. Only while it is a `draft`. |
| `set_draft_status` | write | Approve or reject a draft. **Approving never submits.** |
| `mark_draft_submitted` | write | Record that **you** submitted it yourself. Sends nothing. |
| `generate_prep_packet` | write | Generate and store an interview prep packet (LLM). |
| `save_config_section` | write | Replace whole sections: `profile`, `groups` (needs, role area, rates, rank buckets), `schedule` (cron), and the auto-draft / notify / auto-prep toggles. Validated before anything is written. |

What no tool can do, by design:

- **Submit an application.** Nothing under `src/mcp/` imports
  `src/lib/submit/` or `src/lib/apply/autofire.ts`
  (`src/mcp/__tests__/no-submit-path.test.ts` checks this, statically and
  behaviourally). Submitting is always your own step on the job site; tell
  the agent afterwards and it calls `mark_draft_submitted`.
- **Arm auto-fire or edit its rules.** `save_config_section` rejects
  `autoFire`. The only auto-fire write is `engage_kill_switch`.
- **Return a resolved secret.** Only the pipeline tools (`run_scan`,
  `reconcile_statuses`, `retry_source`) resolve config; every other tool
  reads the raw document.
- **Edit sources, resumes, the apply profile or the LLM key.** Use
  `/config` for those for now.

## T3 Code

T3 Code runs Claude Code or Codex in its threads, and those agents pick up
MCP servers from the repo's `.mcp.json` (per T3's own docs; see
`docs/t3-integration.md`). This repo ships one at its root:

```json
{
  "mcpServers": {
    "gigradar": {
      "command": "npm",
      "args": ["run", "mcp"]
    }
  }
}
```

1. Set up `config.json` first (see "Config and secrets" below).
2. Open your gigradar checkout as a T3 project and start a thread with
   Claude Code or Codex. The agent starts `npm run mcp` from the repo root;
   approve the `gigradar` server if the agent asks.
3. After pulling a change to the MCP server, run **Restart agent session**
   in T3 so the agent reloads the tool list.
4. Permissions: T3 and the agent decide when to ask before a tool call
   (T3's permission modes, and its consent prompt before an MCP App runs a
   tool that isn't read-only). The annotations in the table above are what
   they go on, so every write tool here, including approving a draft and
   stopping auto-fire, is marked as one.

For side-by-side applications, enable **Agent browser access** in T3,
restart the agent session, and open the **Browser** panel. In a Claude
Code thread, invoke `$gigradar-apply` from this checkout. In a Codex
thread, ask the agent to follow
[the project skill](../.claude/skills/gigradar-apply/SKILL.md).
Ask for inbox or sourcing lanes if you want them alongside the apply
queue. For the final click, take control of the visible browser tab
and confirm the outcome in the thread so GigRadar can record it.

## Scheduled solo sweep

Run `npm run scheduler` with the same GigRadar configuration and store as
the MCP server. Set `schedule` to `0 8 * * *` in `config.json` for a
morning run in `profile.timezone`. Enable `autoDraftOnScan` and configure
the application profile and LLM credentials to stage eligible drafts.
Capture scheduler stdout and stderr in your service logs. The
`gigradar scheduler: sweep summary` line reports the completion timestamp,
scan counts, errored and skipped sources, and draft and auto-fire counts.
A held application counts a draft that the existing auto-fire evaluator
declined. See `list_issues` for actionable failures and `list_drafts`
for draft status.

The scheduler delegates eligible submissions to its existing auto-fire
gate and needs a registered core submit adapter. Live rollout depends
on the browser engine (PANT-1839) and answer memory (PANT-1838). Verify
those integrations in dry run before enabling live submission through
the local policy controls.

Things to ask for: "sweep and show me today's picks", "why was
braintrust:123 rejected?", "raise my minimum rate in group 1 to 150",
"draft an application for the top pick", "I submitted it, mark it".

## Claude Desktop (`claude_desktop_config.json`)

Location: `~/Library/Application Support/Claude/claude_desktop_config.json`
(macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows). Claude
Desktop isn't launched from your repo, so give `npm` an explicit `--prefix`
pointing at your gigradar checkout — replace `/absolute/path/to/gigradar`
with your actual clone path:

```json
{
  "mcpServers": {
    "gigradar": {
      "command": "npm",
      "args": ["--prefix", "/absolute/path/to/gigradar", "run", "mcp"]
    }
  }
}
```

Restart Claude Desktop after saving.

## Claude Code (`.mcp.json`)

Location: `.mcp.json` at the root of your gigradar checkout (project-scoped
— commit it to share with your team, or keep it local). Since Claude Code
runs from the project directory itself, no explicit path is needed:

```json
{
  "mcpServers": {
    "gigradar": {
      "command": "npm",
      "args": ["run", "mcp"]
    }
  }
}
```

Run `claude` inside the repo and approve the server when prompted (`/mcp`
to check status).

## Config and secrets

Neither snippet needs an `env` block: `npm run mcp` reads your gigradar
`config.json`/`.env` from your XDG data directory itself (see
`docs/ARCHITECTURE.md`'s "Config loading" section) — nothing is passed
through the MCP client config. Set up `config.json` first (`npm run dev`
then visit `/config`, or hand-edit per "How to configure gigradar" in
`docs/ARCHITECTURE.md`) before expecting `run_scan` or `get_status_summary`
to return anything meaningful.
