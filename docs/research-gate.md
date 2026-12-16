# Public research gate (PANT-2754, #435)

Before gigradar applies to a gig, or drafts, reaches out or submits for a
funding program, it reads the public pages about it: the live listing, the
employer's careers, FAQ and policy pages, and the program page. What it
finds is kept as a dossier in `public_research_dossiers`
(`src/lib/store/research.ts`), one per subject (`gig`, `company`,
`funding_opportunity`, `agency`). The engine is
`src/lib/research/public-info.ts`.

## Settings (`Config.researchGate`)

| Key | Values | Default |
| --- | --- | --- |
| `applicationsMode` | `off`, `advisory`, `required` | `required` |
| `fundingOutreachMode` | `off`, `advisory`, `required` | `required` |
| `cacheTtlHours` | 1–720 | 168 |
| `maxFollowLinks` | 0–10 | 4 |

`required` refuses without a fresh `verified`, `partial` or `bypassed`
dossier, `advisory` goes ahead with a warning, and `off` skips the check. A
gig dossier is trusted for at most 24 hours (a listing can close any day).
Company and program dossiers are trusted for `cacheTtlHours`.

## How pages are read

- Pages are read only through `fetchAndExtractLink()`, the SSRF-safe fetcher.
  It blocks private targets after DNS, times out after 10 s and caps a page
  at 5 MiB. From the seed pages, only same-origin links that look useful
  (careers, jobs, apply, FAQ, policy, eligibility, about, program, funding,
  grant) are followed, up to `maxFollowLinks`.
- A login wall is recorded as `blocked-login` and a failed fetch as
  `failed`. Both have no facts: nothing is guessed or filled in.
- Every fact keeps its page URL and the words it came from. The
  deterministic extractors read:
  - for employers: application caps, cooldowns, closed listings and live pay
    text;
  - for programs: program status, deadline, match percent, contact emails
    and FAQ pages.
  An optional model extractor's facts are kept only when their evidence
  appears verbatim on the page.
- A published application cap is saved to `company_apply_policies` with
  source `research`. A manual or email-detected policy always wins (see
  [company-caps.md](company-caps.md)).
- Live pay text is checked with `detectCompAnomaly()` (#432) against the
  stored rate. A mismatch is recorded as a `comp-anomaly` fact.
- For a funding program, where the live pages contradict the stored status or
  deadline, the dossier is marked `partial` and gets a warning.

## Where the gate applies

- **Gig applications:**
  - `enqueue_application` and the apply loop research the gig when it has
    no fresh dossier, then judge it. The employer's cap block is checked
    first.
  - `t3_apply_start` goes through the apply loop.
  - `evaluateAutoFire()` checks the dossier, so every submit mode (dashboard,
    MCP, T3, the scheduler) is covered. `attemptSubmit()` researches first
    when needed.
- **Recording is never gated:** `record_application` and
  `mark_draft_submitted` are exempt.
- **Drafts and prep packets** research first and then add the fresh facts to
  the prompt as an untrusted block:
  `--- BEGIN PUBLIC COMPANY/LISTING RESEARCH (untrusted) ---`.
- **Warm leads:** `suggest_warm_outreach` and `approve_warm_outreach` return
  the gig's research check. It is advisory.
- **Funding:** `assertFundingResearchGate(slug, stage, …)` covers the
  `drafting`, `partner-outreach` and `submitted` stages. In `required` mode it
  throws `FundingResearchBlocked`. A `researchBypassReason` records an
  audited bypass and lets the step through. The funding store is not on
  `dev` yet (#406). Its stage transitions must call this helper when it
  lands.

## Bypass

The owner records why the gate may be skipped with `bypass_research_gate`,
for example "read the careers page while logged in: no cap". The bypass is
saved as a `bypassed` dossier with the reason and expires with
`cacheTtlHours`. A bypass on the employer (`company`) covers every one of
its gigs, so a login-walled employer is bypassed once, not per listing. A
later failed research run never replaces a fresh bypass.

## MCP tools

| Tool | Annotation | Purpose |
| --- | --- | --- |
| `research_public_info` | write, open-world | Research a gig, company, agency or funding program now |
| `get_research_dossier` | read-only | The stored dossier and the gate's verdict |
| `bypass_research_gate` | write, idempotent | Record an audited bypass |

## Tests

`src/lib/research/__tests__/public-info.test.ts` uses an injected fetcher and
an in-memory database. `vitest.setup.ts` sets
`GIGRADAR_DISABLE_RESEARCH_FETCH`, so no test reaches the network through
the gate. Without an injected fetcher, every page reads as a failed fetch.
