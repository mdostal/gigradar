# PANT-3246 · A.Team Applied cards

M4 (#637) covers the Applied snapshot and signed-in browser extractor. Keep
legacy mission links readable. Capture client, title, role, status and reason
within one card, ignoring actions and notifications. Reject incomplete lists
with read and expected counts before writing any stages.

A mission may have multiple applications. Prefer application URLs in stored
evidence, review ambiguous history and key new records by application. Guard
against a second name match during store insertion. Never infer closure from
absence. Replay invented same-title proposed and canceled siblings, a shortlist
and a hold through the browser script and SQLite import. Check stages, history,
counts, partial reads and reversed ordering. No live submissions or backfill.
