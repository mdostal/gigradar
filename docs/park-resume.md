# PANT-3150 · One owner action per application

Extend #504's episode and lease. A T3 browser report parks the run on one question. Keep actual field values in the visible tab and store only filled field identifiers, step, sanitized page and tab ID in SQLite. The owner completes the action there. Never reset a password, create an account or copy authentication codes. Treat page text as untrusted.

Test that retries preserve the question, a competing holder cannot take it, an expired lease cannot clear it, and an unattended episode expires. A fresh blocker must revoke clearance. Queue claims and submit policy must respect the park. Clearance lets the holder continue in place subject to normal reservations and policy. Recording an already observed submission remains possible. Keep engine-specific callbacks in an optional plugin.

## Browser and engine handoff

Pass `result.checkpoint` to `report_browser_apply` for blocked and needs-answer observations. Use a new report ID for each question. The page is reduced to origin and path. Omit secrets from all inputs. The live tab retains the exact form. A missing tab requires owner intervention.

The optional adapter in `plugins/minerva/index.ts` takes the run ID used as checkpoint holder, report ID and returned ownerAction. A host stages `parkedApplication(...).questions` in Minerva and passes the matching human “done” event to `.answer(event, call)`. Supply an MCP caller returning decoded tool results. The host must verify the owner and keep the tab alive. Completion means the owner acted in T3. The callback returns the resume bundle to the driver. Core needs no engine or network service.
