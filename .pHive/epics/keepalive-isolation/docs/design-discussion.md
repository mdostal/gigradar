# Scheduler keepalive isolation (#673)

Each keepalive test should start with empty session storage and skip Portunus discovery. Keep the real scheduler and storedSource filtering. Check the suite with a synthetic saved session and a Portunus command that records invocation. Leave runtime code and submit policy unchanged.
