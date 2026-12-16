# PANT-2755 · outbound encoding (#437)

Normalize the complete reply, including quoted text, and subject before transport.
Wellfound, legacy ATS channels and hosts added in config via
`"outbound": {"asciiOnlyDomains": ["relay.example"]}` use ASCII and 7bit.
Match host boundaries, never display names. Other destinations keep UTF-8.
Reject residual non-ASCII on strict routes, damaged text, hidden characters,
templates and pre-encoded MIME fragments before sending. Never log message text.

Check drafts before grounding and surface fixes for review. Recheck edited
or old content at approval and delivery so exact approvals cannot silently
change. Keep the existing consent, identity, thread and submission policy checks.
Offline tests decode Gmail payloads, check both profiles and prove unsafe
input never reaches send. Run Vitest, typecheck, apply evals and Next build.
