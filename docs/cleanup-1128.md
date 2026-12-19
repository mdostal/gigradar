# GigRadar cleanup, 2026-11-28 (PANT-1554)

## Summary

- **The counts in the ticket were out of date.** It said 187 remote branches, 31 of them merged into `dev`. When this run started (2026-11-28), `git ls-remote --heads origin` listed **55** branches, and only 4 feature branches were ancestors of `origin/dev`. Not verified: whether an earlier cleanup removed the rest or the 187 came from another clone.
- **Deleted 51 remote branches:** 4 merged into `dev` by ancestry, and 47 unmerged branches whose work landed through a squash-merged PR. For each of the 47, the branch tip is exactly the head commit of a PR that GitHub reports as merged.
- **Kept 6 branches:** `dev`, `main`, `dev-manifest`, `pr-assets/gate-reasons-in-dashboard`, `pant-1554-gigradar-cleanup` (this PR) and `pant-1555-t3-integration-map` (the sibling ticket's live branch).
- **Open PRs:** none before the cleanup.
- **Worktrees:** this run executes in a Pantheon container and can't see the local clones on dragon, so local `git worktree list` / `git worktree prune` there is **not done**. The only worktrees visible here are the Multica-managed ones for PANT-1554 and PANT-1555.

## How each branch was classified

- **Merged:** `git merge-base --is-ancestor origin/<branch> origin/dev`.
- **Landed some other way:** not an ancestor, but `gh pr list --state all` shows a **merged** PR whose `headRefOid` equals the branch tip. Nothing on the branch was left out of that merge. The branch commits that `git cherry` still reports as unapplied are the pre-squash originals, mostly `docs(hive): mark … complete` close-outs and `chore(release)` bumps. All of them went into the squash commit. The early `→ main` PRs (#2–#7) have merge commits that are ancestors of `origin/dev`.
- **Kept:** anything still in use, or whose deletion would break something (listed below).

## Kept

| Branch | Why it stays |
|---|---|
| `dev` | Default branch; PRs target it. |
| `main` | Release branch and the GitHub Pages source (`/docs`). It is 1 commit ahead of `dev`: the merge commit of #212, whose content #213 brought into `dev`. |
| `dev-manifest` | Not dead. `.github/workflows/tauri-release.yml` writes the dev-channel updater `latest.json` to this branch, and the packaged app's dev update channel reads it via raw.githubusercontent.com. Deleting it breaks dev-channel auto-update. (Last written 2026-08-15, for v0.21.1-dev.2. No dev-channel tag has been published since then.) |
| `pr-assets/gate-reasons-in-dashboard` | Holds the screenshots that PR #212's description embeds. Deleting it breaks the images in that PR. It can go once nobody needs those images. |
| `pant-1555-t3-integration-map` | Branch for the active sibling ticket PANT-1555. |
| `pant-1554-gigradar-cleanup` | This PR. |

## Deleted: merged into `dev` (ancestry)

| Branch | Last commit |
|---|---|
| `feat/broader-defaults` | 2026-08-16 `4ecf110` role-templates: add 8 broader, engagement-type-agnostic starter templates |
| `feat/today-page-gig-detail-panel` | 2026-09-07 `380fa6a` docs(hive): record real PR URL in today-page-gig-detail-panel progress_note |
| `fix/sweep-now-registers-sources` | 2026-11-10 `9efc4e5` fix: Sweep now registers source adapters before scanning |
| `fix/website-download-link` | 2026-08-16 `033715c` docs: add a real Download link/CTA to the GitHub Pages site |

## Deleted: unmerged, but the work landed through a merged PR (tip = merged PR head)

"Unapplied" counts the commits that `git cherry origin/dev` lists as not applied patch-for-patch. These are the pre-squash originals, and the PR's squash commit contains all of them.

| Branch | Last commit | Landed via | Unapplied |
|---|---|---|---|
| `docs/embedded-browser-automation-research` | 2026-09-06 `b8aabdc` docs(hive): correct the true-embedded-browser epic's "CDP hard wall" finding, add validat | #154 → dev, merged 2026-09-06 | 0 |
| `docs/gmail-digest-onboarding-ux-plan` | 2026-09-07 `7147cbb` docs(hive): plan gmail-digest-onboarding-ux epic | #171 → dev, merged 2026-09-07 | 0 |
| `docs/match-quality-feedback-loop-plan` | 2026-09-07 `0ca7e0b` docs(hive): plan match-quality-feedback-loop epic | #170 → dev, merged 2026-09-07 | 0 |
| `feat/adapter-batch-public-boards` | 2026-08-12 `8d575f2` chore(release): bump to 0.12.0 for adapter-batch-public-boards | #3 → main, merged 2026-08-12 | 4 |
| `feat/ai-verify-timeout-and-cap` | 2026-09-07 `2e0b716` fix: bound AI-verify with a per-call timeout and per-cycle cap (t-003) | #183 → dev, merged 2026-09-07 | 0 |
| `feat/app-error-boundaries` | 2026-09-05 `7a29661` feat: add root + route-segment error boundaries; close out group-feature-hardening-and-co | #140 → dev, merged 2026-09-05 | 0 |
| `feat/application-format-coverage-per-source` | 2026-09-07 `2991916` Merge remote-tracking branch 'origin/dev' into feat/application-format-coverage-per-sourc | #180 → dev, merged 2026-09-07 | 1 |
| `feat/assisted-apply-drafting` | 2026-08-12 `de4d56e` chore(release): bump to 0.13.0 for assisted-apply-drafting | #5 → main, merged 2026-08-13 | 4 |
| `feat/auto-draft-respects-band` | 2026-09-05 `d1756b2` feat: auto-draft/auto-fire require matchBand === in-band, not just tier === green | #145 → dev, merged 2026-09-05 | 0 |
| `feat/band-filter-everywhere` | 2026-09-05 `cadbd1d` fix: resolveDisplayBand() must fail OPEN for pre-epic gigs, not closed | #144 → dev, merged 2026-09-05 | 2 |
| `feat/builtin-jd-capture` | 2026-08-12 `71a6c1c` chore(release): bump to 0.14.1 for builtin-jd-capture | #7 → main, merged 2026-08-13 | 3 |
| `feat/config-add-group-discoverability-and-spike-cleanup` | 2026-09-07 `683f942` Merge remote-tracking branch 'origin/dev' into feat/config-add-group-discoverability-and- | #178 → dev, merged 2026-09-07 | 1 |
| `feat/config-data-test-coverage` | 2026-09-05 `1da53c6` test: add unit coverage for config-data.ts (loadConfigPageData, blankConfig fallback) | #139 → dev, merged 2026-09-05 | 0 |
| `feat/config-sections-test-coverage` | 2026-09-05 `13d1b99` test: add full unit coverage for config-sections.ts | #138 → dev, merged 2026-09-05 | 0 |
| `feat/drafts-page-open-posting-link-for-all-statuses` | 2026-09-07 `dd463d0` fix: show 'Open the real job listing' link for a draft in any status, not just approved/s | #188 → dev, merged 2026-09-07 | 0 |
| `feat/electron-wrapper` | 2026-08-12 `d0b3525` chore(release): bump to 0.11.0 for electron-wrapper | #2 → main, merged 2026-08-12 | 3 |
| `feat/embedded-automation-bridge` | 2026-09-06 `0512fca` feat: DOM/eval-bridge automation backend for the embedded webview + fix a real, systemic  | #155 → dev, merged 2026-09-06 | 0 |
| `feat/embedded-capture-login-flow` | 2026-09-06 `fb10dcd` feat: Capture Login runs through the embedded webview in the packaged Tauri app | #153 → dev, merged 2026-09-06 | 0 |
| `feat/embedded-manual-mode-profile-assist` | 2026-09-06 `9275dae` feat: manual-mode profile-assist runs in the embedded webview | #156 → dev, merged 2026-09-06 | 0 |
| `feat/external-link-click-silent-failure` | 2026-09-07 `7dbe954` docs(hive): mark external-link-click-silent-failure complete | #187 → dev, merged 2026-09-07 | 2 |
| `feat/fractionus-fractionaljobs-detail-enrichment-and-closed-detection` | 2026-09-07 `d0e94da` fix: enrich fractionus/fractionaljobs gigs with real rate/hours and detect closed listing | #177 → dev, merged 2026-09-07 | 0 |
| `feat/gate-fit-check-too-strict` | 2026-09-07 `50b9a99` docs(hive): plan gate-fit-check-too-strict epic | #169 → dev, merged 2026-09-07 | 0 |
| `feat/gig-detail-embedded-apply-entry-point` | 2026-09-07 `cdfa385` feat: wire profile-assist into gig-detail-panel as a per-gig apply entry point | #174 → dev, merged 2026-09-07 | 0 |
| `feat/match-band-core` | 2026-09-05 `387619a` feat: add computeMatchBand() -- rate-aware in-band/near-band/out-of-band classifier | #141 → dev, merged 2026-09-05 | 0 |
| `feat/match-band-pipeline-and-storage` | 2026-09-05 `2fae692` feat: wire match bands through group-match.ts, apply/runner.ts, and the store | #142 → dev, merged 2026-09-05 | 0 |
| `feat/match-quality-settings-page` | 2026-09-05 `e298c7a` feat: real, tunable Advanced settings for match bands (/config/match-quality) | #143 → dev, merged 2026-09-05 | 0 |
| `feat/match-warning-tooltip-clarity-and-reliability` | 2026-09-07 `47ac545` fix: replace native title= match-warning tooltip with a real popover, split copy by cause | #176 → dev, merged 2026-09-07 | 0 |
| `feat/rank-bucket-ai-overlay` | 2026-09-05 `3751569` feat: opt-in AI-suggested rank-bucket overlay, wired into the runner | #149 → dev, merged 2026-09-05 | 0 |
| `feat/rank-bucket-ai-overlay-timeout-and-cap` | 2026-09-07 `506f9fd` docs(hive): mark rank-bucket-ai-overlay-timeout-and-cap story complete (t-002) | #182 → dev, merged 2026-09-07 | 2 |
| `feat/rank-bucket-core` | 2026-09-05 `2fe7efa` feat: add assignRankBucket() -- deterministic rule-based rank-bucket classifier | #148 → dev, merged 2026-09-05 | 2 |
| `feat/rank-bucket-filter-and-confirm-everywhere` | 2026-09-05 `2cc3f1f` feat: Rank Bucket filter + first real confirm/override control everywhere | #151 → dev, merged 2026-09-05 | 0 |
| `feat/rank-bucket-settings-page` | 2026-09-05 `d714fe4` feat: real settings page for per-group rank buckets (/config/rank-buckets) | #150 → dev, merged 2026-09-05 | 0 |
| `feat/remove-window-title-text` | 2026-09-07 `89aa474` docs(hive): mark remove-window-title-text story complete | #191 → dev, merged 2026-09-08 | 2 |
| `feat/resume-management-discoverable-from-dashboard` | 2026-09-07 `c4b05ad` docs(hive): mark resume-management-discoverable-from-dashboard complete | #186 → dev, merged 2026-09-07 | 2 |
| `feat/resume-store-multi-resume-and-tailoring` | 2026-09-07 `77c2f4c` docs(hive): mark resume-store-multi-resume-and-tailoring complete | #181 → dev, merged 2026-09-07 | 2 |
| `feat/scan-pipeline-per-source-timeout` | 2026-09-07 `996de69` fix: bound each source's fetch() with a 60s timeout so a hung source can't block the whol | #179 → dev, merged 2026-09-07 | 0 |
| `feat/scan-scheduler` | 2026-08-12 `77d8153` chore(release): bump to 0.14.0 for scan-scheduler | #6 → main, merged 2026-08-13 | 4 |
| `feat/security-hardening` | 2026-08-12 `0332345` chore(release): bump to 0.12.1 for security-hardening | #4 → main, merged 2026-08-13 | 5 |
| `feat/settings-gear-icon-in-masthead` | 2026-09-07 `f449bfb` docs(hive): mark settings-gear-icon-in-masthead complete with verification evidence | #190 → dev, merged 2026-09-08 | 2 |
| `feat/sonar-sweep-header-global-masthead` | 2026-09-07 `5941878` feat: move sonar-sweep masthead into layout.tsx above NavHeader on every route | #189 → dev, merged 2026-09-08 | 0 |
| `feat/status-strip-reflects-cycle-completion` | 2026-09-07 `b0d6941` docs(hive): close out status-strip-reflects-cycle-completion (PR #185) | #185 → dev, merged 2026-09-07 | 2 |
| `feat/tauri-shell-open-external-links` | 2026-09-07 `8f68822` fix: restore <a> semantics for external gig links broken by button conversion | #175 → dev, merged 2026-09-07 | 2 |
| `feat/tauri-update-notification` | 2026-08-27 `58f2cfd` chore: mark tauri-update-notification stories complete | #70 → dev, merged 2026-08-28 | 3 |
| `feat/today-picks-analyze-feedback` | 2026-09-07 `4ad35ea` docs(hive): close out today-picks-analyze-feedback with real verification evidence | #184 → dev, merged 2026-09-07 | 2 |
| `fix/portunus-availability-timeout` | 2026-09-05 `18a6af2` fix: isPortunusAvailable() hangs forever (and stays cached hung) if portunus --version do | #147 → dev, merged 2026-09-05 | 0 |
| `fix/rank-buckets-grill-pass` | 2026-09-05 `c2d4ef7` fix: rank-buckets grill-pass findings (data-loss, race, validation, primary-group guessin | #152 → dev, merged 2026-09-06 | 0 |
| `fix/rate-band-grill-pass` | 2026-09-05 `9a36052` fix: grill-pass findings on rate-band-match-quality before release | #146 → dev, merged 2026-09-05 | 0 |

To restore any of these, `git push origin <sha>:refs/heads/<branch>` using the short sha in the table. The commits remain in the PR history on GitHub.

## Open issues triaged

| Issue | Triage |
|---|---|
| [#210](https://github.com/mdostal/gigradar/issues/210): browser-session sources can't authenticate inside Pantheon's container | **Valid, keep open.** It still applies under the T3 Code direction, because the core keeps running headless. Fix: a `sessionBackend: "pantheon"` that resolves storageState through the secrets facade (`POST /api/secrets/inject`, file target), the same path `injectSecret()` already uses. It's also blocked on the Pantheon side: `Dockerfile.gigradar` installs with `--ignore-scripts`, so the image has no Chromium. Recorded as a known gap in `docs/ARCHITECTURE.md` (Pantheon adapter section). Should be its own ticket. |
| [#199](https://github.com/mdostal/gigradar/issues/199): docs + process site | **Defer, keep open.** A GitHub Pages landing page already ships (`main:/docs`, mdostal.github.io/gigradar). With the user-facing back-and-forth moving into T3 Code, a full mkdocs/Starlight site for the dashboard has a low payoff right now. Revisit once the T3 integration settles what the user-facing docs need to cover. |

## Docs brought in line with what ships

- `CHANGELOG.md`: added the missing entries for **0.48.0 through 0.59.0**. All 12 were tagged and released, but none was in the changelog, which stopped at 0.47.0. Under Unreleased, added the "Sweep now" fix (#211) and the Pantheon shortlist fields (#208).
- `README.md`: the Status section said `v0.32.0` and now gives `v0.59.0` plus what's on `dev`: sources incl. Axial Search and the custom-source presets, match bands, rank buckets, gate reasons, keepalive, the Pantheon adapter and the MCP server. "Try it live" became "Project site", because the Pages site is a landing page, not a demo.
- `docs/ARCHITECTURE.md`: a new "Match bands, rank buckets and gate reasons" section; roadmap entries for match bands, rank buckets, gate reasons, Axial Search/BTG, session keepalive and the real-Chrome session fixes; the #210 known gap in the Pantheon section.
