# Connecting Gmail for email-digest ingestion

gigradar can scan your Gmail inbox for job-alert digest emails (LinkedIn
Job Alerts, Indeed, ZipRecruiter, ...) and extract listings from them —
but it needs its own real OAuth client, one you create yourself. gigradar
is never a centrally-registered app anyone else authenticates against
(same BYOK model as the Anthropic API key) — every gigradar install uses
its own Google Cloud OAuth client.

**Scope**: Connecting a mailbox requests `gmail.readonly`, `gmail.compose`
(drafts) and `calendar.readonly`. Receipt filing adds `gmail.modify` when
enabled for a mailbox. The mailbox grant never includes `gmail.send`;
scheduling replies use a separate, optional `gmail.send` grant (below). The
same client and grant serve the google-workspace MCP, so each mailbox signs
in once (see [One sign-in for the google-workspace MCP](#one-sign-in-for-the-google-workspace-mcp)).

**The short way**: open the Gmail section of the local page (`/`) and choose **Add a mailbox**. The
page walks through the steps below, shows the redirect URI for the port
gigradar is running on, saves the client id and secret for you, and checks
the connection with one read. The rest of this page is the same thing by
hand.

## 1. Create a Google Cloud project (skip if you already have one)

Go to [console.cloud.google.com](https://console.cloud.google.com/), create
a new project (any name — e.g. "gigradar-personal").

## 2. Configure the OAuth consent screen

In the project, go to **APIs & Services → OAuth consent screen**. Choose
**External** (unless you have a Google Workspace org and want Internal),
fill in the required app name/support email fields, and add the scopes
`https://www.googleapis.com/auth/gmail.readonly`,
`https://www.googleapis.com/auth/gmail.compose` and
`https://www.googleapis.com/auth/calendar.readonly` under **Scopes** (and
`https://www.googleapis.com/auth/gmail.modify` too if you will turn on
receipt filing for a Gmail mailbox). You can
leave the app in "Testing" status and add your own Gmail address as a test
user — it doesn't need to go through Google's verification review for
personal use.

## 3. Create the OAuth client

**APIs & Services → Credentials → Create Credentials → OAuth client ID.**
Application type: **Desktop app**.

This type needs no redirect URI, so it keeps working while the system picks
GigRadar's port. Google documents a loopback address with any port for it. It
does not say whether the path GigRadar uses (`/api/oauth/gmail/callback`) is
accepted; if Google answers `redirect_uri_mismatch`, use a Web application
client as below.

**You already have a Web application client.** Google accepts only the exact
address you registered for that type.

- An install that used port 3000 keeps signing in through
  `http://127.0.0.1:3000/api/oauth/gmail/callback`. Nothing to change in
  Google. GigRadar opens that port only for the sign-in and closes it after.
- If another program has port 3000, or for a new install, fix the port and
  register it. In your data directory's `.env`:

  ```
  GIGRADAR_PORT=3900
  ```

  Restart, then add `http://127.0.0.1:3900/api/oauth/gmail/callback` under
  **Authorized redirect URIs**. Pick any port nothing else on your computer uses.

The exact address for your install is shown in Settings > Gmail.

Save, then copy the **Client ID** and **Client secret** Google shows you.

## 4. Enable the Gmail and Calendar APIs

**APIs & Services → Library**, search "Gmail API", click **Enable**; then
the same for "Google Calendar API".

## 5. Add the client id/secret to gigradar

Same `env:VAR_NAME` convention as every other secret in gigradar's
`config.json` (see `docs/ARCHITECTURE.md`'s "Secrets" section) — never a
raw value directly in `config.json`.

In your gigradar data directory's `.env` (via the Gmail section of the local page at `/`, or hand-edit):

```
GMAIL_OAUTH_CLIENT_ID=your-client-id-here.apps.googleusercontent.com
GMAIL_OAUTH_CLIENT_SECRET=your-client-secret-here
```

In `config.json`, add a source with `kind: "gmail-digest"`:

```json
{
  "id": "gmail-digest",
  "enabled": true,
  "kind": "gmail-digest",
  "settings": {
    "gmailClientId": "env:GMAIL_OAUTH_CLIENT_ID",
    "gmailClientSecret": "env:GMAIL_OAUTH_CLIENT_SECRET"
  }
}
```

(Or use the local page's "Connect Gmail" flow, which writes this for you.)

## 6. Connect

On the local page (`/`), click **Connect Gmail** on the source you just added. You'll
be sent to Google's real consent screen, then redirected back — gigradar
never sees your Gmail password, only the token Google issues after you
approve.

## Granted scopes and re-grant

The Gmail section of the local page lists, for each Gmail mailbox, the
scopes Google granted (by name: Read mail, Drafts, Read calendar, Label and
file) and whether the separate scheduling-send grant exists. A mailbox
connected before drafts and calendar were part of the grant shows what is
missing and a **Re-grant** button. It opens Google's consent screen in the
same tab, for the full scope set, and comes back to the page; the mailbox
and its history stay as they are.

## One sign-in for the google-workspace MCP

The self-hosted [google-workspace MCP](https://github.com/taylorwilsdon/google_workspace_mcp)
can use the same OAuth client and the same sign-in. Instead of
`uvx workspace-mcp`, register this as the MCP's command in your agent
client (it speaks stdio; run it from the gigradar checkout):

```
npm run --silent mcp:google-workspace
```

With more than one Gmail mailbox, add `-- --source <mailbox id>`. The
launcher:

- reads the client from the mailbox's `env:` references and passes it to
  the MCP in its environment only (`GOOGLE_OAUTH_CLIENT_ID`,
  `GOOGLE_OAUTH_CLIENT_SECRET`); it never prints it;
- starts the MCP with `--permissions gmail:readonly+drafts calendar:readonly`
  (plus `+organize` when the mailbox files receipts), so the MCP has the
  same reach as the mailbox grant and no send tools;
- hands over the mailbox's existing sign-in: it writes the MCP's one
  credential file into a new temp directory (mode 0700, file 0600) and
  removes the directory when the MCP exits. This is the one copy of the
  token outside gigradar's own token store, made because the MCP reads
  credentials only from files. Pass `-- --no-seed` to skip it; the MCP
  then signs in on its own.

It needs [uv](https://docs.astral.sh/uv/). The mailbox address comes from
its last read; before the first read, pass `-- --email <address>`. If the
grant lacks drafts or calendar, the launcher says so and the MCP asks for
its own sign-in; press **Re-grant** first instead. `-- --dry-run` prints
the command without resolving anything.

**Sending.** `gmail.compose` and `gmail.modify` are what Google requires for
drafts and labels, and Google also lets either scope send mail through the
API. So "no send" does not come from the scopes alone: the MCP is started
without its send tools, and the agent guard (`guard/send_guard.py`, a Claude Code
hook) blocks MCP Gmail send tools such as `send_gmail_message` and Gmail API
send calls. gigradar itself sends only
through the separate scheduling-send grant below.

## Inbox sweep

Each scheduled radar scan checks enabled Gmail digest connections for application-related messages, including messages from outside the configured digest sender list. Each scan searches the mail since that mailbox's last complete read, at least 3 and at most 30 days, so Gmail's rate limit is not tripped. Older mail, back to your oldest application (at least 120 days), is read once per mailbox with the time a scan has left over, and continues on the next scan when it does not finish; it never holds up or fails the recent read. It skips messages already linked or dismissed as pitches, and messages it already read in the last day. It reads at most four messages at once and waits and retries when Gmail answers with a rate limit (403 `rateLimitExceeded` or 429). A full-history backfill is available to code through `sweepMailbox(source, swept, { fullHistory: true })`. It needs only the read part of the mailbox grant and works locally without sending follow-up email text to an LLM.

Call MCP `get_status_summary` for the requested actions (`waitingOnMe`). Matches use the gig's company and role title, or a previously linked Gmail thread. Ambiguous or unmatched messages can still appear with an action, but they leave gig status alone. A matching confirmation can mark a gig applied, and a matching decline can archive it as rejected. Personal Gmail messages asking for a CV are filtered out.


MCP `list_inbox_mail` lists the mail outcomes and inbox leads. The sweep recognizes a direct recruiter lead when the subject names the role and company (for example, `New role: Staff Engineer at Example Labs`) and the current message includes a labeled HTTPS posting link such as `Job posting: https://example.com/jobs/staff`. Leads that clear the configured matching rules and duplicate checks enter the ordinary application queue. Digest-sender extraction remains available through the Gmail digest source. Follow-up replies are handled in Gmail using the thread link.

## Several mailboxes

Add one source row per mailbox in the Gmail section of the local page. Each Gmail mailbox
signs in separately and keeps its own token; they all use the one OAuth
client above. The page shows each mailbox's state (connected, needs
sign-in, failing) and when it was last read. gigradar reads every connected
mailbox once a day; when a sign-in expires, the mailbox shows as needing sign-in
there.

## IMAP, for mail without an OAuth client

For a provider other than Gmail, or a Google account where you cannot
create an OAuth client, choose **IMAP** under **Add a mailbox** and give
the host, port (993), user name and an app password. The password is saved
in your data directory's `.env`; `config.json` holds only the reference:

```json
{
  "id": "work-mail",
  "enabled": true,
  "kind": "imap-mailbox",
  "settings": {
    "imapHost": "imap.example.com",
    "imapPort": 993,
    "imapUser": "you@example.com",
    "imapPassword": "env:IMAP_PASSWORD_WORK_MAIL"
  }
}
```

gigradar opens `INBOX` read-only over TLS and changes nothing, unless you
turn on receipt filing for the mailbox (below). It sweeps `INBOX` for inbound requests, so
mail filed into another folder by a rule is not seen.

## Filing application receipts

Automatic "we received your application" mail can bury the few messages
that need you. gigradar can move those receipts under a label and out of
the inbox. This is off for every mailbox until you turn it on.

In the Gmail section of the local page, each mailbox has a **File automatic "application
received" receipts** switch, a label (or IMAP folder) name, and a **Dry
run** option. Or set it on the mailbox's row in `config.json`:

```json
"settings": { "fileReceipts": true, "fileReceiptsDryRun": true, "receiptLabel": "Application receipts" }
```

- **What moves.** Only a message gigradar is sure is an automatic receipt,
  for an application it has on record. Rejections, interview and
  assessment requests, questions, anything with a date or a request in it,
  and anything it is unsure about stay in the inbox. Nothing is deleted.
- **Dry run.** With the dry run on, nothing in the mailbox changes; the
  **Filed receipts** list in that section shows what would move. Turn the
  dry run off when the list looks right.
- **Undo.** Every move is listed there with the message id, and **Undo**
  puts the message back in the inbox and takes the label off. A message
  you put back is not filed again.
- **Gmail permission.** Filing needs `gmail.modify`. gigradar adds it to
  the mailbox grant only for a mailbox with filing on and the dry run off. If the mailbox
  was connected before, the page asks you to connect it to Google again;
  until you do, nothing is moved. Add the `gmail.modify` scope to your
  OAuth consent screen first.
- **IMAP.** The server must support `MOVE` or `UIDPLUS`; if it has
  neither, nothing is moved and the list says so. The folder name must be
  plain ASCII.

## Applications sent from another address

gigradar records the address each application went out from: your apply
profile's email, or a source's `accountEmail` setting when a board account
is registered to another address:

```json
{ "id": "exampleboard", "enabled": true, "settings": { "accountEmail": "other@example.com" } }
```

When applications went out from an address that no connected mailbox
receives, the Gmail section of the local page says so, since replies to that
address are not being read.

## Job-alert digests from connected IMAP or a browser session

For a mailbox already connected on the local page, add a digest source and set
`settings.digestMailboxId` to the id of the enabled IMAP mailbox. This uses its
existing connection for alert emails. The IMAP mailbox still handles its own
application outcomes. The digest reads up to 20 recent matching messages per
scan in read-only mode.

```json
{
  "id": "work-job-alerts",
  "kind": "gmail-digest",
  "enabled": true,
  "settings": { "digestMailboxId": "work-mail" }
}
```

For Gmail without a connected mailbox, use `settings.digestAccess: "browser"`
instead. The fallback uses the signed-in `google` session from Portunus and opens
up to five matching Gmail threads per scan. Opening threads can mark them read.
Both options need the same LLM credential as the Gmail API digest. The
`settings.excludeTitleTerms` list overrides the defaults of `radiologist`,
`sales` and `junior`.

For prior applications, use the MCP tool `import_applications` with inbox
evidence you have reviewed. Provide the real listing or application URL, title,
company, channel and submission timestamp. The application engine uses the
imported records when checking for duplicate applications across sources.

## Scheduling replies

In the apply profile, add an HTTP(S) booking URL, optional meeting-type
overrides, or proposed times with UTC offsets. Scheduling requests are listed by
`list_scheduling_requests`. A configured booking URL takes priority over proposed
times. With neither a link nor future times, the request stays visible until
the profile can supply a draft. Gigradar checks for a later reply first and
closes the item if it finds one.

- For Gmail, gigradar reads the original conversation and its Sent messages
  with the existing read grant.
- For IMAP, gigradar checks `Sent` read-only. Set `settings.imapSentFolder`
  on that mailbox source if the provider uses a different folder name.
- For board snapshots, pass `thread.lastInboundAt`, `thread.replied`, and
  optionally `thread.inboundText` and `thread.sender` on the application row
  in `import_tracker_rows`. This uses the saved snapshot as reply evidence.
  Reply on the board using the drafted reply. Import a fresh snapshot to
  update the reply state after answering.

The default policy is **On approval**. Drafts can be copied and sent by
hand with the read connection alone. **Manual** keeps delivery with the
applicant. **Auto** can deliver an eligible draft when the sender or the
application stage matches a configured rule. Set the policy in the
Gmail section of the local page or with `set_scheduling_policy` over MCP. The global
kill switch stops connected sends in every mode.

### Optional Gmail sending

With a Web application client, add the second redirect URI shown for your
mailbox in the Gmail section of the local page to that client (it ends in
`/api/oauth/gmail-send/callback`). A Desktop app client needs none. Add
`https://www.googleapis.com/auth/gmail.send` and
`https://www.googleapis.com/auth/userinfo.email` to the OAuth consent
configuration. Choose **Enable scheduling sends** and select the same Google
account as the read connection. Gigradar uses the email scope to verify which
account granted sending. **Remove send access** removes the separate grant
from gigradar. You can revoke it in your Google account as well.

The delivery log is available through `list_scheduling_send_log`. If
delivery is uncertain, check Sent before replying again. Gigradar will not
automatically retry that attempt. Calendar confirmations with a time and
meeting URL enter the interview pipeline through mail ingestion. For other
confirmed bookings, use `confirm_scheduling_booking` with the request ID,
start time with an offset, and meeting link.
