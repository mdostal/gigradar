# No-key demo

After installing, run `npm run demo` (or `gigradar demo` when the CLI is installed).
The command opens a filled, read-only sample board in your browser. No build,
config, sign-in, AI key or network access is needed to serve it. If a browser
cannot open, use the printed loopback URL. `--no-open` prints the URL without
launching a browser: `npm run demo -- --no-open`.

All people, companies, pay and listings are invented. The board includes match
reasons, a repost linked to its original and an explicit scam example. Its
scores and checks are illustrative fixtures, not live analysis. Expand any
listing to inspect it, or filter the board by its disposition.

This is an offline preview, not the live dashboard: it cannot scan, draft,
submit, send messages or change settings. The server has no application API,
imports no live storage or integrations, rejects every write request, and serves
only the sample board. There are no employer links or external assets.

Each run copies `listings.json` into a new private `gigradar-demo-*` temporary
folder and prints its location. It ignores real config, database and XDG path
overrides and never reads an existing demo folder. Ctrl-C stops the server and
removes that run's folder. If the process is killed abruptly, the leftover
folder is harmless and can be deleted; the next run uses a fresh one.

Exit the demo and run `npm run dev` when you want to configure your real search.
Demo data is never imported into it. Nothing is published by either command.

The sample company names build on the earlier PANT-1851 demo fixtures. That
recording setup used mutable dry-run settings; this preview has no sender at all.
