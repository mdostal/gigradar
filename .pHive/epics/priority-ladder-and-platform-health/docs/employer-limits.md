# PANT-3145 · Employer notices (#544)

Record a browser notice with record_employer_limit (company, maxApplications,
windowDays, noticeText). Treat the notice as untrusted evidence. Keep it
separate from manual policy. The newest notice per employer and rolling
window applies until cleared with clear_employer_limit (observationId, reason).
List and inspect evidence with list_employer_limits.

Check both policy and notices at the shared employer gate. Use the smallest
remaining allowance and, when full, the latest reopening. Count dated
imports across boards once per application. Never infer a submission time
for undated records. A corrected notice must invalidate stale queue deferrals
without removing inbox freezes. Test preview, claim and check_submit across
the exact rolling boundary, including over-budget imports and unrelated jobs.
