# Grill Record — cross-channel-history

round_number: 1
unresolved_count: 0

Independent design review identified four cases for #740.

- A display name can hide a reply. Use the same mailbox parser for validation, identity and search.
- A short answer can contain thanks. Require an immediately preceding owner greeting before suppressing a greeting.
- The optional reader allowed production dispatch to bypass history. Install it for outgoing commands only. Keep credentials out of reviews.
- An empty batch has no action to approve. Show the reasons and return without prompting or sending.

Keep the existing sequence heuristic and owner override pending a separate policy decision about single recruiter nudges.
