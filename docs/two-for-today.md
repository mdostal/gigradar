# Two for today

At most two people a day, each picked because something just happened at
their company and you can really help with it. GigRadar finds the reason and
the person, and writes a draft. You approve the exact text. GigRadar sends
nothing itself: you send it by hand, or another tool of yours sends the text
you approved.

## Use

Open **Two for today** (`/two`).

1. In **Settings** on that page, say what you can help with: the words that
   show a company has this problem, and the roles that own it. Nobody is
   picked without this.
2. Press **Look again**, or turn on **Pick by itself on weekdays** (from 7:00
   in your time zone, once a day).
3. Read why them and why today, change the note, and press **Approve this
   text**. An empty note is a request without one.
4. Send it, then press **I sent it**. When they accept, press **They
   accepted**.
5. Two working days later the welcome draft is there. Read the conversation
   again, tick the box, approve and send.

- **No dated source, nobody picked.** An event needs a link and a date.
  Fewer than two good ones means fewer than two people. **Not picked today**
  says why for the others.
- **One check for every sender.** Nobody gets a first message who has an
  application, a conversation or a work relation with you, whose company you
  already write to, whom another sender has, who asked to wait, or who said
  no. Unmatched messages from the inbox, job boards and Cardea count too.
- **A reply stops the timer.** The page then shows their message to answer.
- **One unanswered message is the end.** "Later" waits for their date.
- **An approval belongs to one person and one text.** If either changed
  since you opened the page, it is refused and you look again. Copy a long
  text first: it is not kept.
- **What works** counts requests, yeses, answers, calls and work by event,
  role and wording, and says "too few to say" below your limit.

## Who is who

Each card opens with the chart of the company: who leads, who reports to
whom, who owns the problem, who decides and who can introduce you. The person
to contact first is outlined.

- **Guessed** marks (dashed) and lines come from a job title or from wording
  the source itself calls a guess, and lines whose source is not named. Everything else was stated by the source.
- Somebody whose boss no source names is listed under the chart, not placed
  in it.
- Above 12 people the card shows the marked people and the line above them.
  **Show all** opens the rest.
- **Open the map in DealFrame** is there when the map is known.

The chart comes from DealFrame after the two are picked and is fetched again
after 7 days. To prepare one by hand, tell your assistant who works there and
who reports to whom; it saves that with `record_company_map`. Give the source
and mark what you guess. A chart made by hand is never replaced by DealFrame,
and a role you give there replaces the saved one.

## The week

Requests are split into the daily two, applications and held back, and never
pass the total. Add somebody for an application under **Connect with somebody
for an application**; that uses its own share. Another tool on the same
account counts when it, or you, records its number for the week.

## Other agents

An agent you add under **Agents that may ask for contacts** writes in its own
name and is not part of your outreach. When it asks, it gets people who suit
its product at once: name, email address, role, company, profile link, how
you know them and why they fit. It never gets phone numbers, notes, ratings
or message text.

People in an open conversation, waiting for a date or who said no are left
out, and so are people without a saved email address and the second option on
an open card. Everybody given is marked as taken, so your own picks and other agents
pass them by. An agent gets 5 people at a time and at most 25 a day. The page
shows who was given to whom and who is next. **Take back** frees somebody
again for others; the same agent is not given them twice. It has already seen
the address. An agent can also report somebody it reserved as taken. That
gives it no address.

**Trust:** an agent says which agent it is, and GigRadar does not prove it.
Whoever can reach the MCP server can use any agent id you set up. Connect
only agents you trust with all of them.

## MCP tools

| Tool | What it does |
| --- | --- |
| `get_two_today` | Today's people, drafts, runners-up, the week and results. |
| `record_events` | Adds events an agent found, with link, date and exact words. |
| `pick_two_today` | Collects and picks. |
| `check_two_today_send` | Gives the approved text right before sending, or says why not. |
| `record_two_today_step` | Sent, accepted, replied, later, no, call, work. |
| `record_company_map` | Saves the chart of a company: people, bosses, who owns and decides, what is guessed. |
| `give_contacts` | Gives another agent people for its product, and marks them as taken. |
| `hold_contact` | Reserves a person, or says taken, wait or no. |

The full list is in [mcp-setup.md](mcp-setup.md). No tool approves a text:
that is done on the page.

## DealFrame

Optional. Put `DEALFRAME_API_KEY` in the environment or `.env`, and the
reference `env:DEALFRAME_API_KEY` in the settings. Then run:

```
npm run dealframe:check
```

It only reads: it lists the tools your key gets and says which of GigRadar's
operations fit. A call that costs credits needs a published price and stays
under **Credits it may use a day**, which is 0 until you change it.

Another provider is one more `SignalProvider` in
`src/lib/two-today/provider.ts`.

## Config

The section `twoForToday` in `config.json`. Everything is optional.

| Key | Meaning |
| --- | --- |
| `enabled` | Pick by itself on weekdays. Default off. |
| `perDay`, `minimumScore`, `maxAgeDays` | 1 or 2 people (2), the lowest score (55), the oldest event in days (21). |
| `offers` | `{ id, label, words, help, proof?, owners }`. |
| `group` | The welcome's line about your group. |
| `weekly` | `{ total, daily, applications, held }`. Default 20, 10, 5, 5. |
| `welcomeAfterWorkingDays`, `holidays` | Default 2, and dates that are not working days. |
| `noteMaxLength`, `minimumResults` | Default 200 characters, and 10 sent before a result counts. |
| `paidDirectMessages` | Write to people you are not connected to. Default off; it buys nothing. |
| `agents` | `{ id, label, product, words?, roles }`. |
| `dealframe` | `{ apiKey, dailyActionLimit }`: a reference, never the key. |

An agent cannot change `agents`, `weekly`, `paidDirectMessages` or
`dealframe`; you do that on the page.

**Going back to an older build:** remove `twoForToday` from `config.json`
first. An older build refuses a key it does not know. The saved people and
results stay in the database.
