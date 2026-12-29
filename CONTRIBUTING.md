# Contributing to gigradar

Thanks for considering it. The short version: read
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) before touching anything
under `src/lib/` or `src/app/` — it's the design contract for this
codebase, not optional background reading.

## The one rule that matters most

**Core stays generic.** `src/lib/*` and `src/app/*` must never know
anything about any specific user — no personal data, no private adapters,
no hardcoded criteria/credentials. If adding a source, changing a rate
rule, or wiring a scraper requires editing core code, the boundary is
wrong; fix that before adding the feature. See `CLAUDE.md`'s "core/user-layer
boundary" section for the full contract.

## Adding a new source

The most common contribution shape. A `Source` is
`{ id, label, auth, fetch(cfg, profile, apiKey?) → Gig[] }`, registered via
`registerSource()` — see any adapter under `src/lib/sources/` for a real
example, and `src/lib/sources/example-source.ts` for an annotated
template. `fetch()` must return real per-listing URLs, never a search-page
URL. Add tests alongside the adapter (`src/lib/sources/__tests__/`) using
fixture HTML/JSON, never live network calls.

## Before opening a PR

```
npm test
npm run typecheck
```

Both must pass — `npm test` runs the vitest suite (no live network calls),
`npm run typecheck` runs `tsc --noEmit`. For UI changes, run `npm run dev`
and actually exercise the feature in a browser before calling it done.

## Docs

Docs are markdown in `docs/` (plus `README.md` and `CHANGELOG.md`), published
to [mdostal.github.io/gigradar/docs](https://mdostal.github.io/gigradar/docs/)
by the site in `site/`. A new `docs/*.md` is published automatically under
design notes, titled from its `# ` heading. To give it another section or
route, list it in `site/scripts/manifest.mjs` `PAGES`; to keep it off the
public site, add it to `EXCLUDED` with a reason. Preview with
`npm run docs:dev`; see `site/README.md`.

## Secret handling

Never log, return, or serialize a resolved secret value, anywhere.
`config.json` only ever stores `"env:VAR_NAME"` references; only
`loadConfig()` resolves those to real values, and its output must never be
echoed back, written to disk, or included in an error message. See
`CLAUDE.md`'s "Secret handling" section for the full mechanism — if you're
touching anything that reads `Config`, check whether you actually need
`loadConfig()`'s resolving read or the raw, unresolved
`readRawConfig()` (the answer is almost always the latter).

## Questions / discussion

Open an issue, or see the README's "Support this project" section for
other ways to reach the maintainer.

## Contributing a board status tracker

Start with a signed-in board account that has at least one application.
Save the source and use **Capture login** in **Config → Sources**. For a
board without built-in login settings, add `loginUrl` and `allowedOrigins`
(an array of board hostnames) to its settings before capturing. Configure
your LLM API key in gigradar, then run this from a committed gigradar checkout:

```sh
npm run tracker:scaffold -- <source-id> --url <applications-page-url>
```

Use the board's stable HTTPS applications-list URL without query parameters,
account identifiers or tokens. You can also save it as `settings.applicationsUrl`.
The saved session opens that page. The configured LLM receives a tag-only
page outline with fixed markers for recognized status candidates. The
fixture is built locally from invented values. The generated fixture test,
`npm test`, and `npm run typecheck` run in an isolated checkout before the
tracker is installed in the gigradar data directory under `trackers/`.
Restart gigradar processes to load it. Shipped trackers take precedence over
local recipes with the same ID.

To propose the tracker, create a GitHub fork and sign in to the GitHub CLI
as its owner. Add `--pr` (and `--fork <owner/repo>` if the fork was renamed).
The scaffold tests against upstream `dev`, checks the staged fixture and recipe
for configured profile values, pushes a new branch to your fork and opens a
PR to upstream `dev`. The PR records the live capture and automated checks.

Review a generated tracker against the board before merging. Confirm that the
configured page scope is explicit and all relevant tabs and pages are covered,
that a signed-out or challenged session fails clearly, and that a genuine
empty list is recognized. Verify each mapped label with the board's wording.
Leave ambiguous labels unmapped and verify any job or application links
against the board. Include fixture coverage for known labels, unknown labels,
empty and signed-out states, and pagination when the board requires it. Every
fixture value must be invented and every fixture link must use an example
domain. Document the live scenarios exercised in the tracker PR template.
