skill_invoked: skills/verify/SKILL.md
# Verify, plt-19, round 1 (PR 712, e1d09db3)
- supported: `ci` starts on Linux, all steps pass (run 52317026396, 7 s to start, 8m35s)
- supported: same counts as the Mac run on 1207f71d: 5220 passed, 3 skipped, 15 e2e
- supported by reading: `.pHive`-only pull requests skip `ci` (`ci.yml` paths-ignore on pull_request only)
- supported by reading: every push to dev runs `ci`, no Mac job (`ci-macos.yml` has no push trigger)
- supported: DO NOT list; no test changed, `tauri-release.yml` untouched, permissions stay read-only
- absent: LIVE (next three runs), Mac workflow not run yet
