---
round_number: 1
unresolved_count: 0
---
# Mail outcome design review

- Vocabulary matches CONTEXT.md. A gig and an application are distinct records.
- Hidden assumption in story 1. A shared ATS host identifies no employer. Require an employer name or an explicit listing identity.
- Tension in story 1. Replaying an ambiguous outcome after one application closes could change its meaning. Preserve the review keys.
- Convention in story 2. Use the shared mail store for both mailbox types and leave board parsing alone.
- Privacy posture. No extra body storage, network lookups or changes to submission.
