# Grill record: local-name

round_number: 1
draft: design-discussion.md

## Vocabulary mismatches
- "Fixed port" meant both a setting and the old default. Resolved: *fixed
  port* is a setting made on purpose; *old port* is 3000 or the systemd port.

## Hidden assumptions
- "Next leaves the server alone." False: its custom server attaches an
  `upgrade` listener on the first request. Resolved in design 3.
- "Binding proves a port is free." False on macOS (see
  `port-free-check-connect-not-bind`). Resolved: connect first, then bind.
- "Every browser resolves *.localhost." Safari asks the system. Resolved: the
  redirect uses the direct address when the name does not resolve and the
  browser is not known to resolve it.
- "The runtime folder is the same for every process." Under systemd without a
  login session it is not. Resolved: the state file records the folder used;
  docs name lingering and `LOCAL_NAMES_DIR`.

## Unresolved tensions
- Holding port 3000 for redirects is what the owner complained about.
  Accepted, because the ticket asks for it: existing installs only, 30 days,
  never when another program has it, `GIGRADAR_OLD_ADDRESS=off` ends it.
- A front door started by a systemd unit stops with that unit. Accepted: the
  next app starts it again, and Vulcan's installer runs it on its own.

## Convention violations
- The data directory rule is written twice (`store/path.ts` and the start).
  Accepted with a test that both agree.

## Posture mismatches
- No findings. No owner data; links to other products stay optional.
