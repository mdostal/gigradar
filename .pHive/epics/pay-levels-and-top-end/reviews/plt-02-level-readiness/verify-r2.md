# Verify evidence, plt-02 round 2

skill_invoked: skills/verify/SKILL.md
Scope: 15e9f85f..fc378028 (three source lines, one doc row, tests). Other claims carry over from verify-r1.md.

- **supported** F1: the ok text and `docs/mcp-setup.md` say an older open MCP client may not be seen.
  Artifact: `src/lib/status/level-readiness.ts:89`, `docs/mcp-setup.md:172`; test "says that an older MCP client may not be seen".
- **supported** F3: with no policy the fix also names `submitPolicy.default`; a policy that exists does not get that text.
  Artifact: `src/lib/status/level-readiness.ts:79-80`; the test builds a config from the named settings and parses it with `ConfigSchema`.
- **supported** F5: no network. Artifact: test "uses no network" (git asked only for the local commit, no fetch, no socket).
- **supported** related tests: 49 of 49 pass on this head (level-readiness, server, annotations).
- **absent** LIVE: needs a deploy.

4 supported, 0 failed, 1 absent. Evidence only, no verdict.
