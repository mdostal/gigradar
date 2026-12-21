# Closing asks (PANT-3230, #634)

Generated cover messages, short notes and proposals should finish with one
question naming an action and its purpose. Check the returned text before
outbound and grounding review so citations match what the owner sees.
Leave structured answers, empty form covers and owner edits alone. Each warm
outreach option should ask only for the step appropriate to the relationship.

Set `applyProfile.genericClosers` in config.json to extra literal phrases,
for example `["Drop me a line", "My inbox is open"]`. These supplement
the common defaults. Test model omissions, duplicate asks, customized
closers, fractional proposals and the four outreach options. Score the
closing independently in the offline draft-quality eval.
