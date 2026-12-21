# Scam screening (PANT-3214, M4)

Screen before opening the queue item and again at submit. Park suspicious listings for review. Keep the existing counterparty checks independent. Missing metadata alone must let a legitimate agency through. Only use supplied company and account metadata, never fetch a listing-provided URL.

Classify mail and board excerpts locally. Keep labels and template fingerprints, without copying message bodies to people memory. Recheck people memory on both automatic and approved replies, including drafts prepared before a flag. Only an explicit fact marks a counterparty permanently. Record withdrawal evidence as categories without sensitive values.

Verify with synthetic scam and agency listings, recruiter mail, replayed text, board messages, returning employers, and withdrawal history.

## Operation

- The default scores and case-insensitive expressions are in `src/lib/config/scam-screen.ts`. Override individual keys in config.json, for example `"scamScreen": {"parkAt": 5, "posterDays": 60, "webmail": 3}`. Set a weight to zero to ignore a signal. The default posting hold and likely-scam thresholds are 4, and unverified-agency starts at 2. “Real” means below these thresholds, without independent verification.
- Sources can supply `raw.companyPage`, `raw.companyUrl`, `raw.companyDomain` and numeric `raw.posterAgeDays`. LinkedIn guest cards supply the page when linked. Unknown age adds nothing. Inspect the parked reason and correct the listing or adjust the rules before requeuing.
- Use `list_inbox_mail.recruiterLabels` for recent message IDs and `list_application_due` for inbound board labels. Board screening sees the supplied excerpt only. Repeated templates use a local fingerprint of normalized text, ignoring changed URLs, addresses, numbers and whitespace.
- In `remember_person`, include the company and known handles and add `"facts":[{"text":"scam","source":"owner"}]` only on explicit confirmation. The daily brief's `doNotContact` list omits handles. The mark overrides scoring. A likely-scam mail thread also stops replies.
- In `set_application_stage`, supply `"stage":"withdrawn","scam":{"reason":"Asked for bank details","exposed":["phone"]}`. Use an empty array for no exposure or `["unknown"]` if unsure. Never include contact or account values.
