# PANT-2607 · Interview Judge

PANT-2606 keeps scoring and debriefs in GigRadar. PANT-2608 owns export, redaction and mastery. A status change here sends nothing. No judgment changes the actual outcome, answer memory or career graph.

## Design and acceptance

Link an ingested episode explicitly to a recorded round. Use the configured model to score every owner turn for accuracy, delivery, framing, depth and terminology. Give the model only owner words and relevant current owner-confirmed graph entries. Resolve evidence by index locally. Reject missing or duplicate turns, unsupported references and incomplete corrections before writing anything. Preserve unknown timing as null. Store the mean score, evidence and checklist atomically. Repeated reads and retries must preserve checklist decisions.

Check both the Recordings Inbox and round scorecard, the four MCP operations, schema initialization on an existing database, invalid output rejection, and the top three active fixes for earlier rounds of the same application. Keep private coaching separate from calendar exports.

## Using a recording

Ingest a Circleback recording through episode sync. For a Fathom or Loom export or manual transcript, call `ingest_episode` with the recording source and a structured transcript alongside the usual episode fields. For example, a single line can be `{"speaker":"Ada","text":"I would compare eviction policies.","startSec":12,"endSec":16}`. Supply the name used in the profile or configured owner aliases, or mark the matching participant as owner. Use `ownerAuthored` only for a manual body consisting entirely of your own words. Lines without speaker attribution are skipped. Duplicate participant names are ambiguous.

Choose a round in the Recordings Inbox at `/profile`, then select **Judge interview**. The MCP equivalent is `judge_interview` with the episode and round IDs. Scoring uses the configured LLM. It sees the owner's answers and relevant confirmed graph references. Review model critiques and technical corrections against the source before acting on them. Scores are equally weighted, rounded to one decimal. Missing timestamps remain unknown, including for older Circleback imports that did not retain timing. A full sync can refresh those recordings.

Read the result with `get_interview_evaluation` by episode ID. Use `list_interview_improvements` and `update_interview_improvement` to manage individual decisions. Newly generated round prep includes a snapshot of the three highest-priority open fixes. The call cheatsheet recalculates them on each read. Closed and dismissed items are excluded.
