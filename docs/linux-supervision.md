# Running GigRadar under systemd on Linux

The unit templates run as an existing, unprivileged account specified by the
instance name. The dashboard binds to loopback. The scheduler reads the existing
GigRadar cron and timezone configuration. T3 launches MCP over stdio and owns
its process lifecycle.

## Install on Dragon

1. Identify the current dashboard's owner, Node 22 executable, config/data and
   vault-key locations before moving the checkout. Point
   `/pantheon/state/gigradar/current` at the deployed checkout. Create
   `/pantheon/state/gigradar/service.env` as a private shell file owned by the
   service account. Export the same storage paths to all four processes. For
   example, use the following shape with the actual paths from the old launch
   command. Preserve the existing database, config and vault key together.

   ```sh
   XDG_DATA_HOME=/pantheon/state/xdg-data
   XDG_CONFIG_HOME=/pantheon/state/xdg-config
   GIGRADAR_DB_PATH=/pantheon/state/xdg-data/gigradar/gigs.db
   GIGRADAR_EXPECT_T3_SWEEP=1
   PLAYWRIGHT_BROWSERS_PATH=/pantheon/state/gigradar/browsers
   PATH=/path/to/node22/bin:/usr/local/bin:/usr/bin:/bin
   ```

   Install any required Playwright browsers as the service account using the
   same browser path. Keep project files, caches and runtime state under
   `/pantheon`. Set `npm_config_cache` in the same environment file to a writable
   cache under `/pantheon`.

2. Run `bash deploy/systemd/run.sh build` as the service account. Have the host
   administrator install the unit templates into a root-owned directory under
   `/pantheon`, accessible at boot, and link the templates into the system unit
   search path with `systemctl link`. The admin should manage the unit copies
   independently of the service account's writable checkout.
3. Stop the old transient dashboard and any duplicate scheduler using their
   owning service managers. With `account` set to the service username, run
   the following on the host.

   ```sh
   sudo systemctl daemon-reload
   sudo systemctl enable --now "gigradar-dashboard@${account}.service" \
     "gigradar-scheduler@${account}.service" "gigradar-watchdog@${account}.timer"
   ```

   Then, as the service account:

   ```sh
   run=/pantheon/state/gigradar/current/deploy/systemd/run.sh
   curl -fsS "$(bash "$run" address direct)/api/health"
   bash "$run" address
   ```

   The last line prints the address to open. See "The dashboard's address".

4. In T3's MCP client configuration, use command `/bin/bash` with arguments
   `/pantheon/state/gigradar/current/deploy/systemd/run.sh` and `mcp`. Launch it
   under the same account. Reconnect the MCP client and call
   `get_status_summary`. The `operations` block reports dashboard readiness,
   sweep completion time and source IDs that failed or were skipped. It also
   reports the last sweep marked as a scheduled T3 run.

## The dashboard's address

The system picks the port, and the dashboard opens at
`http://gigradar.localhost:47080`, or `http://gigradar.localhost` once port 80
is allowed (see "The local address" in `ARCHITECTURE.md`).

- **An install that used port 3917** moves at its first start. That port, or
  `GIGRADAR_DASHBOARD_PORT` if `service.env` sets it, redirects to the new
  address for 30 days.
- **To keep a fixed port,** set `GIGRADAR_PORT` in `service.env`. The name
  works as well.
- **Open it as the service account's own user.** The front door serves one
  user, so another account on the host gets no answer through the name.
- **Sharing the name list with your desktop apps.** Units and desktop apps of
  one user share `/run/user/<uid>/local-names`. That folder exists only while
  the user is signed in, unless `loginctl enable-linger <user>` is on. Turn it
  on, or set the same `LOCAL_NAMES_DIR` for both. A dashboard that is running
  when the folder goes away keeps its direct address and gets its name back at
  the next start.
- **A front door started by the dashboard's unit stops with the unit.** The
  next app that starts brings one up again; the direct address works meanwhile.

## Import the LinkedIn queue and applications log

Install `gigradar-import@.service` and `gigradar-import@.timer` using the
same admin-managed unit directory as the dashboard. In the shared
`service.env`, set these variables to absolute paths to the existing import
executables (or to executable wrappers that invoke the existing scripts):

```sh
GIGRADAR_LINKEDIN_IMPORT=/absolute/path/to/import-linkedin-queue
GIGRADAR_APPLICATIONS_IMPORT=/absolute/path/to/import-applications-log
# Optional. The parent directory must exist and be writable by the service account.
GIGRADAR_IMPORT_STAMP=/pantheon/state/gigradar/last-import
```

Each executable runs without arguments or a login shell, from the deployed
checkout, with the application's existing config and database environment.
Pass any input paths, interpreter options or working directory in the wrapper.
Both imports must be safe to rerun and return nonzero on failure. Run them under
the same service account used by the dashboard so it can read the timestamp.

```sh
sudo systemctl daemon-reload
sudo systemctl start "gigradar-import@${account}.service"
sudo systemctl enable --now "gigradar-import@${account}.timer"
systemctl list-timers "gigradar-import@${account}.timer"
journalctl -u "gigradar-import@${account}.service" -n 30
# As the service account:
curl -fsS "$(bash /pantheon/state/gigradar/current/deploy/systemd/run.sh address direct)/api/import-status"
```

The timer runs two minutes after boot and at minute 00 and 30. The service
updates the shared timestamp once both imports exit successfully. The date on
every dashboard page stays at the last successful pair if a later run fails.
Check the service journal for the failed run. This timer imports the two local
feeds. The scheduler's board reconciliation uses its own signed-in sessions
and tracks its own freshness.

After a normal reboot, verify the dashboard and timer are enabled and active,
then check that the current boot's import service ran and that
`/api/import-status` reports a successful run from this boot. Compare at least
one LinkedIn queue entry and one logged submission with the source records.

## Manual source imports

`npm run sources:import` reads `XDG_DATA_HOME`, `XDG_CONFIG_HOME` and
`GIGRADAR_DB_PATH` from `/pantheon/state/gigradar/service.env`, so a run
from the deployed checkout under the service account imports into the
dashboard's database without exporting anything. The three are one set: if
any of them is already set in the shell, none is read from the file, so an
import pointed at another store never writes into the install's database.
Values must be absolute paths, since the file is read, not run; if one is
not (`$STATE/xdg-data`, `~/data`), none is used. Set `GIGRADAR_SERVICE_ENV`
to read a different file. Other settings in that file, such as `PATH` and
ports, are ignored.

## Rebuild after a code update

Disconnect MCP and stop the dashboard and scheduler before updating the checkout
or rebuilding its dependencies. Run `bash deploy/systemd/run.sh build` as the
service account and start both units after it succeeds. If unit definitions
changed, refresh the admin-managed copies and run `systemctl daemon-reload`
before starting them. Reconnect MCP to start a fresh stdio process against the
updated checkout. Verify the health response and call `get_status_summary`
through the reconnected client.

## Monitor the 08:00 sweep

Check the existing T3 task's enabled state, timezone and next run in T3. Set
the daily task to call `run_scan` with `{"trigger":"t3-scheduled"}` and report its
source errors. Use that argument only in the scheduled task. If both the T3
task and the core scheduler run scans, schedule them at different times.

After 08:00 in the configured timezone, compare the T3 task's execution record
with the new `operations.lastT3ScheduledSweepAt` in `get_status_summary`.
Compare again the next day to establish recurrence. Check
`lastT3ScheduledSweepIncompleteSourceIds` for partial runs. A task entry alone
doesn't prove a sweep finished.

The watchdog checks independently of the dashboard and scheduler every five
minutes. With `GIGRADAR_EXPECT_T3_SWEEP=1`, it checks the last tagged T3
completion. Otherwise it checks the latest recorded sweep. It opens an issue
when the dashboard is unavailable or a sweep is missing or older than
`GIGRADAR_SWEEP_MAX_AGE_HOURS` (26 hours by default), and resolves its issue
after recovery. Read alerts through MCP `list_issues` or the unit journal
(`journalctl -u "gigradar-watchdog@${account}.service"`). Desktop notifications
require a working desktop session. These alerts are lines in the daily summary,
which the scheduler sends; while it is down, the dashboard or the watchdog does.

After a host reboot, verify the enabled dashboard, scheduler and timer are
active and repeat the health and MCP calls. Use the current boot's unit journal
to confirm systemd launched the services.

## Keep application status current

The boot-enabled scheduler runs tracker sync independently of any agent or
MCP connection. On each board's first scheduled run of the local day, GigRadar
tries its attached browser, then its configured saved session (local storage
state or a session vault). If neither can read the board, the daily summary gives its
page URLs and a snapshot import command. Sign-in walls and verification
challenges appear as needs-sign-in. A read that breaks for another reason
(the page changed shape) appears as failed: a snapshot would not fix it.
LinkedIn, whose source also runs the public job search, joins the daily
sync once its source has `cdpUrl` or a saved session, or after the first
snapshot import. `list_trackers` shows each tracker's latest run and
failure reason. Set
`"trackerStaleAfterHours": 36` at the top level of the config to change the
default threshold.

From a graphical session on the scheduler host, start the dedicated browser
profile:

```sh
bash scripts/tracker-browser.sh
```

Set `GIGRADAR_CHROMIUM` to a browser executable path if Chrome or Chromium is
outside PATH. Sign in to each board in this window. For each corresponding
source, set `"cdpUrl": "http://127.0.0.1:9222"` inside its `settings`. Keep
the browser running for the scheduler to attach. The profile keeps its data
across launches. After reboot, reopen the helper in the graphical session
when you want to use browser attachment again. The scheduler service starts
at boot and can use a saved session while the browser is closed. Keep the
debugging port on loopback and accessible only to trusted local users with
access to the host.

### Import rows from a signed-in browser

Get the current page addresses with `npm run trackers:import -- --list`. Use
the matching tracker ID:

| Tracker | Pages to read |
| --- | --- |
| `gofractional` | Work dashboard. Expand Past jobs before extracting. |
| `wellfound` | Ongoing and Archived applications. Scroll each list until all rows have loaded. |
| `linkedin` | Jobs Tracker, every page of each tab. Record the tab with `--page-list <stage>` using the URL's `stage` value. |
| `fractionaljobs` | Application email supplies status for this board. |

Print the extractor for the tracker you want:

```sh
npm run --silent trackers:import -- --tracker wellfound --print-extractor
```

In the developer console on the signed-in board page, paste the printed
expression inside `copy(JSON.stringify(/* paste the expression here */))`
in Chrome or Chromium. Save the clipboard as `rows.json`, then import it:

```sh
npm run trackers:import -- --tracker wellfound --rows rows.json
```

Use the same tracker ID for both commands. Repeat per visible page with rows.
For LinkedIn, append `--page-list <stage>` to the import command for each tab.
You can also send the JSON array as `rows` to MCP `import_tracker_rows` with
`trackerId` and, for those LinkedIn tabs, `list`. Both routes use the
scheduled sync's reconciler.
