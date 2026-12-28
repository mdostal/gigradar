# Outreach approval

With this on, outreach goes out only after you approved that exact text with your passkey, through
[Votum](https://github.com/mdostal/votum). It is **off by default**, and then nothing changes. Votum's side of the contract is
`docs/contracts/message-send.md` in its repository.

| | With it on |
|---|---|
| Scheduling and assessment replies, in every mode, `auto` too | GigRadar asks you, and the scheduler sends the reply after your approval |
| Messages an agent wrote for Gmail or LinkedIn | The agent files the draft, and gets it released once |
| Job applications | Unchanged: the [submit policy](ARCHITECTURE.md) decides |
| The call briefing you mail to yourself | Unchanged |

The kill switch, the reply policy, the scam check and the send log come first, as before.

## What it promises

- Only Votum's answer to `use` allows sending, only that message, and only once.
- The conversation is read again right before that. If it changed, you are asked again about the new one.
- An error, a timeout or an answer GigRadar doesn't know means: don't send.
- When the answer to `use` or to the send is lost, the message is `unknown` (`check-send` on a reply). It is never tried again. Look in the mailbox.
- When a check in Votum fails after your approval (`check-failed`), the message waits. Once the check passes, it can go out with the same approval, up to 24 hours after you gave it.
- A refusal comes back with your reason. The same text isn't asked again.

## Tools for agents

1. `file_outreach`: recipient, account, subject, text, why, contact type and the conversation. The same draft gives the same request.
2. `check_outreach`: waiting, approved, refused with the reason, and so on.
3. `release_outreach`: once, with the conversation as it is now. Only `released: true` allows sending.
4. `record_outreach_result`: `sent`, `failed` or `unknown`.

If the Gmail account is connected to GigRadar, it reads the thread itself. Otherwise it has to believe what the agent read.

## The guard for clicks

`guard/send_guard.py` is the agent hook that blocks sending in Gmail and LinkedIn. This version has one exception. After a release it lets one
click on Send through, if all of this is true:

- Votum itself, asked by the guard, says that a person approved this ballot, that it was used, and that its hash fits this text, these recipients and this conversation.
- It is the same agent session and the tab named in the release, the tab shows Gmail, and the release is at most two minutes old.
- The guard saw the result of its own read of that tab, with exactly the released account, recipients, subject, text and conversation: one compose box, no Bcc, no
  attachment, no hidden text, no link that shows another address.
- Nothing else ran in between.

The first attempt uses the release up, also a blocked one. Everything else stays blocked as before, in other sessions too.

For an agent, the order is: fill the compose box, `release_outreach` with `tabId`, the read, the click, `record_outreach_result`.
`send_guard.py read` prints the read (for `preview_evaluate`) and the click (for `preview_act`). Both count only when they are exactly that.

**LinkedIn stays blocked.** Its message box shows a name and no address, so the guard can't tell who gets the message. The agent puts the released text in the box and
you press Send.

**Gmail's page is not documented.** The read is tested on made-up pages and was never tried on real Gmail. If Gmail looks different, the click stays blocked. A
signature that Gmail adds to the box also blocks it, unless it is part of the text you approved. It only knows Gmail in English.

### What an agent can still get around

Agents run as your own user. So one that sets out to can:

- change the guard, its `mode` file, `votum.json`, `releases.json` or the hook settings, switch this setting off, release a held reply, or edit GigRadar's config and database;
- use the mailbox's send token, the browser's debugging port or another program directly;
- change the page's own scripts first, so that the read sees something else than what is sent;
- use a browser tool the guard doesn't know. It only knows T3 Code's preview, and only in Claude Code;
- tell GigRadar a wrong conversation, when it can't read the thread itself.

It can't make up your approval: that needs your passkey. Only separate users would close the rest. The guard catches mistakes, not attacks.

## Switch it on

Keep this order.

1. **Update every GigRadar process first**: dashboard, scheduler and every MCP client. An older build doesn't know the setting. It sends without asking, and drops the
   setting the next time it saves the config. **Nothing below protects you from an older process that still runs**: see [When the setting vanishes](#when-the-setting-vanishes).
2. In Votum, make the policy for `message.send` with yourself as the `voter` of the seat `owner`. Leave it on `shadow`. Make two tokens:
   ```bash
   umask 077
   votum token issue --scope opener --expires-in 31536000 > opener.token   # GigRadar
   votum token issue --scope reader --expires-in 31536000 > reader.token   # the guard
   ```
   Only the token that filed a message can use it. After a new `opener.token`, file open messages again.
3. Switch it on. Run it with the same `XDG_DATA_HOME` and `GIGRADAR_DB_PATH` as the scheduler, if you set those. This refuses if Votum doesn't answer:
   ```bash
   npm run outreach:approval -- on --person <you, as in the policy> --socket <log>.service/votum.sock --opener-file <path>/opener.token
   ```
   The plugin card now says **on**.
4. File a trial message to yourself and approve it. In `shadow` it must end with `shadow-mode`. Then set the policy to `live` and try once more.
5. Then the guard. Copy `guard/send_guard.py` over the installed one and put this in `votum.json`, in the guard's state folder:
   ```json
   {"socket": "<log>.service/votum.sock", "tokenFile": "<path>/reader.token", "sites": ["mail.google.com"]}
   ```
   Add `|mcp__gigradar__release_outreach` to the matcher of its `PostToolUse` hook. Without the file or the matcher, everything stays blocked.
6. Send one trial message to yourself through Gmail in the browser.

## Switch it off

- **Stop everything now:** `votum stop`. Nothing is released until `votum resume`. The kill switch in GigRadar does the same for its side.
- **Only clicks:** remove `votum.json` from the guard's state folder.
- **All of it:** `npm run outreach:approval -- off`. New replies follow the reply policy again. **A reply that was put up for approval and not
  sent stays held**, in `auto` mode too, whether it was waiting, approved, refused or ended. The command says how many there are and lists them:
  ```bash
  npm run outreach:approval -- held
  npm run outreach:approval -- release <number>   # the reply policy decides about it again; in auto mode it is sent
  npm run outreach:approval -- drop <number>      # GigRadar never sends it
  ```
  `release` also takes back a `drop`. `approve_scheduling_reply` doesn't release a held reply. An agent's drafts can't be released while it is off. After switching on
  again, every reply that wasn't sent needs your approval, also one you released.
- **Before you go back to an older build,** switch it off and set the reply policy to `manual`. An older build doesn't know which replies are held, and in `auto` mode it
  sends them.

## When the setting vanishes

`on` also leaves a mark in GigRadar's database, and only `off` removes it. If the mark is there but the setting is missing or off in the config, nothing is sent. The plugin
card says **needs repair**, the scheduler's log and the tools say why. An older process that saved the config is the usual reason. To repair it:

1. Update or stop every older process, or it happens again.
2. Run `npm run outreach:approval -- on`. It still knows the options. Or run `off`, if you want to go without.

If the mark can't be read, nothing is sent either. Then run `on` with all options.

The mark only stops builds that know it. **An older process never looks at it and sends without asking.** That is why step 1 above comes first.
A setting written into the config by hand works, but leaves no mark. Use the command.

## Test against a real Votum

```bash
GIGRADAR_VOTUM_REPO=<checkout of mdostal/votum> npx vitest run src/lib/votum
```

It uses its own store, policy and port, and a stand-in for the passkey.
