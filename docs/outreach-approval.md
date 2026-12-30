# Outreach approval

With this on, outreach goes out only after you approved that exact text with your passkey, through
[Votum](https://github.com/mdostal/votum). It is **off by default**, and then replies and drafts go the same way as
without it. Votum's side of the contract is
`docs/contracts/message-send.md` in its repository.

**Every way something leaves GigRadar, with it on:**

| Way out | With it on |
|---|---|
| Scheduling and assessment replies, in every mode, `auto` too | GigRadar asks you, and the scheduler sends the reply after your approval |
| Messages an agent wrote for Gmail or LinkedIn | The agent files the draft, and gets it released once |
| Warm outreach (`approve_warm_outreach`) | Only records what you said in the chat. The answer sends the agent on to file the message |
| Contracts for signature through DocuSeal | **Refused.** Votum can't show you the document yet, so send it from DocuSeal yourself. See [Contracts](#contracts) |
| `scripts/funnel.ts` to Cardea (phone, email, LinkedIn) | **Not covered by Votum.** It shows the whole batch in a terminal and goes on only after a person typed the code it shows |
| Job applications | Not covered, by design: the [submit policy](ARCHITECTURE.md) decides |
| The call briefing | Not covered: it goes to you |
| Inbox replies (`draft_inbox_reply`) | GigRadar never sends them. You copy and send them yourself |
| Calendar entries, invoice drafts in Stripe, the webhook for your own alerts, the handoff of a calendar entry to Cardea | Not covered. No invitation or invoice goes to the other person |

The kill switch, the reply policy, the scam check and the send log come first, as before.

**One recipient, read in one way.** The scam check, the request you see and the sending all use the same bare address, such as `jane@example.com` for
`"Doe, Jane" <jane@example.com>`. A recipient that isn't exactly one address is refused before anything is asked or sent: two addresses, a list, a group, a line
break, or a name with a comma and no quotes. This also holds for automatic replies with approval off. Such a reply stays a draft, and you answer by hand.

**The scam check for an agent's message** runs when it is filed and again right before the release, so a mark you set after your approval still stops it. It covers:

- every recipient. A LinkedIn profile counts in all its spellings, and a name without an address is refused;
- the company and the gig. The agent has to name the company or say that there is none, and you see which in the request. It can't check that claim;
- a conversation that GigRadar labelled as a likely scam.

A mark also finds other spellings that are surely the same: a `+tag` on a marked address, Gmail's dots and `googlemail.com`, accents typed in another way, and Cyrillic
or Greek letters inside a Latin word. It does **not** find these, because they could be somebody else: `rn` for `m` or `1` for `l`, a name written wholly in Cyrillic or
Greek, a subdomain of a marked domain, or another tag when the mark itself has one (`reply+a@` and `reply+b@` can be two people behind one relay).

**Links that look like another one** are refused in an agent's message: HTML that links, loads or sends something, a Markdown label that names another site (also with the
address elsewhere in the text), a name in front of the site (`https://example.com@other.example`, with any number of slashes, and also `example.com:pw@other.example`
without `https://`), sites with look-alike letters or slashes, and a `%` in a site (`example.com%2flogin.other.example`).
In a mail you got, the request shows the real address after each link whose label says something else, and never cuts a long address inside its site. It shows every
plain part of the mail. If a mail also has a formatted version or an AMP version (which Gmail shows for some senders), the request lists every link address that only
one of them has, and says so if the words differ. A text part GigRadar did not read, such as an attached text or HTML file or a part Gmail keeps apart, is counted in a
note at the top. An attached mail is counted there too. The formatted text is read with a parser that follows the HTML standard, and a mail that is broken
or too large to read in full gets its own note, and so does one with anything that is not ordinary in a mail, such as a form, `<svg>` with text, `<math>`, `<template>` or a frame. Only an icon whose title repeats the shown text or is a short name, and an element that is empty, give no note. A short icon name (such as `LinkedIn`) is shown as `[icons: …]`; a longer icon title still gets the note. Descriptions of pictures, and other attributes that a program can show (`alt`, `title`, `value`, `label`, `placeholder`), are listed when the text lacks them; an emoji drawn as a picture counts as a word. A style that can show text of its own (such as `content: "…"`, the full list is in `src/lib/outreach/css.ts`), that can bring a script or the title on screen, that is loaded from somewhere else, or that can't be read, gives the note too. A part of unknown type (none, `foo/bar`, RTF, or a `.txt` file sent as bytes) counts as a part not read; pictures, PDFs and other files don't.
Text that only Outlook shows (`<!--[if mso]>…<![endif]-->`) is shown as `[Only Outlook shows: …]`, also in its drawings. A plain version that leaves it or a short icon name out gets the "says something else" note, except Outlook's copy of a button that the mail shows anyway.
Other styles, scripts and the title in the head (`<title>`) are not shown, because mail programs don't show them either. Comparing the two versions counts amounts (`$.50` is not `$50`),
signs between numbers (`5 - 6` is not `5 + 6`), emoji and the order of addresses; a shortened link label (`news.example/2026/…`) or a `[LinkedIn Profile]` picture label is
not a difference. All of this only works when GigRadar reads the thread itself. Pictures, frames and other content that a mail only loads are not listed.

**Names** of senders and companies can hold characters that show nothing, turn the text around or only look like a space. The request writes them out, such as `[U+200D]`, which
is part of some emoji. So two names can't look the same because of one. In the text of a message they stay as they are, and Votum warns about them. The addresses a message
goes to are never changed: a hidden character in one is refused. Letters that only look alike, such as a Cyrillic `р`, and names over 320 characters that differ only in the middle are not covered.

**Subjects:** a joined emoji such as 👩‍💻 has a hidden character in it. It can stay in the subject of a draft when it is an emoji Unicode lists. The subject goes out exactly like that, and
the reason for asking has a line with the hidden characters written out. Any other hidden character in a subject is refused. Replies that GigRadar sends itself still refuse both.

**Long conversations:** Votum takes 1,000 messages and 40,000 characters. When a conversation is longer, the request shows the newest messages and cuts long ones, so that
one long mail can't push out the others. Each cut message ends with a line that says how much is missing. The reason for asking says how many earlier messages are
not shown, and the first line of the conversation from whom they are and from when to when. You find them in the thread. The message that goes out is never cut.

Known limits: a newsletter whose plain version leaves out words still gets a note, so read the formatted version in Gmail. Some honest drafts are refused because a name
stands right before a site (`jane.doe@good.example/+49 30 123`, `At 9.15:jane@good.example`, `deploy.prod@host.example.com:22`); put a space or a word between them.
Allowing them would let through forms that browsers open as another site.

**Recipients** with an encoded word (`=?utf-8?q?...?=`) in the address, or with an encoded name that holds another address, a full-width `@` or a bracket, are refused: a mail program could
decode them into another address than the one the scam check saw. An encoded name that is just the mail's own address is read.

## What it promises

- Only Votum's answer to `use` allows sending, only that message, and only once.
- The conversation is read again right before that. If it changed, the approval ends. For a reply, the scheduler then asks you again with the current conversation. An
  agent has to file its draft again.
- When a request ends in another way, such as no answer or 24 hours after your yes, Today and `list_scheduling_requests` (`needsAttention`) say so. Nothing is asked again by itself.
- An error, a timeout or an answer GigRadar doesn't know means: don't send.
- Votum gets 15 seconds for each answer. When the answer to `use` or to the send is lost, the message is `unknown` (`check-send` on a reply). It is never tried again. Look in the mailbox.
- When a check in Votum fails after your approval (`check-failed`), the message waits. Once the check passes, it can go out with the same approval, up to 24 hours after you gave it.
- A refusal comes back with your reason. The same text isn't asked again.

## Tools for agents

1. `file_outreach`: recipient with an address, account, subject, text, why, contact type, company (or `null`) and the conversation. The same draft gives the same request.
2. `check_outreach`: waiting, approved, refused with the reason, and so on.
3. `release_outreach`: once, with the conversation as it is now. Only `released: true` allows sending.
4. `record_outreach_result`: `sent`, `failed` or `unknown`.

If the Gmail account is connected to GigRadar, it reads the thread itself. Otherwise it has to believe what the agent read.

### The history before a draft

Before `file_outreach` asks anybody, GigRadar builds one history of the person across every channel: every connected Gmail mailbox (sent mail and drafts too), what people memory recorded from boards, the conversation passed in, and what the agent read itself in `history.read` (LinkedIn, an IMAP mailbox). The person's other addresses and profile come from people memory.

- The answer says who spoke last, on which channel and when (`history.lastSpoke`), and which channels were read.
- A mail with a part that GigRadar did not read, such as an attached mail or text, or with a formatted version that says something else, also makes the draft `incomplete`. An invitation or a contact card next to a text doesn't.
- A channel nobody could read is named in `history.unread`, and the draft is `status: "incomplete"`, not `ready`. The note on the approval screen says so. IMAP mailboxes are not read by GigRadar yet, and LinkedIn is expected whenever the person has a profile on file: read them and pass them in `history.read`, or say in `history.unread` why you couldn't.
- The history has limits: the newest 50 mails of each Gmail mailbox, 200 messages, and the start of a long one (4,000 characters). What is left out is named in the note on the approval screen (`NOT IN FULL:`) and in `history.reasons`. This alone doesn't make the draft `incomplete`.
- Filing the same draft again gives the same request, unless there is something new for you to know: a message the request was not based on, a channel that can't be read and that it neither had read nor named, or a mailbox over its limit that it didn't name. Then a new request replaces it, also if you had already approved it. A history that was only read worse than before, such as from a mailbox that fails now and then, has nothing new, so your approval stays. A refused draft is not asked again because of new facts.
- When the owner's message is the last one and unanswered, there is no draft (`Wait: no draft.`). When the other side only returned a greeting, or their messages are an automated or sales sequence, there is none either (`No reply needed.`). Pass `ownerAsked: true` only when the owner asked for this message.
- Cold outreach that calls the job a "mandate" gets a `CHECK:` line: check that the company exists and the sender works there.

Only what the sender wrote counts: quoted (`>`) lines and their "On … wrote:" line, a forwarded, original or Outlook "From: <address> … Sent:" message below and a signature are cut; answers written between the quoted lines stay. Mail from another of the owner's connected mailboxes counts as the owner's. Mail from any other address that isn't the person's (a scheduling robot with them in copy) stays in the history but speaks for nobody. A sequence is judged by their latest message. When who spoke last is only a guess (a page wrote "yesterday"), nothing is refused: the draft goes ahead, marked incomplete. What people memory recorded shows as `memory:<source>` and never counts as a read of LinkedIn or a mailbox. A Gmail mailbox that can't be read is named by its source id and keeps every draft incomplete until its sign-in is fixed.

For gig and company outreach, `scripts/funnel.ts` reads history for each contact before approval and passes it to Cardea as `contexts`. LinkedIn and phone history are expected when those details are on file. Outcome sync skips history reads. Contacts nobody should write to now are left out of the batch and listed in the review as `skipped`; when nobody is left, the owner gets a `skip` review with the reasons and nothing is sent.

## Contracts

While approval is on, `send_contract_for_signature` with DocuSeal is refused before anything reaches it. Drafting, the PDF and the `manual` provider, which only
records that you sent it, work as before. To let contracts go out **without** your approval:

```bash
npm run outreach:approval -- on --contracts send     # and back: --contracts refuse
```

This survives a later plain `on`. Its answer says each time whether contracts are sent.

An approval in Votum that covers the document itself is not built yet. It is a later ticket.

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
- let contracts out with `npm run outreach:approval -- on --contracts send`. That stays allowed after a later plain `on`, until somebody runs `on --contracts refuse`;
- use the mailbox's send token, the browser's debugging port or another program directly;
- change the page's own scripts first, so that the read sees something else than what is sent;
- use a browser tool the guard doesn't know. It only knows T3 Code's preview, and only in Claude Code;
- tell GigRadar a wrong conversation, when it can't read the thread itself.

It can't make up your approval: that needs your passkey. Only separate users would close the rest. The guard catches mistakes, not attacks.

## Switch it on

Keep this order.

1. **Update every GigRadar process first**: dashboard, scheduler and every MCP client. Step 3 stops most of what an older process does, but not all of it: see
   [Older processes](#older-processes).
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
5. Then the guard. **First find the state folder of the installed one:** `SEND_GUARD_STATE` in its hook command, or else the default in its `STATE = …` line. An
   older version may have had another default. This version uses `~/.local/state/gigradar/send-guard` (or under `XDG_STATE_HOME`). To keep the folder, set it in the
   command of **both** hooks, `PreToolUse` and `PostToolUse`:
   ```bash
   SEND_GUARD_STATE=<that folder> python3 <path>/send_guard.py
   ```
   Without it the new version starts with an empty folder: it doesn't know the open tabs or the `mode` you set, and it never finds a `votum.json` in the old one.
   Then copy `guard/send_guard.py` over the installed one and put this in `votum.json`, in that same folder:
   ```json
   {"socket": "<log>.service/votum.sock", "tokenFile": "<path>/reader.token", "sites": ["mail.google.com"]}
   ```
   Add `|mcp__gigradar__release_outreach` to the matcher of its `PostToolUse` hook. Without the file or the matcher, everything stays blocked.
6. Send one trial message to yourself through Gmail in the browser.

## Switch it off

- **Stop everything now:** `votum stop`. Nothing is released until `votum resume`. The kill switch in GigRadar does the same for its side.
- **Only clicks:** remove `votum.json` from the guard's state folder (`SEND_GUARD_STATE`).
- **All of it:** `npm run outreach:approval -- off`. New replies follow the reply policy again. **A reply that was put up for approval and not
  sent stays held**, in `auto` mode too, whether it was waiting, approved, refused or ended. The command says how many there are and lists them:
  ```bash
  npm run outreach:approval -- held
  npm run outreach:approval -- release <number>   # the reply policy decides about it again; in auto mode it is sent
  npm run outreach:approval -- drop <number>      # GigRadar never sends it
  ```
  `release` also takes back a `drop`. `approve_scheduling_reply` doesn't release a held reply. An agent's drafts can't be released while it is off. After switching on
  again, every reply that wasn't sent needs your approval, also one you released.
- **Before you go back to an older build,** switch it off, or that build doesn't start. Also set the reply policy to `manual`: an older build doesn't know which replies are
  held, and in `auto` mode it sends them.

## When the setting vanishes

`on` also leaves a mark in GigRadar's database, and only `off` removes it. If the mark or the key of [Older processes](#older-processes) is there but the setting is
missing or off in the config, nothing is sent, contracts included. The plugin
card says **needs repair**, the scheduler's log and the tools say why. An older process that saved the config is the usual reason. To repair it:

1. Update or stop every older process, or it happens again.
2. Run `npm run outreach:approval -- on`. It still knows the options. Or run `off`, if you want to go without.

If the mark can't be read, nothing is sent either. Then run `on` with all options.

The mark only stops builds that know it. An older process never looks at it. That is what the key in the next section is for.
A setting written into the config by hand works, but leaves no mark. Use the command.

## Older processes

`on` also writes `outreachApproval: true` into the `schedulingPolicy` section, and only `off` removes it. Every other change of the policy keeps it. A build that sends
replies but doesn't know approval refuses this key, and with it the whole config. So it stops, instead of sending without asking.

**Everything in that older process stops that needs the config**, until you update it:

- its scheduler skips every cycle: no scans, no applications, no replies, no daily brief. Its log says "config could not be reloaded";
- its tools and pages that read the config fail, and it can't save settings;
- **its kill switch can't be switched on**, because that is a setting too. Use an updated dashboard or MCP client, or `votum stop` for outreach.

It does **not** stop:

- a pass that had already read the config when you switched on. It can still send the reply it was working on;
- `send_contract_for_signature` and `scripts/funnel.ts` in the older process. They don't read the config, so a contract goes out without asking;
- builds from before the scheduling policy, such as release 0.59.0. They send no replies, but drop both settings when they save. Then the mark stops the updated processes.

So step 1 still comes first.

## Test against a real Votum

```bash
GIGRADAR_VOTUM_REPO=<checkout of mdostal/votum> npx vitest run src/lib/votum
```

It uses its own store, policy and port, and a stand-in for the passkey. To see that an older build stops:

```bash
GIGRADAR_OLD_BUILD=<checkout of an older gigradar, with node_modules> npx vitest run src/lib/outreach/__tests__/older-build.test.ts
```
