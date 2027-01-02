# Design addendum: a scan that lists a known job without its text (t-039)

Scale: small, one story (plt-18), after plt-04 and before plt-06. Research: read in `runner.ts` and `store/gigs.ts` on PR #710.

## Today
A feed card has no description. `runRadar()` judges that card by its title and `upsertOne()` writes the match, tier,
bands and scores over the stored ones. The description itself is kept since PANT-2813, but nobody judges with it.

## Approach
1. When a listing has no description and the store has one for the same key, `runRadar()` fills it in before the pay
   check and the match. Everything after it (gate, AI check, level, draft) sees the text.
2. When there is no text at all and the stored match was made outside a scan (a matched group is stored, no score is), the
   scan uses the plt-04 rule: it may add, it never takes away.
3. When there is no text and the stored match came from a scan (a score is stored), the scan judges again as now.

## Grill, and the answers
- *Would "never take away" stop an owner's stricter criteria from working?* For a match a scan made, yes, if rule 2
  covered it. So rule 2 needs the marker "no score stored", and rule 3 keeps today's behaviour.
- *Is "no score" a safe marker?* Every scan stores a score. plt-04 keeps the score empty when it keeps such a match.
  A test holds that.
- *Can stored text be out of date, for example a key that now names another job?* The next reading with text
  replaces it, as today. A changed title alone is no reason to drop the text.
- *Does the text raise cost?* One read per card without text. The AI check has its own cap, unchanged.
- *A second program scanning at the same time?* The last write wins, as today, and both now judge with the same text.
- *A listing marked closed?* It is not judged; nothing changes.
- *A gig that a person rated by hand?* A manual level and a manual pay flag already win; unchanged.
