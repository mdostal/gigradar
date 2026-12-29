---
round_number: 1
unresolved_count: 0
---
# Keepalive isolation

- Vocabulary matches storedSource and sessionStatePathFor.
- Hidden assumption resolved. Global setup already redirects XDG_DATA_HOME and shadows the CLI. Seed the test environment after setup to exercise isolation independently.
- Tension resolved. Mock only isPortunusAvailable so explicit backend settings and disabled sources still exercise production filtering.
- Conventions checked. Restore environment stubs and remove temporary directories after each case. Existing teardown restores spies.
- Scope checked. Use invented files and no credentials. No runtime changes.
