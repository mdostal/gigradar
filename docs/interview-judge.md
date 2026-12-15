# PANT-2607 · Interview Judge

PANT-2606 keeps scoring and debriefs in GigRadar. PANT-2608 owns export, redaction and mastery. A status change here sends nothing. No judgment changes the actual outcome, answer memory or career graph.

## Design and acceptance

Link an ingested episode explicitly to a recorded round. Use the configured model to score every owner turn for accuracy, delivery, framing, depth and terminology. Give the model only owner words and relevant current owner-confirmed graph entries. Resolve evidence by index locally. Reject missing or duplicate turns, unsupported references and incomplete corrections before writing anything. Preserve unknown timing as null. Store the mean score, evidence and checklist atomically. Repeated reads and retries must preserve checklist decisions.

Check both the Recordings Inbox and round scorecard, the four MCP operations, schema initialization on an existing database, invalid output rejection, and the top three active fixes for earlier rounds of the same application. Keep private coaching separate from calendar exports.
