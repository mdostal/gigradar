# Portunus source credentials (PANT-4036)

Use the pinned pipx install in Settings → Plugins. Register and enable a
credential in Portunus, then set a top-level source setting such as
`"imapPassword": "portunus:mail-demo"`. No .env entry is required.
If approval is required, a human runs `portunus approve mail-demo`.
Check again in Plugins to see policy health. Only a scan or another
resolved configuration load tests the backend itself.

## Design and acceptance checks

- Keep the raw reference through editing and storage. Only loadConfig
  requests values. Limit substitution to credential fields so a URL,
  prompt or search term cannot become a secret. Other search profiles
  must never select the owner's entries.
- Use the pinned Python package's resolver and its identity, lifecycle,
  approval and audit checks. The CLI's temporary file and exec argument
  modes expose plaintext outside the process boundary. Use an inherited
  pipe, suppress diagnostics and expose fixed failure messages.
- Keep credentials out of enumeration, scan sharing, diagnostics and UI.
  A refused credential must stop its source while unrelated sources work.
  With the switch off there must be no broker subprocess.
- Verify with invented credentials, including a noisy broker, a denied
  request, a profile change, a raw save and a rendered Plugins page.
