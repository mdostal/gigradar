# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Added

- **Urgent events reach the owner by text (PANT-4904).** GigRadar picks
  the few events that deserve a text: an offer, a call in the next 48 hours
  booked, moved or cancelled, an answer or signature due by tomorrow, paid
  work ready to start or about to lapse, an account problem confirmed on the
  site, and a run blocked on the owner for over an hour. Only from someone
  on file; a cold sender never triggers one. One text per event, naming the
  event and the next step, with no subject, body or secret. Cardea sends it;
  if Cardea can't be reached the alert stays pending and shows on the Issues
  page. Every decision is logged ("Urgent texts" on the Issues page,
  `list_urgent_alerts`). Off until `urgentAlerts.enabled` is set.
  `CONFIG_SCHEMA_VERSION` is 10: remove `urgentAlerts` from `config.json`
  before going back to an older build. See `docs/urgent-events.md`.
- **A private address on your tailnet (PANT-4812).** With Tailscale and
  Vulcan's tailnet names turned on, GigRadar opens at its own HTTPS address on
  your other devices. Only its owner gets in: `GIGRADAR_TAILNET_OWNER`, or the
  Tailscale login that signed in its device. Other tailnet users, even ones
  the front door allows, get `403`. It still listens on `127.0.0.1` only, and
  without Tailscale nothing changes. See `docs/ARCHITECTURE.md`, "The local
  address".
- **Two for today (PANT-4817).** The new page `/two` picks at most two people
  a day because something just happened at their company: a dated source, the
  person who owns the problem, a second option and a draft. The card opens
  with the chart of the company, with guesses marked as guesses. You approve the
  exact text; nothing here sends. After they accept, a welcome draft comes two
  working days later, unless they wrote first. It has a weekly limit with a
  split, one check shared by all senders, results by event, role and wording,
  and a switch for paid direct messages (off). Other agents of yours can ask
  for contacts; they get name, role and email address, and those people are
  then taken.
  The DealFrame adapter now uses the tools its docs publish, and
  `npm run dealframe:check` compares them with your key.
  `CONFIG_SCHEMA_VERSION` is 9: remove `twoForToday` from `config.json`
  before going back to an older build. See `docs/two-for-today.md`.
- **Results come back from Cardea (PANT-4785).** Cardea can post messages,
  replies, bookings, calls and judged senders to `/api/cardea/events`. Each
  is matched to its job, person or company and updates the stage, interview
  rounds, history and next step, with a link to the source. An uncertain
  match asks once, on the Issues page or through `list_cardea_questions` and
  `answer_cardea_question`. `/api/cardea/context` tells Cardea what it needs
  before it answers. Off until `cardea.inboundToken` is set; nothing on this
  path sends. `CONFIG_SCHEMA_VERSION` is 8: remove `cardea` from
  `config.json` before going back to an older build. See
  `docs/cardea-events.md`.
- **Notifications worth reading (PANT-4782).** A popup now appears only for
  something you must do or want to know now: a reply from a person, an
  interview booked, moved or cancelled, a call about to start, an application
  that needs your answer, a board that signed you out, or a source that has
  failed for a day. Everything else is one daily summary, sent only when it
  holds something. A failing source retries by itself and is reported once
  until it works again. Every issue is still on the Issues page. **Settings >
  Notifications** sets each kind to on, summary only or off, quiet hours, a
  daily maximum and the summary time. Two behaviours change without any
  setting: failures and summaries no longer pop up, and a status sync summary
  no longer reaches `notify.webhookUrl`. `CONFIG_SCHEMA_VERSION` is 11. The
  config schema is strict: before going back to an older build, remove every
  key under `notify` except `webhookUrl` from `config.json`.
- **Round type, interview date and queue time on learning gaps
  (PANT-4335).** A `gap` item from `list_learning_signals` now carries
  optional `roundType`, `interviewedAt` and `queuedAt` in its `detail`, and
  the offload preview shows them. See `docs/suada-signals.md`.
- **Unknown pay ranks on the rest of a job's fit, with a setting
  (#657, #749).** A queued job whose listing posts no pay is no longer
  ranked as if it paid nothing: its pay is left out of the score, and under
  a private floor it ranks with the jobs that clear it. The new setting
  `apply.unknownPay` picks this (`neutral`, the default) or the earlier
  ranking (`lowest`). `CONFIG_SCHEMA_VERSION` is 6.
- **Rolling back after `submitPolicy.missingInfo` or `apply.unknownPay`
  (#749).** The config schema is strict, so a build older than these keys
  refuses the whole config. Remove them from `config.json` before going
  back to such a build.
- **One Google sign-in for gigradar and the google-workspace MCP (PANT-3930,
  #490).** A Gmail mailbox's grant now asks for read mail, drafts
  (`gmail.compose`) and read calendar, plus `gmail.modify` only when receipt
  filing is on, and never `gmail.send`. Settings > Gmail shows the granted
  scopes per mailbox and a **Re-grant** button for older read-only grants.
  `npm run mcp:google-workspace` starts the google-workspace MCP on the same
  OAuth client and sign-in, limited to the same scopes. See
  `docs/gmail-oauth-setup.md`. Add `gmail.compose`, `calendar.readonly` and
  the Google Calendar API to your Google Cloud project before re-granting.

- **Search profiles (#660).** One install can run separate job searches
  for more than one person. Each profile has its own needs, rates,
  location, sources, resumes, answers, sign-ins, submit policy, daily cap,
  kill switch and store; the owner's own search stays the default and
  single-profile installs are unchanged. A new profile starts in manual
  submit mode and records what the person agreed may be sent for them.
  A public board is fetched once per scan and scored per profile.
  Sign-ins and mail tokens kept in Portunus or Pantheon are keyed by
  profile as well (the owner's keys are unchanged). Removing a profile
  deletes its data, including its Portunus entries. A dashboard action
  runs for the profile its page shows, even from a stale tab, and a
  mail sign-in is stored for the profile that started it. Every MCP tool takes an optional
  `searchProfile`; adds `list_search_profiles`, `add_search_profile`,
  `pause_search_profile`, `resume_search_profile`,
  `remove_search_profile` and `suggest_profile_matches`, a header
  switcher and a Settings section. Scheduled auto-draft, auto-submit and
  notifications still run for the owner's profile only.

- **A signed-out board is reported once (#670).** The first sign-in
  block a browser run reports on a platform asks the owner; later ones on
  the same platform return `signedOut.alreadyReported: true` without an
  owner action, `list_apply_batch` skips the platform's gigs (`signed out`)
  and `get_apply_overview` shows `signedOutSince`, until a started, filled,
  needs-answer or new `signed-in` report, or for 24 hours at most. Repeat
  blocks raise no stuck notification of their own. `docs/t3-integration.md` records
  what is still missing to fill a Portunus password into the T3 tab.

- **Refer out (#659).** Good gigs the owner passes on, or that score well
  on everything except match, can be marked "refer out" and matched to
  people in the owner's network. Each person needs a recorded yes to being
  matched and can be removed. Matches use the same five-part score from
  the person's side, with reasons. GigRadar drafts a note asking the
  employer whether they accept introductions and on what terms; nothing is
  sent, and a person's name or resume is released only after they said yes
  to that role and the employer agreed to terms. Tracks terms,
  introduction date, outcome and fee. Gigs the owner applied to are left
  out by default and never shown in the shared list. Employers that refuse
  agency or third-party submissions are marked and skipped. Contracts,
  invoicing and recruiting-licence rules are out of scope; check them
  before charging a fee. Adds 17 tools, from `list_refer_out` to
  `update_referral_outcome`, and the shared five-part combiner
  (`src/lib/matching/five-part.ts`).

- **Career interviews by voice (PANT-3926).** A voice agent plugs in as a
  `ConversationEngine` and `runCareerInterviewCall()` runs a career
  interview for one project or employer over it: GigRadar picks the gaps,
  never re-asks a confirmed fact, asks conflicting sources as a choice,
  and saves every reply as it comes, so a hang-up pauses the interview to
  resume at the same question. Extracted facts stay proposed until the
  owner confirms them. `createTextConversationEngine()` runs the same
  interview by text with no voice engine installed.

- **Guided mode (PANT-3920, #722).** Finish waiting applications one at a
  time: a panel on the page shows the company, role, what the company does,
  the pay asked, the resume and numbered steps, and highlights the control
  for the current step. Extra steps a posting asks for must be marked done
  before the submit step; sent is recorded only from a success page or a
  confirmation email; a form that refuses the owner's human check twice is
  recorded as blocked. Adds the `start_guided_session`, `get_guided_session`,
  `mark_guided_step`, `set_guided_highlight`, `report_guided_submit` and
  `finish_guided_application` MCP tools and a voice-adapter interface.

- **One history per person before any draft (#671).** `file_outreach` reads
  the person's history across every connected Gmail mailbox (sent mail and
  drafts too), people memory and what the agent read itself (`history`),
  says who spoke last, where and when, and marks the draft `incomplete`
  when a channel couldn't be read. It drafts nothing when the owner's
  message is last and unanswered, or after a returned greeting or a sales
  sequence, unless the owner asked (`ownerAsked`). Cold outreach that
  calls a job a "mandate" is flagged for a company and sender check. The
  Cardea dispatch can carry the same history per contact.

- **Board care (#661).** On by default: every account in the registry gets
  a weekday (spread evenly, at most three a day, new accounts on the
  lightest day; the owner can move, pause or skip a site), missed days
  are caught up oldest first under the same maximum, and one check per
  site covers sign-in, whether clients can see the profile (the public
  page against the editor), location, the resume on file, availability,
  roles, setup steps, images, new features, inbox and matches. Confirmed
  facts can be applied under `boardCare.fixPolicy`; everything else waits
  for approval with its exact text, and paid upgrades are left out under
  `boardCare.freeOnly`. Similar members are compared as counts only.
  The daily brief gains a `boardCare` section. MCP: `get_board_care`,
  `record_board_care_check`, `set_board_care_item_status`.
  A fix marked `approved` through the MCP tool is listed under
  `markedApproved` and never counts as the owner's approval (#751).
  **Rollback note:** a build from before board care drops the
  `boardCare` section the next time it saves the config, so
  `boardCare.enabled: false` (and any other board care setting) is lost
  and board care is on again once you return to this version. After a
  rollback, set it again (#751).

- **Offer comparison (#725).** Compares two or more job offers over four
  years with one formula, in three cases: no growth, expected growth and
  equity worth 0. Vesting follows the real schedule (cliffs, back-loaded).
  Options count only above the strike. A public grant is checked against
  the market price on the offer day. Private equity is kept apart from
  cash as "cannot be sold today". A refresh grant counts only when it is
  in writing. Every number is labelled letter, looked-up (with source and
  date) or estimate. An offer is typed in or read from a letter, and the
  owner confirms it before it counts. A look-back values an old offer at
  the real price on each vest date. Adds the `list_offers`, `save_offer`,
  `read_offer_letter`, `confirm_offer`, `get_offer_comparison`,
  `get_offer_look_back` and `delete_offer` tools.

- **Outreach approval with a passkey, through Votum (PANT-3743).** Off by
  default. With `outreachApproval` on, scheduling and assessment replies
  (also in `auto` mode) and messages agents file with `file_outreach` go out
  only after the owner approved that exact text, once. Adds
  `check_outreach`, `release_outreach`, `record_outreach_result`, a version
  of the send guard that lets one released Gmail click through
  (`guard/send_guard.py`, not installed by itself), and a Votum card that
  asks Votum instead of an environment variable. Switching it off
  keeps replies held that were put up for approval, and a setting that
  vanishes from the config stops sending. While it is on, contracts are not
  sent through DocuSeal unless the owner allows it, and older builds refuse
  the config. Update every GigRadar process
  before switching it on: see `docs/outreach-approval.md`.
  A draft needs the contact's company or a plain `null`, and the scam check
  covers company, gig, recipient and conversation, again at the release.
  Links that look like another one are refused in drafts and written out in
  mails the owner reads (#723).
  With it off, no message is sent, saved or refused differently, but some
  things do look different: the Votum card says "off" and no longer reads
  `VOTUM_API_URL` and `CONSUS_API_URL`, the four tools are listed (filing
  and releasing refuse), `approve_warm_outreach` says in its `next` text that
  the message may be sent now, and a contract is refused when the config or
  the mark can't be read.

- **GigRadar asks Sosia (so-07).** Behind the new `Config.sosia`
  setting, a staged draft's requirements are put to Sosia's `prove` and
  every answer that differs from GigRadar's own is logged in
  `sosia_differences`. The draft is unchanged; when Sosia cannot be
  asked the draft says so in `sosia.note`. Off by default.
- **Scheduling backlog triage and application approach (PANT-3577).**
  `triage_scheduling_requests` labels every open scheduling request
  `answered` (a reply, a booked round or a later stage shows it),
  `stale` (application closed, listing gone, or older than
  `staleAfterDays`, default 21) or `owes-reply`, with the reason and a
  suggested reply. It sends nothing: the suggested reply is stored in
  `scheduling_requests.triage_draft`, which the send path never reads,
  and a request triaged `stale` is no longer drafted by the scheduling
  review. `applications.approach` (`direct_outreach`, `platform_apply`,
  `referral`, `inbound`) records how an application was approached,
  apart from where it was sent: `backfill_application_approach` fills it
  from a linked referrer, the first message on the gig, owner-sent
  messages around the application and the channel label (plus an
  optional `channelMap` for the owner's own labels), and
  `set_application_approach` records the owner's word, which the
  backfill never overrides. `get_analytics_scoreboard` gains
  `attribution.byApproach` (`groupBy: "approach"`), an
  `approachCoverage` KPI, and approach diagnostics.
- **GigRadar as a page inside T3 Code.** The T3 Code desktop app
  (`t3code://app`) may now show GigRadar in a frame. There, outside links
  are handed to T3, which opens them in its own browser tab, and GigRadar
  pages stay in the frame. Nothing changes in a normal browser.
- **Workday career sites as a source (#563).** A source entry
  `{ "kind": "workday", "settings": { "host": "<tenant>.wdN.myworkdayjobs.com", "site": "<site id>" } }`
  (or host `wdN.myworkdaysite.com` with `tenant`; optional `searchText`
  and `appliedFacets`) reads the site's public job list JSON, every page.
  A refusal (401, 403, 429) or a web page served instead of the list is
  reported as needing a browser (`headless-blocked`, with the list page
  and the `import_source_snapshot` call), never as an empty board. The
  source has a page extractor, so rows a signed-in or visible browser
  reads from the list page, or the list JSON that page loaded, come in
  through the snapshot import (`npm run sources:import -- --source <id>`).
  The same needs-browser reporting applies to a custom source whose url
  is a Workday site.
- **Owner confirmation of saved answers (#535).** A new Saved answers page
  (`/answers`, linked from Settings and Apply) lists answer memory with the
  answers nobody has confirmed first, each with a one-click Confirm and an
  edit that saves and confirms. Confirm is refused if the answer changed
  after the page showed it. In a thread, the read-only
  `get_answer_confirmation` MCP tool returns the exact stored answer and
  the `/answers?topic=` link to show the owner. `remember_answer` still
  saves only unconfirmed answers, and no MCP tool can confirm one.

### Fixed

- **No hidden mail parts or encoded recipients (PANT-4066, #768).** A
  recipient with an encoded word in its address, or an encoded name that
  holds an address, is refused. The owner now sees every plain part of a
  mail, the links that only its AMP version has, and a note for every text
  part GigRadar did not read. A long site name is never cut, and a draft with
  `site:pw@other.example` or a `%` in a site without `https://` is refused.
- **A hidden character in a name no longer stops a draft (PANT-3743, #771).** Votum
  refused a request when the sender's name had one, as in some emoji. The owner
  now sees it written out, such as `[U+200D]`, so two names can't look the same.
  Addresses are never changed. Filing a draft again makes a new request when there
  is something new for the owner to know, but not when a mailbox only fails now
  and then. A joined emoji such as 👩‍💻 can be in the subject of a draft.
- **Nothing left out of an approval request without a word (PANT-3743).** A very
  long mail could push the earlier ones out of the request. Now long mails share
  the room, and the request says what is cut or not shown, from whom and from
  when. The history before a draft names its limits too.

- **No mail made to hold GigRadar up (PANT-3743, #771).** Crafted mails could
  keep GigRadar busy for minutes, in the owner's view of a mail and in the inbox
  sweep. All parts of a mail now share one limit, and a mail beyond it gets the
  note that some of its text may be missing.

- **No formatted part swallowed by the one before it (PANT-3743, #768).**
  Each formatted part of a mail is read by itself, with a parser that follows
  the HTML standard (`parse5`). A broken or very large mail gets a note, and so
  does anything that is not ordinary in a mail, such as a form or a frame,
  and any style that can show text of its own or is loaded from somewhere else.
  Descriptions of pictures that the text lacks are listed. A word, number or
  address that only the formatted version shows gives a note too. An attached
  mail no longer counts as the sender's own words. A mail with a part GigRadar did not read makes a
  draft to that person incomplete. More disguised addresses without
  `https://` are refused in drafts.

- **One recipient for every message (PANT-3743, #750).** The scam check, the
  owner's approval and the sending now read a recipient with the same code,
  and anything that isn't exactly one address is refused. Before, a sender
  with two addresses was checked on the first and answered on the last, also
  by automatic replies. A name with a comma and no quotes
  (`Doe, Jane <jane@example.com>`) no longer gets an automatic reply. Scam
  marks also find `+tag` addresses, Gmail's spellings and look-alike letters.
  With outreach approval on, drafts with more kinds of disguised links are
  refused, and the request lists every link that only a mail's formatted
  version has.

- **Small review findings (#751).** Receipt filing stops at a Gmail rate
  limit without counting an attempt against any waiting message, so
  repeated rate limits no longer leave receipts in the inbox for good. A
  board care check no longer asks the configured model for profile
  wording it throws away. `read_offer_letter` reads at most 100,000
  characters and no longer stalls on a long run of digits; the docs now
  say that the sentences carrying the figures are stored with the draft
  (the full letter is not). `list_offers` no longer creates its table,
  and `get_offer_comparison` refuses an offer listed twice.

- **Asking Sosia can no longer hold up or fail staging (PANT-3929, #720).**
  The draft is saved before Sosia is asked; GigRadar's own timer gives up on
  a slow `prove` and sends SIGKILL to its process group; a failed write of
  Sosia's answers is logged, never thrown. At most three questions run at
  once and the first failure stops new ones, keeping the answers that came
  back. The command gets only PATH, HOME, locale and temp settings, `SOSIA_*`
  and the names in the new `Config.sosia.env`, and runs as
  `prove -- <skill>`. Only skills are asked about. Every ask is recorded in
  the new `sosia_asks` table (`listSosiaAsks()`), so a Sosia that was down
  no longer looks like one that agreed. `{ enabled: false }` needs no
  command. The T3 draft screen shows the note.

- **Circleback sync survives rate limits (#489, PANT-3919).** HTTP 429 is
  waited out (`Retry-After`, else exponential backoff) with at most two
  meetings fetched at once, and meetings still refused get one more pass in
  the same run. The cursor now always moves to the newest meeting seen, a
  `full` run with failures included, instead of reading `null`; failed and
  still-processing meetings are queued and fetched by id on the next run.
  The result splits the old `skipped` count into `pending` and
  `unavailable`, and adds `retries` and `failedIds`.
- **Posting text no longer lifts a scam hold (#657).** `check_submit` kept
  the posting details an agent passed in place of the stored text, which is
  what the scam check reads. A clean description could release a job held as
  a possible scam. A held job now keeps its stored text and pay.
- **A never-scored job is scored before a submit decision (#749).** With
  `submitPolicy.missingInfo.tier: allow`, a job with no tier passed even when
  its title had a red keyword or its posted pay was under the private floor.
  `evaluateAutoFire()` and the apply loop now score such a job first, and a
  posted pay below every private floor is refused on every route (rule
  `pay-floor`), in every mode but `manual`.
- **Pay an agent gives goes through the pay check (#749).** Pay passed in
  `check_submit`'s `posting` cleared an automatic "check pay" flag without
  being checked; it is now checked like a scanned figure. A minimum above
  the maximum is refused.
- **A scam hold from missing details holds for a job that is not stored
  (#749).** `check_submit` judged a transient job with the agent's text and
  pay, which could lift a hold. A held job, stored or not, is judged on its
  own text and pay; only its engagement type and location are used, and on
  a stored job saved.
- **`blocking` names missing information no setting can allow (#749).** In
  `graduated` mode (which always needs a tier) and for a draft a submit
  adapter needs, the refused job came back with an empty `blocking` list.
- **Braintrust history view no longer closes open applications (#664).**
  With "Show closed applications" on (`?history=1`) Braintrust lists open
  and closed applications together, and the tracker labelled every row on
  that page closed. A row is now closed only when its own card shows a
  closed state (Closed, Job filled, Withdrawn, Rejected, or On hold with
  "not accepting applications", which maps to expired); other cards keep
  their open label or Applied, which never moves a stage. Plain On hold is
  an event. The card's company name is read even when it is not marked up.

- **Board health counts held gigs apart from unworked ones (#565).** A
  board with gigs held on purpose (an employer cap or slot, a date hold, the
  owner's own company hold) read as not fully worked with no reason. Each
  board now reports `counts` of unworked, held and done coverage gigs and
  lists the held ones with their reason and release date; held gigs never
  keep a board from `fullyWorked`, so a board whose only open gigs are held
  is green with "N held, next release <date>" in its cause.
- **A recorded submission closes the gig's apply-queue rows (#596).**
  `record_application`, and an "application received" mail import, finish
  every open queue row for that gig, on any platform, as submitted. The
  note gives the submission time and the evidence (the confirmation, or
  `mail:<id>`). A row a lane is running is left to that lane. Before each
  claim, parked rows behind an application recorded earlier are closed the
  same way. `get_apply_overview` never lists a gig with a recorded
  application under `awaitingSend`.
- **`list_application_due` returns a short page (#593).** It returns
  `{items, nextCursor, total, omitted}`: 25 rows by default (`limit` up to
  100, `cursor` for the next page), cut short to stay under 40K characters.
  `waiting` rows are left out unless `includeWaiting` is set. An assessment
  invite read from mail with no gig is linked to the one open application
  its sender domain, company and role name (`matchedBy`); one linked to none
  carries its `sender` and `subject`. An assessment whose deadline passed,
  or with no deadline and older than
  `applicationDue.assessmentExpireAfterDays` (default 14, zero keeps
  them), is expired and left out unless `includeExpired` is set.
- **`record_application` without a gig key files under the real board
  (#564).** It matches a stored gig by URL, then the one stored gig with
  the same company and role and no application yet, before creating one;
  a new gig takes the configured source its board or ATS URL's host maps
  to, and `import` only when none does, so board counts, board health, the
  platform chart and dedupe see it. The reply's `gigMatch` says which gig
  it matched or created and why. `check_submit` resolves a URL the same
  way.
- **`list_accounts` and `update_account` answer short (#557).** By
  default `list_accounts` returns one row per account (id, platform,
  sign-in method, overall health), invalid entries and missing-account
  offers by platform, instead of the whole registry with every platform
  descriptor (over 100K characters). Pass `id` for one account's entry,
  health signals, program states and platform descriptor, or
  `detail: true` for everything. `update_account` returns only the entry it
  wrote, or `{id, removed}`. Workday is one entry whose `tenants` lists
  every employer tenant; a second Workday entry is refused with the id to
  extend.
- **Ladders gigs carry a description and the employer's apply link
  (#542).** A Ladders scan reads each new listing's job page in the
  signed-in session (at most 15 a scan, `settings.descriptionDetails`) and
  stores its description and the employer's own application link
  (`applyUrl`, unwrapped from Ladders' redirect). A card's own description
  is kept when the feed shows one. A listing with neither is marked
  title-only (`raw.ladders.description`). A job URL that lands on a
  paid-upgrade offer marks the gig `paywalled`; the offer is never stored
  as the application route.
- **Himalayas gigs carry the employer's own application link (#541).**
  An `applicationLink` off Himalayas (an ATS or the employer's careers
  page), or an ATS link in the description, becomes the gig's apply link,
  and Greenhouse, Lever, Workable, Ashby, Rippling, Breezy and
  SmartRecruiters are named as the apply platform. A listing with no such
  link says no direct link was found. Himalayas pages sit behind a
  verification check, so they are never read headless: they are marked
  for the visible-browser path, and research reads the employer's page
  instead.
- **MCP App links open in a T3 side tab, never the system browser (#495).**
  "Open job page" in Gig detail and Draft review and the Weekly review links
  no longer call `app.openLink`, which in T3 desktop opened the desktop
  browser outside the signed-in T3 tab. They ask the agent, through a chat
  message built from ids only (gig key, episode id, reason, platform id, or
  a review week and item ref, never a URL, title, company or page text), to
  open the page in a T3 side tab. With no agent session the app says to
  start it and press again.
- **`npm run sources:import` uses the dashboard's data directory (#534).**
  On a systemd install the CLI reads `XDG_DATA_HOME`, `XDG_CONFIG_HOME`
  and `GIGRADAR_DB_PATH` from the `service.env` that the dashboard and MCP
  server start with, then resolves the store with the same
  `getDefaultDataDir()`. It no longer falls back to
  `~/.local/share/gigradar` unless those variables are exported by hand.
  If any of the three is already set in the shell, none is read from the
  file, and values that are not absolute paths are not used.
- **The apply overview lists stuck applications (#536).** The needs-a-human
  list in `get_apply_overview` and on `/apply` is built from the stuck
  detector plus every gig an open question holds, so it no longer reads
  empty while an application waits on a check or an answer. The overview,
  `open_today` and `get_source_health` each return the same `stuckCount`
  for the same moment.
- **`record_application` keeps late evidence and date-only days (#501).**
  Recording a gig again fills a confirmation, resume, answers or cover
  letter nobody had and never replaces a known one. A date-only
  `submittedAt` (`record_application`, `import_applications`) is stored at
  the start of that day in `profile.timezone` with the new
  `submitted_precision = 'day'`, instead of 00:00Z (the previous local day
  west of UTC); a later instant on the same local day upgrades it. The
  daily cap counts a day-precision application whenever its local day
  overlaps the trailing 24 hours.
- **`list_inbox_mail` links outcomes to their gig and stops mislabelling
  newsletters (#556).** A mail outcome is linked by a link in the message to
  the gig's listing or application URL first, then by the company and role
  it names when the sender is the listing's or application's host, the
  employer's own domain or an applicant tracking system. Each outcome says
  `match: "matched"` or `"unmatched"`. Mail with a `List-Unsubscribe`
  header, from a newsletter service or a newsletter address is never
  labelled interview or assessment, and an application receipt that only
  says an interview may follow is labelled `receipt`, not interview.
- **Axial Search gigs carry a company (#533).** The source reads the
  employer from a stored listing's detail page (JobPosting
  `hiringOrganization`) when it names someone other than Axial Search,
  at most 15 pages a scan. A listing that names no employer is stored as
  "Undisclosed client (via Axial Search)" instead of an empty company, so
  per-employer caps, dedupe and the platform chart see it.
- **FractionalFinders reads every results page (#530).** The source
  follows the board's Next Page link until the last page and stops on an
  empty or repeated page, instead of reading page 1 only (8 of about 54
  listings). If a later page fails, the gigs already read are kept and the
  run is marked incomplete.
- **`check_submit` duplicates, policy vs fit, and dry run (#475).** The
  prior-application check also matches a reworded title at the same
  employer within 90 days ("Senior Software Engineer, Platform" and
  "Senior Platform Engineer"), a gig with no company under the employer its
  apply URL names, and URLs linked as one job with `aliasUrls` on
  `check_submit` or `record_application` (a recruiter's LinkedIn repost and
  the marketplace page; `unlink_job_urls` removes a wrong link). An
  employer is read from a URL only when it names one (an ATS board, a
  hosted-ATS subdomain, a `careers.` host), never from a job board's host,
  and is never stored on the gig. `check_submit` returns separate `policy`
  and `fit` verdicts, and `dryRun` is always the saved policy's.
- **Tailoring and drafts on thin or teaching listings (PANT-3062).** The
  sentence splitter no longer cuts at "C#/.NET" or at Asst./Assoc./Adj./
  Dept./Mgr., so true resume lines are not flagged unsourced and the
  tailored resume is not `blocked`. `tailor_resume` and the apply loop
  send the resume the owner's rules pick (status `fallback`) when the
  listing has no description or nothing in it the career graph backs,
  instead of a skeleton. A resume rule can name `"roleFamily":
  "teaching"` to map faculty, adjunct, lecturer and instructor listings
  to a resume. Drafts for thin listings stay short and about the role.
  `npm run eval:apply` covers these as `thin-listing` evals.
- **Calendar holds from newsletters and past dates (#464).** Automated
  senders and list mail no longer become calendar placeholders. A proposed
  hold whose time is over is not listed as active and is never the "Next
  call"; confirmed interviews and holds come before proposed ones. The
  Today strip and the MCP tool `dismiss_stale_calendar_placeholders`
  dismiss all stale holds at once.
- **One count of today's applications (#463).** `/`, `/apply`, `/applied`
  and `get_apply_tally` count each gig once across `applications` and
  `apply_attempts`, by UTC day.
- **Gmail reads that timed out (#463).** Mail sweeps and digest scans read
  since the last complete read (3 to 30 days), a few emails at a time, keep
  what they read when time runs out, and read older history only with the
  time a scan has left over.

### Changed

- **New installs start with sending off (PANT-5048).** The first save of a
  config writes `submitPolicy.default: "manual"`, and with no config yet
  the Today strip, settings and `get_submit_policy` show `manual` instead
  of `graduated`. Existing configs without a `submitPolicy` are not
  rewritten and behave as before (`graduated`, the `autoFire` rules decide).

- **The README starts with what GigRadar does for you.** It covers full-time, contract and fractional work, shows
  a listing being checked (made-up data), names the repost links and scam checks, puts the source install
  before the older Mac download, and explains what you need to bring. New issue templates for bugs and ideas.
- **GigRadar opens at `http://gigradar.localhost`, and the system picks the
  port (PANT-4783).** It follows the shared local-names contract, so it no
  longer needs port 3000 or 3917. The direct address
  (`http://127.0.0.1:<port>`) still works and is printed at start. An existing
  install moves by itself: its old port redirects for 30 days, and a Google
  "Web application" client keeps its registered sign-in address. To keep a
  fixed port set `GIGRADAR_PORT`. Requests with any other Host now get `421`,
  and listening on the network (`-H 0.0.0.0`) is gone. See "The local
  address" in `docs/ARCHITECTURE.md`.
- **Local app UI overhaul (Ariadne 3-pass + 30-persona panel).** Today leads
  with an at-a-glance strip (needs you, ready to send, open gigs, settings)
  and keeps only sending safety (kill switch, submit policy, auto-send rules),
  collapsed to a one-line summary of mode, daily cap and kill switch (open
  by default while the kill switch is on). The stale-process warning is now
  a one-line banner that expands to the restart steps.
  Sources, logins, the LLM key and Gmail moved to a real Settings page, and
  the Gmail OAuth callback now lands on `/settings#mail`. Repeated issues
  (for example several "Source fetch failed") collapse into one group with a
  two-step "Resolve all", and every Retry/Resolve/Capture button names its
  source. Pipeline gets a sub-nav (In conversation, Apply queue, Sent) and
  stacked cards on phones; `/pipeline?tab=apply` redirects to `/apply`.
  Engagements has a real empty state. Hard-coded Tailwind colours were
  replaced with theme tokens, every theme's muted text and accent meet WCAG
  AA, and Settings links the less-used tools (/content, /profile-assist,
  /evals).
- **Motion and keyboard.** Routes enter with a short rise, buttons have a
  spring press, and `g` then a letter
  jumps between pages (`?` lists the shortcuts, `/` focuses a page's filter).
  All motion is off under `prefers-reduced-motion`.
- **Faster pages.** Session readiness checks (one Portunus-backed source took
  3.6s per render) are cached for 60s and refreshed in the background, and
  the Profile career tree loads branches on demand (31 MB / 6.5s down to
  about 400 KB / 0.5s on a 2,875-node graph).
- **GitHub Pages showcase rebuilt** in the Signal Deck brand: live radar
  hero, eight-module feature tabs, a How it works diagram, a 60-second
  quickstart for source, Claude Code, Claude Desktop and T3, light and dark
  themes, and reduced-motion-safe motion. Fonts are self-hosted.

- **Conservative submit-policy defaults (PANT-1879).** The submit daily cap
  defaults to 3 for `auto` and `on-approval` when unset, and each override
  can set its own `dailyCap`. An agent can turn the kill switch on but never
  off; clearing it is owner-only, from the dashboard, and the config records
  who set it and when. A tier-scoped `auto` override still needs the tier in
  `autoTiers`.
- **Rich tailored resumes (PANT-2816, #453).** `tailorResume` puts the
  bullets of the stored resume the resume rules pick first under each
  employer (cited `resume:<id>`). It strips README blockquote markers and
  Markdown, and drops casual asides. It never prints an employer or project
  with no bullets, and keeps only projects whose evidence names two or
  more of the listing's requirements. A career title that fits the listing
  replaces the configured headline unless `applyProfile.headlineMode` is
  `"static"`. A resume whose recent employers carry too few
  accomplishments is stored `sparse`, and the apply loop sends the stored
  resume instead.

### Added

- **Eightfold apply driver (#543).** Careers sites on Eightfold
  (`*.eightfold.ai/careers` and employer domains that load Eightfold's app)
  are filled by the apply engine. The prefilled resume is replaced with the
  chosen one, and the replacement must show on the page before the run goes
  on. The candidate-privacy dialog that holds a new upload is accepted only
  when it is the standard notice, and recorded as a consent; any other
  dialog is needs-human. An upload left held (the dialog never appeared in
  a hidden tab) now fails the run instead of stalling it. Success is only
  Eightfold's own confirmation. `npm run eval:apply` has an `eightfold`
  case. The notice wording and page markup are not yet checked against a
  live site.
- **Ledger rows missing from the store (#537).** `import_applications`
  takes `dryRun` and reports every row as matched (an application on
  record by URL, then by company and role within 45 days) or missing;
  `npm run apply:import-log -- <file> --dry-run` lists the missing rows by
  line. A non-dry run records only the missing rows, with their original
  date and `import` as where they were learned, so applications a bulk run
  wrote to a ledger file reach stats, dedupe and follow-ups. A
  near-duplicate of a recorded application is never recorded twice. The
  tool now returns `{ dryRun, matched, missing, recorded, rows }`.
- **Platform limits seen in the browser are recorded (PANT-3120, #520).**
  `record_platform_limit` stores a limit a platform states (per day, week
  or month) with the notice's exact text, and `report_browser_apply`
  stores a hit when a `rate-limited` report carries `noticeText` (with
  optional `limit`, `window`, `resetAt`). Out-of-bounds values, resets and
  hits with no recent attempt are kept as `rejected` and raise a warning
  issue; rows expire after 30 days or at their reset, and
  `clear_platform_limit` clears one with a reason. `get_apply_overview`
  shows the latest per platform under `limits`. Nothing enforces these
  yet: the caps and the rate-limited hold are unchanged.
- **Survey-tool application forms: Fillout, Typeform and Tally
  (PANT-3128).** Apply drivers that read each screen's questions
  (verbatim label, kind, required flag, options, custom choice widgets),
  walk the form with its own Next button (never Skip), wait for the upload
  widget to show the file as uploaded (a stuck upload becomes
  `needs-human` after `uploadWait.timeoutMs`) and count only the form's
  thank-you screen as submitted. `npm run eval:apply` gains `fillout`,
  `typeform`, `typeform-unanswered` and `tally` cases. Fixtures and eval
  pages are captured from each tool's own public template forms. A label
  repeated on one screen (a reference's "Full Name") is never filled from
  the applicant's profile.

- **BambooHR apply driver (#529).** `*.bamboohr.com/careers/<id>` pages
  are filled by the apply engine. BambooHR's custom single-select fields
  are opened and the option is clicked by its visible text (several only
  where the field allows several), so a form no longer ends up with every
  option or none chosen. A reCAPTCHA on submit is reported as needs-human
  with the page left open for the owner, never retried headless. Success
  is only BambooHR's own confirmation. `npm run eval:apply` has a
  `bamboohr` case.
- **Workday career sites as a source (#463).** A custom source whose URL is
  a `myworkdayjobs.com` site is read from its public JSON endpoint, with no
  browser, sign-in or LLM credential.
- **`apply.tailorResumePerApplication` (#463).** Tailors a resume for each
  application, with a toggle on `/apply` and a per-run choice in
  `t3_apply_start`. The stored resume is sent when a tailored one is not
  ready.
- **Non-blocking Scam Alert, Counterparty Verification & Visual Warning System (PANT-2895).**
  Added `src/lib/forensics/counterparty-vet.ts` with deterministic ledger
  cross-matching, 7-day SQLite-cached RDAP domain age & registrant country
  checks, link/template mismatch and virtual-bank-address detection, and
  inbound outreach heuristics (consumer-email executive pitches, coaching
  JD-bait, multi-sender blast rings, 5.1.1 bounces). Wired advisory warnings
  into the public research gate, inbox sweeps, `check_submit`,
  `get_daily_brief`, `list_gigs`, `get_gig`, `get_research_dossier`, and the
  dashboard/MCP Apps UI, plus `verify_counterparty` and
  `set_scam_alert_disposition` MCP tools and `config.scamAlerts` (default
  `mode: "warn"`, never blocking unless explicitly opted in).
- **Best-fit role locking for capped employers (#434).** An employer's
  remaining application slots go to its best-fitting open roles (match,
  tier, pay against siblings). The rest are waitlisted, not dropped, and the
  best one is promoted when a locked role closes or is ignored.
  `apply.companySlots` sets the holdback window, reserved best-fit slots,
  the fit that releases a reserve at once, and an optional open-application
  budget for uncapped employers. The queue claim, `graduated`/`auto`
  auto-fire and auto-draft skip waitlisted roles; the daily brief notes
  "+N waitlisted siblings at <Company>". New MCP tools:
  `get_company_slot_plan` (read-only) and `lock_company_roles`.
- **Historical application import and cohorts (PANT-2811, #442).**
  `import_application_history` (and `npm run history:import`) imports a
  LinkedIn data export's `Job Applications.csv` and the receipts and
  rejections in the owner's Gmail mailboxes. Noise such as insurance,
  loans, surveys and welcome mail is skipped. Rows are deduped by job URL,
  or by company and role within 45 days. A row that is already recorded is
  only enriched: a missing resume, answers, URL or `sent_from` is filled
  in, a rejection-only row gets its real date, and a later rejection moves
  an open application to `rejected`. Re-runs add nothing, and a dry run
  writes nothing. The owner adds mail senders and noise patterns in
  `historyImport` in config.json. Estimated volume
  that has no per-application record goes to `application_cohorts`
  (`list_application_cohorts`) and never into `applications`.

- **Adaptive voice and text career interview (PANT-2179).** An interview
  started without a topic runs chapter by chapter, paced to the owner's
  career depth (`early_career`, `mid_career`, `staff_exec`, detected from
  the graph or chosen). Early career covers coursework, capstone,
  internships and concepts. Senior careers sweep each era, then the
  flagship, tradeoffs, leadership, incidents, transfers and boundaries.
  Questions go to the highest-value gap first: ambiguous claims, missing
  numbers, unlinked transferable skills, stale skills. Extracted facts are
  staged as `proposed` (provenance `interview:<session_id>`) until the
  owner confirms them, one by one or all at once
  (`confirm_interview_proposals`, or `decisions` on continue and
  complete). Voice transcripts, pushed to talk or pasted from a memo, are
  cleaned, and "keep going", "skip chapter" and "wrap up" work as spoken
  or explicit controls. The web page is `/profile/interview`; it asks
  what an answer to a chapter's opening question was about, so an empty
  graph fills from the page too.

- **A dedicated memory instance for gigradar (PANT-2177, #400).**
  `npm run memory:start` runs gigradar's own Mnemosyne (home
  `<data dir>/mnemosyne`, collection prefix `gigradar_`, port 8488);
  `plugins/memory-http` finds it through `<home>/instance.json`, follows a
  restart on another port, sends Bearer tokens (`token`, `writeToken`),
  refuses ports 8477 and 3000, and falls back to the local store when the
  instance is stopped. `get_memory_status` and `get_corpus_status` report
  the endpoint, home and vector mode. `sync_memory` / `npm run memory:sync`
  backfill people, content and owner-confirmed career nodes once; a re-run
  sends only changes.

- **Experience Graph v2 (PANT-2178, #400).** The career knowledge graph
  moves into its own module (`src/lib/experience-graph/`) that takes its
  database by injection and imports nothing from the scrapers, the apply
  loop or the ATS adapters (a test walks the import graph). New node kinds
  (education, coursework, concept, methodology, certification, milestone)
  and relations (prerequisite_of, transfers_to with an ESCO/O*NET bridge,
  practiced_in, learned_in, evidenced_by). Nodes and edges are
  bi-temporal (valid time and record time, invalidate and supersede
  instead of delete) and carry a fluency tier, last practice date,
  confidence and confirmation state; freshness is an FSRS-style score
  computed on read. The existing MCP career graph tools take and show the
  new fields. An existing store is migrated in place, keeping every row
  and id.

- **Warm leads and relationship-calibrated outreach (#391).** GigRadar
  finds the hiring team and 1st/2nd-degree connections behind open
  applications (`detect_warm_leads`, `record_network_connection`, which
  never duplicates a person), asks the owner how they know each one and
  how warm it is (`set_relationship_context`), and suggests a referral ask,
  a hiring-team note, a soft reconnect or a short 2nd-degree connect note
  to match (`suggest_warm_outreach`). Nothing is sent: the owner approves
  one exact message (`approve_warm_outreach`), and a recorded send lands on
  the person's timeline with a networking follow-up.

- **GigRadar in T3's browser and as a T3 plugin (PANT-2014).** The apply
  engine can fill a queued application in the T3 thread's preview browser,
  in a background tab that is shown only for a CAPTCHA, sign-in or code,
  or for the owner's review when the submit policy holds a filled form
  (`t3_apply_start`, `t3_apply_step`). Relayed page chunks are
  hash-checked, and scripts and styles are left out of what is relayed. `npm run t3:install` registers the
  MCP server, its apps and knowledge graph tools in T3's settings for every
  agent T3 runs, with one data directory and no OS notifications. Retiring
  the standalone shells waits for a live T3 check.

- **Tailored resumes from the career graph (PANT-2013).** `tailor_resume`
  writes a resume for one gig from the graph: the projects, roles, stack
  versions, outcomes, live deployments and confirmed transferable
  experience that back the listing, as an ATS-readable PDF and Markdown.
  There is no model call. Every line cites the graph facts it is built
  from and passes the grounding review; one that does not is stored as
  blocked and is never sent. The applications ledger records which
  tailored resume was sent (`resumeUsed: "tailored:<id>"`). New tools:
  `tailor_resume`, `get_tailored_resume`, `get_tailored_resume_check` and
  `attach_tailored_resume`.

- **Deep corpus crawl for the career knowledge graph (PANT-2018).**
  `npm run graph:ingest` takes several new flags: `--corpus <dir>`
  reads md, txt, pdf, docx, html, json and yaml recursively, `--feed`
  takes RSS/Atom, and `--repos-root <dir>` reads every repo under a
  parent folder (READMEs, docs, ADRs, manifests and git timelines,
  filtered by `--author-email`). Every LinkedIn export CSV is parsed.
  A corpus's `ground-truth-rules/` folder becomes owner rules that a
  re-crawl never overwrites, and its `MANIFEST.json` lists public URLs.
  Extraction is deterministic first, and a provider or quota failure
  now names its reason. A source registry makes re-runs incremental,
  and a gap map rates every node `verified_deep`, `crawled_thin`,
  `inferred_needs_confirmation` or `unknown`. The new
  `npm run graph:status` and the read-only MCP tools
  `get_corpus_status` and `get_knowledge_gaps` report both.

### Removed

- **The dashboard is now one local page; everything else is in T3.**
  `/` is a minimal fallback page that runs offline: Needs you (issues,
  the verification co-pilot, Retry source), Connections (Capture login,
  Google, sources), Automation (auto-fire rules, the kill switch and the
  apply profile), the LLM key form, Gmail, approved drafts with Copy and
  Mark submitted, and a read-only list of open green and yellow gigs.
  Every gig and draft carries an **Open in T3** link. Removed: `/gigs`,
  `/today`, the per-group pages, `/metrics`, `/drafts`, `/issues`,
  `/setup` and every `/config` route, with the Profile, Groups, Needs,
  Role area, Schedule, Appearance, resume-rule, match-quality,
  rank-bucket and accounts forms. Use the MCP tools from a T3 thread for
  those (`docs/t3-integration.md` lists which tool replaces which view),
  or edit `config.json`. Old bookmarks to the removed pages return 404.
  `/pipeline`, the interview workspace, `/apply`, `/applied`, `/content`,
  `/evals`, `/profile` and `/profile-assist` are unchanged (PANT-1559,
  slice 2).

- **The in-app chat is gone; talk to GigRadar from a T3 Code thread.**
  `/chat`, the hover "Ask about this" panel and `src/lib/chat/` are
  removed (PANT-1559, slice 1 of the UI trim in `docs/t3-integration.md`).
  Gig rows on the dashboard, Today and All Gigs, draft cards and Config
  source rows now carry an **Open in T3** link that opens a prefilled T3
  draft about that item. The link never sends anything on its own. The
  "auto-approve chat config edits" checkbox went with the chat; the
  `chatAutoApproveConfigEdits` config key is still read so old configs
  keep loading.

### Fixed

- **Today crashed in production** ("Only plain objects… null prototypes"):
  the mailbox applications-by-sender rows are now plain objects.
- **A failed server action no longer dead-ends** on the global error page;
  an in-shell error boundary keeps the nav and offers Try again.
- **Wrong daily-cap fallback** of 8 on Settings and in the status strip; it
  now uses the real default of 3.

- **Tailored resumes are clean and role-aligned, and the apply loop can
  send them (PANT-2813, #444).** The sentence splitter no longer cuts
  "Sr. Architect" or ".NET". A hygiene gate keeps raw CSV export rows,
  questions, owner notes and negative disclaimers off the resume and
  blocks one that still holds them. The headline follows the listing's
  role family from verified career titles. `applyProfile.tailoring`
  (opt-in) makes the apply loop upload a ready tailored resume, falling
  back to the stored choice, and record `resume_used`, the channel and
  `tailored_resume_id`. LinkedIn signed-in feed gigs keep their full
  description (`settings.descriptionDetails`, default 25 per scan), and a
  rescan without a description no longer erases the stored one.

- **Legacy `answers_used` rows no longer crash reads (PANT-2178).** An
  application whose `answers_used` is not JSON (an older `key=value`
  format, or a truncated write) is parsed defensively instead of throwing,
  so `listApplications`, `search_people` and `remember_person` keep
  working. Text that cannot be read is kept under `(unparsed)`.

- **Answering "No" no longer adds the skill to your experience.** An
  answer from the needs-answer inbox was written into the career graph
  as direct experience whatever it said, so a "No" about a tool you only
  had related experience in made drafts list it as yours, and the same
  question was asked again forever. Answers now carry a stance: only an
  answer that affirms the experience counts as direct; a "No" or an
  answer framed around related work is kept but leaves the requirement
  transferable or unknown, and your answer is used from then on. An
  industry the graph had no node for (healthcare, say) gets one, so your
  answer is kept. A hedged answer ("a little", "only read the docs") or
  one that names the related tool instead ("Just Kafka" about Pulsar)
  no longer counts as a yes either, and neither does an answer that only
  starts like one ("I have zero Pulsar experience", "I have heard of
  it", a bare "3"). Only a plain yes, a duration, or "I have used/led/ran
  it" counts; anything else is asked about again rather than guessed
  (PANT-2012).

- **Search keywords survive a round trip through the MCP server.**
  `get_config` masked `keywords` and `redKeywords` as if they were
  secrets, so saving the view back wrote "[redacted]" into your criteria.

- **Your pay floor stays private.** The floor in `applicationTerms` was
  being sent to the model as a "minimum acceptable rate", so a draft could
  state it. It is now only a filter: it decides whether a gig is drafted
  at all, is never sent to the model by draft generation, is not in the
  error for a skipped gig, and is masked in `get_config`. Only a posted
  maximum counts as a ceiling. A gig below the floor is skipped quietly by
  the scheduler instead of raising an "Auto-draft failed" issue. Drafts quote the top of the posted range, else your ask; a new
  optional `annualAsk` covers full-time roles with no posted range.

### Added

- **Drafts and the apply engine read the career knowledge graph.** For
  each requirement a listing or question names, drafting now sees your
  verified direct experience, the transferable experience you confirmed,
  and what the graph does not know, as three separate lists. A question
  about an adjacent domain or tool is answered around your transferable
  work instead of "I have no X experience"; an unknown is never claimed
  or stated as a lack. A saved "No" the graph contradicts is no longer
  sent: the question is asked again, with the graph's evidence shown
  beside it, and your answer goes straight back into the graph.
  `npm run eval:apply` adds cross-knowledge framing and false-negative
  evals (PANT-2012).

- **Heimdall multi-lane routing for harness LLM calls (PANT-2020).** Set
  `HEIMDALL_URL` and harness calls run on Heimdall's Claude subscription
  lanes, using each lane's token as `CLAUDE_CODE_OAUTH_TOKEN`. A capped,
  rate-limited or out-of-credit lane is reported to Heimdall, the Claude
  rotation advances, and the call moves to the next account. When every
  account is capped, it falls back to API-key lanes
  (`HEIMDALL_FALLBACK_PROVIDERS`, default `gemini,anthropic,openai`).
  Errors now carry the provider's own text, never just a count. Nothing
  changes when `HEIMDALL_URL` is unset.

- **Live career interview.** `npm run graph:interview` and six new MCP
  tools hold a real conversation about your work instead of a fixed
  checklist. Each interview opens with what the graph already knows
  about the topic, asks about its thin spots (no numbers, unconfirmed
  crawled facts, no version timeline), and follows up on your answer:
  a number, why you chose something, what else you considered, what
  broke. Every answer is saved to the graph as you give it, each turn
  shows what was saved, and you can take back the last one. Interviews
  can be paused, resumed, or switched to another topic, and topics are
  suggested from the graph's gaps and from draft sentences flagged as
  unbacked. New tools: `suggest_interview_topics`,
  `start_career_interview`, `continue_career_interview`,
  `switch_career_interview_topic`, `list_career_interviews` and
  `complete_career_interview` (PANT-2019).

- **Career knowledge graph.** Every career source now lands in one graph
  in `gigs.db`: projects, employers, roles, clients, skills with a
  version timeline, domains, deployments and outcomes, linked by typed
  edges. Every node, edge and version carries its evidence. Build it with
  `npm run graph:ingest -- --repo <path>`, which reads the imported career
  tree, local git repos (README, manifests, live links) and your
  confirmed answers. `npm run graph:interview` walks it project by project
  for architecture, scale, decisions, outcomes and links. New MCP tools:
  `get_career_graph`, `search_career_graph`, `get_knowledge_assessment`,
  `propose_cross_knowledge`, `get_deep_dive_questions`,
  `ingest_career_graph`, `upsert_career_node`, `link_career_nodes` and
  `record_deep_dive_answer`. A requirement the graph knows nothing about
  is reported as `unknown`, never as a gap. Transferable experience
  (`cross_knowledge`) is saved only with your rationale (PANT-2011).

- **`list_inbox_mail` MCP tool.** Lists the mail outcomes and recruiter
  leads the Today page used to show, without the mail link or mailbox
  address (PANT-1559).

- **T3 Code project settings and a `gigradar` skill.** The repo's
  `t3.json` gives T3 Code four project actions: Setup (`npm ci`, run when
  a worktree is created), Local page (`npm run dev`, previewed on
  `127.0.0.1:3000`), Test and Typecheck. The `gigradar` skill tells an
  agent in a T3 thread how to run the day-to-day loop through the MCP
  server and which steps need the local page. See `docs/mcp-setup.md`.
- **Set up GigRadar from a T3 thread.** The new `gigradar-setup` skill
  asks for your profile and criteria (attach a resume or LinkedIn PDF to
  an answer), shows what would change and saves only what you approve.
  New MCP tools: `propose_config_edit` (dry run of `save_config_section`),
  `ingest_resume`, `remove_resume`, `add_source` and
  `set_source_enabled`; `list_sources` now shows each source's settings.
  Saving the config now refuses a raw secret in a secret field (it must
  be an `env:VAR_NAME` reference), from any surface.
- **One weekly review of every account.** Set `weeklyReview` (day, time,
  optional browser endpoint). Once a week the scheduler captures each
  account's profile and platform pages through an attached browser, or
  raises one needs-human item listing every page and its import call. The
  dated review lists what is new, what disagrees, and ranked suggestions
  with a link, proposed text and prep. Suggestions appear on Today and the
  due list as open, done or dismissed, and are not raised again unless the
  page changes. It also lists improvement ideas for gigradar itself. Works
  without an LLM key. See `get_weekly_review`, the MCP App view and the
  dashboard history.
- **Long-tail boards on free tiers.** New read-only sources:
  - Remotive, Himalayas and We Work Remotely, read from their public
    feeds;
  - Lensa, Jooble, SimplyHired and Hiring Cafe, read through the browser
    from public pages or your free account.

  Each listing resolves to the employer's ATS link where the board shows
  one, and feeds the cross-board dedupe, so a repost never gets a second
  application.

  gigradar never subscribes, starts a trial or clicks an upsell. A listing
  that needs payment is marked `paywalled`, and auto-fire refuses it
  unless the employer's own link is known. Turn a board off with
  `enabled: false`.
- **Aggregator boards with their own matching: TalentHop and Jobgether.**
  New browser-session sources read the signed-in matches page: title,
  employer, pay, remote/location, the board's match score and the employer
  ATS link. The board's score is stored on the gig and shown beside
  gigradar's own score; it never affects the gate. A board gig merges with
  the same ATS job from other sources and is queued at the ATS URL, so it
  is applied to through that ATS's driver. `npm run sources:board-check`
  and the `check_board_setup` MCP tool report a missing resume, board
  preferences that differ from your config (roles, pay floor, work mode,
  seniority, schedule, location) and match scores that look unconfigured,
  listing the exact settings to change. Not yet verified against the live
  sites.
- **Your rules decide which assessments are worth taking.** Set
  `assessmentPolicy` (maximum length, accepted kinds, exceptions for
  research roles, roles using the tested skills, pay thresholds, interest
  tags and named companies, and weekday-only windows). Every assessment
  invite, from any connected mailbox, board thread or ATS page, is
  classified (platform, time cap, sections, one sitting, skip rules,
  anti-cheat, deadline, whether anyone has spoken with you yet) and gets
  take, decline or ask with reasons, on Today and the due list before the
  deadline. A decline comes with a short drafted reply offering a
  walkthrough, a system-design conversation or a paid trial, or asking for
  a weekday window; it is sent only under your reply approval policy.
  Company memory notes who screens with algorithm quizzes and at which
  step, and metrics count assessments by kind and verdict. New MCP tool
  `set_application_stage` records a withdrawal or declined assessment
  after the fact.

- **One application per job, whatever channel.** `check_submit` (given a
  `url`) and `npm run apply:check <url>` resolve a LinkedIn post or repost,
  a board listing or out-link, or the employer's ATS page to the ATS job
  and report an earlier application to the same job (any age) or to the
  same employer and title within 90 days, including tracker rows and
  imported logs (`npm run apply:import-log`). Applications now store
  `ats_url` and `board_url`; the apply loop re-checks the URL a form
  landed on, `attemptSubmit()` refuses a second submit to the same job
  under another gig, and the browser apply skill checks before opening a
  form and records right after submit (#367).

- **The right resume for each role, checked before anything is sent.**
  In Config, under Resumes, you can now list rules ("titles matching `vp|director`
  use the leadership resume", "listings mentioning LLM use the AI
  resume") and a default. Every gig and email lead shows the resume
  chosen for it and why, and the draft review page lets you pick a
  different one. When gigradar applies, it uploads or selects that
  resume and stops without submitting if the site's review step shows
  any other file, such as the resume LinkedIn used last time. With
  several resumes and no rule, default or pick, it asks you instead of
  guessing. Agents can edit the rules with the MCP tool
  `save_resume_rules`.
  Breaking for private submit adapters: `SubmitAdapter.submit()` is
  replaced by `prepare()`, which stops on the review screen and returns
  `{ readResumeFileName, submit }`.

- **Your whole career, with a source for every line.** Point
  `npm run profile:ingest` at a folder of resumes, bios, a LinkedIn export
  and your site, and gigradar builds a tree of employers, dated roles,
  clients, projects and skills. Every entry shows the file and passage it
  came from; an old and a current resume merge into one employer; dates
  that disagree are shown side by side. A file that cannot be read is
  listed and skipped, and a second run over unchanged files makes no model
  calls. Where the documents are wrong, state the fact once (through the
  `save_profile_rule` MCP tool): your rule always wins, survives
  re-imports, and is shown beside what it replaced. See it under **Career
  profile**; drafts read the matching branch and pick the resume it came
  from.

- **File application receipts under a label.** Each mailbox on the
  **Mail** page has a new switch, off by default: gigradar moves automatic
  "application received" mail for your recorded applications under a
  label you name and out of the inbox. Rejections, interview and
  assessment requests, questions and anything it is unsure about stay
  put, and nothing is deleted. A dry run lists what would move without
  touching the mailbox. Every move is listed with its message id and has
  an Undo. Gmail's wider `gmail.modify` permission is asked for only for a
  mailbox with filing on; IMAP needs a server that can move messages.

- **Several mailboxes, with a guided setup.** Config has a new **Mail**
  page. Connect as many mailboxes as you use; each has its own sign-in and
  its own health (connected, needs sign-in, failing). Adding Gmail walks
  you through the OAuth client steps and shows the exact redirect URI for
  the port gigradar is running on. A new IMAP option (`kind:
  "imap-mailbox"`, app password stored as an `env:` reference) covers
  providers and accounts without an OAuth client. Each new mailbox is
  verified with one read. The scheduler reads every connected mailbox once
  a day, and a mailbox whose sign-in expired shows up under Today as
  something to do. The dashboard says so when you have applications and no
  mailbox is connected. gigradar now records the address each application
  went out from (set `accountEmail` on a source whose board account uses
  another address) and tells you when applications went out from an
  address no connected mailbox receives.

- **Today, per line of work.** Each group has a page at `/<group>/today`
  with the 10 best new opportunities (ranked by posted pay, fit and
  closing date), the actions waiting on you (questions, captchas,
  interviews, follow-ups due, deadlines) and what happened since yesterday
  (sent, replies, rejections). Each action is answered or completed on the
  page. The scheduler builds the list overnight and refreshes it up to four
  times a day; tune it with `dailyBrief` in config.json. The same data is
  on the new read-only MCP tool `get_daily_brief`. Sources that state a
  closing date (JSON-LD `validThrough`, a custom recipe, the Pantheon
  adapter) now keep it on the gig.

- **Application positioning on `/metrics`.** Compare application, reply and
  interview rates by role family, seniority and pay band. Open the top three
  role families or top five reusable screening blockers to see the
  applications behind them.

- **Interview rounds, per application.** An application that reaches a
  conversation now has rounds: the type (recruiter, hiring manager,
  technical, panel, AI or recorded), when, with whom, the link and how it
  ended. Add one on the interview workspace, upload the `.ics` invite, or
  let the Gmail follow-up sweep do it: a calendar invite creates the round
  and a re-sent invite updates it. Times keep the zone they were
  scheduled in. **Generate prep for this round** writes a packet for that
  round and carries forward your notes and the questions from earlier
  rounds. After a round, **Record how it went**: questions you record with
  your answer are saved to answer memory. The new `/pipeline` page lists
  every active conversation with its next step and date. Six MCP tools
  cover the same loop (`list_pipeline`, `list_interview_rounds`,
  `save_interview_round`, `ingest_interview_invite`,
  `record_interview_debrief`, `generate_round_prep`).

- **A captcha or emailed code on an application goes to you.** When a
  form stops on a reCAPTCHA, hCaptcha, Cloudflare check or emailed
  security code, gigradar never tries to answer it: the application is
  parked (not failed) and an "Application needs human verification" issue
  opens. On `/issues` it has the same co-pilot as a blocked scan: **Open
  browser** loads the form in a real Chrome window; then **Cleared it: put
  it back in the queue** lets gigradar finish it, or **I sent it myself**
  records it as sent so it is never sent twice. With `apply:drain --headed` the
  filled page is simply left open for you. If the challenge appeared after
  the form was sent, the application is not requeued until you have
  checked the site on `/apply`.

- **The apply loop, end to end.** Queue a gig (`enqueue_application`, or
  from code), and `npm run apply:drain -- --platform greenhouse` opens the
  form, fills it from your profile and saved answers, and sends it only if
  your submit policy allows. A required question with no saved answer is
  never guessed: it lands under **Questions for you** on the new `/apply`
  page (and `list_needs_answer`); answer it once and every application
  waiting on it goes back in the queue. A captcha, sign-in or emailed code
  parks the application and raises an issue. If a send was started and no
  confirmation was seen, the application is never retried on its own: you
  check the site and tell `/apply` whether it went through. Each attempt, each consent
  given, and each sent application is logged; the log names the questions
  answered, never the answers. Seven new MCP tools cover the queue, the
  inbox, the result log and the consent log. Greenhouse is the one driver
  so far, tested against saved pages; the runner has not been run against
  a live site yet, and the scheduler does not drain the queue yet.
- **Submit policy.** You choose when gigradar sends an application:
  `manual` (never), `on-approval` (when you approve the draft),
  `graduated` (per source and tier, after enough approvals) or `auto`
  (every drafted match that passes the checks). Set a default, override it
  per source, tier or group, cap sends per day, and use `dryRun` to see
  what would be sent before turning it on. Settable from a T3 thread
  (`set_submit_policy`); `submit_application` sends one now, and
  `check_submit` lets an agent that fills the form itself follow the same
  policy. The kill switch stops everything; an agent can turn it on from
  the thread, and only the owner turns it off. With no policy saved, behaviour is unchanged. The scheduler
  re-reads your config every cycle, so the kill switch or a policy change
  reaches a running scheduler on its next cycle. An `auto` override for one
  group only fires on that group's fit. `check_submit` is advisory: it does
  not reserve a slot under the cap.
- **Apply queue** (the storage under the apply loop; nothing drains it
  from the dashboard yet). Applications wait in a queue that survives
  restarts and is drained per platform under a daily cap. It is built so
  the same application is never sent twice:
  - An item whose run died mid-way is flagged "needs check" and stays
    flagged until something confirms whether it was sent: a recorded
    submission, a check of the site that found nothing, or you saying so.
    Until then it uses a slot under the platform's daily cap and other
    copies of the same role wait behind it. The same happens when submit
    was clicked and no confirmation was seen.
  - You can settle one yourself: "I sent it" finishes it and its copies;
    "I checked, it was not sent" puts it back as an ordinary item.
  - Two runs can no longer finish each other's items, even with no lane
    name or the same one.
  - The same role found on several boards is applied to once. Postings
    that only look alike are kept apart: "Remote - EMEA" and "Remote -
    APAC", "Contract" and "Full-time", "Onsite" and "Remote", "Example
    Group (UK)" and "(Canada)", "Example GmbH" and "Example Inc". A role
    you applied to more than 180 days ago no longer blocks a new posting
    of it under another listing.
  - A copy waiting on another copy that sits untouched in the queue for a
    week is released. One waiting on a filled-but-unsent or unverified
    copy keeps waiting for you.
  - An item waiting on a question you dismissed stays parked. A question
    that comes up again after it was answered is reopened: the saved
    answer did not fit that form.
  - Lifting a platform's rate-limit hold also releases the items it held.
  - Databases created by earlier builds of this branch are upgraded in
    place.
- Three MCP Apps for T3 Code threads: **Shortlist** (counts by tier, a
  Sweep button, a filterable table with a Today view, per-row status, bulk
  "applied elsewhere", rank buckets), **Gig detail** (the job description,
  every gate rule with its reason, Generate draft, the prep packet) and
  **Draft review** (edit, approve or reject, copy-ready text, "I submitted
  it"). Every change asks you first in T3; whether approving also sends the
  application follows your submit policy. See `docs/mcp-setup.md`'s "MCP Apps".
- Apply-quality evals: recorded application forms (LinkedIn Easy Apply,
  SmartRecruiters, Lever, Braintrust, Fillout) are replayed and scored. A run
  passes a form only if every answer traces back to your profile, saved
  answers or resume; it used the right resume; no field shows an error; it
  never submits with a required question empty; and it never applies twice.
  `npm run eval:apply` runs them, CI runs them on every PR, and the new
  Evals page shows the score. Your own recorded forms plug in through
  `GIGRADAR_EVAL_FIXTURES_DIR`.
- A Pantheon adapter: when gigradar runs inside Pantheon, Pantheon can
  start a radar run, check on it, and read the shortlist back — every gig
  that passed and every one that didn't, each with the reasons the gate
  gave. It can also stage a draft for a shortlisted gig, but never submit
  one: approving and sending stay with you in Drafts. Each shortlisted
  gig carries its rate, hours, freshness and any staged draft. See
  `docs/pantheon-adapter.md`.

### Fixed

- A failed automatic submission no longer marks a draft you never approved
  as approved; it goes back to `draft`.

### Changed

- The gig detail panel now has a "Gate check" section showing every rule
  your config checked for that gig, pass or fail, with the concrete
  reason (e.g. "$26/hr is below your $150/hr floor", "contract-to-hire is
  excluded"). The All Gigs ⚠ tooltip now lists the specific rules a gig
  failed instead of a generic "didn't meet your requirements" message.

### Fixed

- "Sweep now" on the dashboard failed every source with "no such
  registered source" when it was the first thing you did after the app
  started. It now loads the source adapters before scanning.

## [0.59.0] - 2026-09-16

### Fixed

- A.Team listings whose client chose not to be named showed the client
  as "Not Interested" (the literal value A.Team's own API sends). They
  now show no company, like any other undisclosed client.

## [0.58.0] - 2026-09-15

### Fixed

- Gigs scanned before match bands existed never had their band
  recomputed, so they could show up as in-band when they weren't. Stale
  gig maintenance now re-bands them.
- Today's Picks is now ordered by match score (newest first among
  equal scores) instead of by recency alone.

### Added

- A sortable "Score" column on All Gigs and each group's gig list.

## [0.57.0] - 2026-09-15

### Fixed

- The desktop app could leave real Chrome instances running after a
  login or keepalive, enough of them over a few days to run the machine
  out of memory. Closing Chrome is now verified and escalated if the
  process is still alive, and keepalive backs off sessions that are
  dead instead of retrying them every cycle.

## [0.56.0] - 2026-09-10

### Fixed

- Clicking Capture Login on a source you'd added but not saved yet gave
  a developer-facing error. It now tells you to save the config first.

## [0.55.0] - 2026-09-10

### Added

- Business Talent Group (BTG) as a source preset (login-gated, like
  Catalant and Gun.io).

## [0.54.0] - 2026-09-09

### Added

- Session keepalive for GoFractional, A.Team and Wellfound: the
  scheduler opens each saved login every 10 minutes and stays on the
  site long enough for it to refresh its own session, then saves the
  refreshed session. Best effort: a site with a hard expiry still needs
  a new Capture Login.

## [0.53.0] - 2026-09-09

### Fixed

- Errors caught inside the app's actions (Capture Login, Sweep now,
  saving config and the rest) were shown in the UI but never logged, so
  they couldn't be diagnosed afterwards. They are now logged on the
  server too.

## [0.52.0] - 2026-09-09

### Fixed

- The packaged desktop app wrote no logs at all (logging was only on in
  debug builds). Release builds now log.

## [0.51.0] - 2026-09-08

### Fixed

- Scheduled scans couldn't use the real-Chrome fallback for
  browser-session sources, so a session that a fresh Capture Login had
  just fixed could fail again on the next unattended scan. Unattended
  scans now reach that fallback, headlessly.

## [0.50.0] - 2026-09-08

### Added

- Axial Search (axialsearch.com/jobs) as a public job-board source, no
  login needed.

## [0.49.0] - 2026-09-08

### Fixed

- Logging in through Capture Login, the verification co-pilot and
  profile-assist could open several browser windows and ask you to log
  in again each time. All three now share one Chrome profile and one
  saved session.
- Removed the leftover icon and "gigradar" text from the in-app
  navigation bar.

## [0.48.0] - 2026-09-08

### Added

- A settings gear in the top-right of the header that opens Config.
- Today's Picks and the Full Roster now open the same gig detail panel
  as the dashboard when you click a gig.

### Changed

- The desktop app's title bar no longer shows the text "gigradar".

## [0.47.0] - 2026-09-07

### Changed

- The GIGRADAR status bar (sources, profile, last sweep, "Sweep now") is
  now the top of every page, with the navigation menu underneath it —
  previously it only appeared on the Dashboard, below the nav.

## [0.46.0] - 2026-09-07

### Fixed

- Clicking a gig's title to open the real posting could silently do
  nothing in the desktop app, with no error and no explanation. It now
  either opens your browser or, if it genuinely can't, tells you why —
  never a silent no-op.
- The "Analyze" button on Today's Picks fetched a real fit score but
  never displayed it on that card — you had to already know to look
  further down the page. It now shows right where you clicked it.
- The "Last sweep" status could say a scan finished when it had
  actually only partially completed (some sources errored or timed
  out). It now honestly distinguishes "up to date" from "partially
  updated — N source(s) didn't complete."
- The Drafts page's "Open the real job listing" link only appeared
  once a draft was approved — meaning it was missing for every draft
  still awaiting your review, which is most of them. It now shows for
  a draft in any status.
- Resume management (added last release) had no visible entry point on
  the Config Dashboard. The Profile card now shows how many resumes
  you have on file.

## [0.45.0] - 2026-09-07

### Fixed

- A severe reliability bug: a scan could get stuck on one unresponsive
  source and never finish, silently leaving your gig list stale for as
  long as the app kept running with no error shown. Every source now
  gives up cleanly after a bounded wait if it stalls, so one bad source
  can no longer hold up everything else.
- A related slowdown: the AI-assisted matching and rank-suggestion
  checks could run one gig at a time with no limit, occasionally
  turning a routine scan into a very long wait. Both are now bounded
  per scan, with the plain, non-AI result always standing in if a check
  times out — nothing is ever left unclassified.
- Drafts almost always looked like a generic cover letter regardless of
  how a listing actually wants to be applied to (some platforms are
  one-click "Easy Apply," some use their own multi-field forms). Most
  of your sources simply never had their real application style
  recorded — that's now filled in per source based on how each one
  actually works, so new drafts match the real application flow.
- Fractionus and FractionalJobs listings now pick up real rate,
  hours, and employment-type details straight from the listing itself
  (previously left blank), and listings that have quietly closed are
  now recognized and archived instead of lingering as if still open.
- External "Open original listing" links now reliably open in your
  regular browser from the desktop app.
- The "role-area match only" warning badge is more reliable and now
  explains itself more precisely — distinguishing a source that simply
  never publishes a rate (nothing to check) from a gig that actually
  failed your configured requirements.

### Added

- A real, personal resume store: keep more than one resume on file,
  pick which one a given application uses, get an AI suggestion for
  which resume best fits a specific gig, and request AI feedback on a
  resume against a gig — every suggestion is proposed for your review,
  never applied automatically.
- A gig's detail view now has a direct "Apply with profile assist"
  action alongside the external listing link, so the assisted-apply
  tooling is reachable from the gig you're actually looking at.

## [0.44.0] - 2026-09-07

### Fixed

- A real, significant matching bug: gigs were silently discarded
  whenever their title didn't literally overlap with the exact wording
  of your own profile roles/skills — even when a group's own tier
  keywords already correctly recognized them as a match (e.g. a
  listing titled "Chief Technology Officer" versus a profile role of
  "Fractional CTO"). A group's own tiering now backs up that check, so
  a gig it already correctly classifies as a real match no longer gets
  silently thrown away for using different wording than your own notes.
  A gig still actively listed on its source will pick this up
  automatically on the next scan.

### Added

- A one-click "+ Add email digest source" button on the Config page —
  the Gmail job-alert-digest source (already fully built: it reads
  digest emails and extracts real listings via AI, right into your
  normal giglist) no longer requires hunting for a checkbox to reach.

## [0.43.0] - 2026-09-06

### Added

- If you track more than one group, the Drafts list now shows which
  group(s) a drafted gig actually matched, each with its own real tier
  — instead of one badge that could disagree with the group that
  actually triggered the draft. Nothing changes if you only have one
  group.

## [0.42.0] - 2026-09-06

### Fixed

- If you track more than one group, auto-draft and desktop notifications
  now correctly react to a real green match in ANY of your groups — not
  just whichever one happens to be first. Before this, a group that
  wasn't your "primary" one got full visibility on the Dashboard but
  silently never triggered an auto-drafted application or a
  notification, no matter how good the match was.
- Auto-fire rules can now optionally be scoped to a specific group —
  useful once you're running several groups with very different levels
  of trust in the results. Leaving it unset keeps today's behavior
  exactly as it is.
- A few more places that could show one group's tier on another group's
  page, on top of the giglist fix from the last release: the Dashboard
  overview tiles, the gig detail panel's tier badge, and the `list_gigs`
  MCP tool.

## [0.41.0] - 2026-09-06

### Fixed

- On a group's own giglist page, gigs could show the wrong Tier and the
  wrong matched-profile badge — carried over from a DIFFERENT group you
  also track, instead of this group's own real result. Found by
  building a genuinely new, unrelated group from scratch and checking
  it end to end. Now each group's giglist always shows that group's own
  tier and profile match, never another group's.

### Added

- A one-click "+ Add custom source" button on the Config page — no more
  hunting for the "Custom (LLM)" checkbox after adding a blank source
  row. Works for any site, not just the built-in presets.
- The Setup wizard's example text is no longer fractional-executive-
  specific — it now reads the same regardless of what kind of work
  you're tracking.

## [0.40.0] - 2026-09-06

### Added

- Guided and full-auto profile-assist sessions now run directly inside
  the embedded pane in the packaged app, instead of always opening a
  separate, positioned OS-level Chrome window — the same AI-driven
  fill-in-the-form flow you already had, without a second window ever
  appearing.
- A second automation backend — Vision mode — is available for
  guided/full-auto as an explicit, owner-selected alternative: instead
  of reading the page's structure, it looks at a screenshot and clicks
  where it needs to, the same way a person would. It's slower and moves
  your real mouse cursor while it works, so it's opt-in, with a clear
  warning shown before you turn it on. The default mode is unaffected
  and never moves your cursor.
- "Refresh suggestions" (AI-suggested copy for profile fields) is now
  available in the embedded pane's Manual mode too, not just the
  separate-window flow.

## [0.39.0] - 2026-09-06

### Added

- Manual-mode profile-assist sessions now open inside the embedded pane
  instead of a separate, positioned OS-level Chrome window — the
  already-authenticated profile page shows up right inside the app,
  with no extra window ever appearing.

## [0.38.0] - 2026-09-06

### Fixed

- A real, severe bug affecting the whole app: every one of gigradar's
  own custom Tauri commands — including the "Check for Updates" tray
  action's manual update check, install, and snooze — has been silently
  unreachable from the frontend since it was first added, in every
  build. The failure was swallowed everywhere it's called, so it never
  surfaced as a visible crash. Root cause: the packaged app's build
  configuration never declared the commands it registers, so Tauri's
  own permission system refused every one of them by default. Fixed.

### Added

- The embedded pane (from the true-embedded-browser epic's foundational
  work) can now be driven directly — finding, clicking, and typing into
  real page content — without needing a separate browser automation
  engine, and without ever moving your real mouse cursor. This is the
  groundwork for guided/full-auto profile-assist sessions to run fully
  inside the embedded pane; not yet wired into that flow.

## [0.37.0] - 2026-09-06

### Added

- Capture Login now runs through the in-app embedded webview (from the
  true-embedded-browser epic's foundational stories) in the packaged
  Tauri app, instead of spawning a separate, positioned OS-level Chrome
  window — no browser window flashes onto the desktop for this flow
  anymore. Electron/browser mode keeps today's real-Chrome flow entirely
  unchanged.

### Fixed

- A real, previously-uncaught type mismatch between the embedded
  webview's native cookie read-back and the app's existing session
  storage format (`sameSite` was a bare string, not the expected
  Strict/Lax/None value) — now validated and normalized, with a specific
  error on anything unrecognized rather than a silent guess.

## [0.36.0] - 2026-09-05

### Added

- Rank Buckets — a third, orthogonal ranking signal per group, alongside
  tier (role type) and band (rate range): owner-NAMED, ORDERED buckets
  (e.g. "Tier 1", "Tier 2") with real, tunable rate/keyword rules. A gig
  is assigned to the FIRST bucket (in declared order) whose rule it
  satisfies — mixed mechanism, per owner direction: simple rules always
  run first, with an opt-in AI-suggested overlay reviewing the rule
  result and proposing a different bucket (with a reason) for the owner
  to confirm or override, never silently replacing it.
- A new `/config/rank-buckets` settings page — add/remove/reorder buckets
  per group (order is a real, persisted rule-precedence signal), plus the
  AI-overlay toggle.
- A new Rank Bucket column/filter on every giglist view (`/today`,
  `/gigs`, `/[group]/gigs`) and the first real confirm/override control
  in the app (a `<select>`, with a dashed border + 🤖 marker while an
  AI suggestion awaits confirmation).

### Fixed

- A manual bucket confirm/override could be silently discarded by the
  next scheduled rescan — the rescan write path unconditionally
  overwrote the stored assignment with the fresh rule/AI result.
- A rank-bucket rule's explanatory "why did/didn't this match" reasons
  could be silently dropped when a rate check passed but the keyword
  check failed.
- A real read-modify-write race in the confirm/override write path
  (now transactional).
- The config schema now rejects a bucket literally named "all"
  (case-insensitive — collides with the giglist filter's reserved
  "clear filter" value) and rejects duplicate bucket names within one
  group; the settings page's own client-side validation now matches.
- The Rank Bucket column's confirm/override control now surfaces write
  failures inline instead of swallowing them silently.
- On an unscoped view (`/gigs`, `/today`), which group's rank-bucket
  assignment to show/write was previously guessed per-gig from raw
  scan-order data; it's now resolved once, correctly, from the real
  config's own primary group.

## [0.35.1] - 2026-09-05

### Fixed

- `isPortunusAvailable()`'s `portunus --version` check had no timeout, and
  its result is cached for the life of the process — a real, live-
  reproduced hang during v0.35.0's own release verification meant a stuck
  `portunus` process could permanently freeze every future `/config`
  render until a full relaunch. Now bounded to 5 seconds; a hung or
  pathologically slow check resolves to "unavailable," same as if
  `portunus` weren't installed at all.

## [0.35.0] - 2026-09-05

### Added

- A new rate-aware match signal — In-band / Near-band / Out-of-band —
  computed alongside (never replacing) the existing GREEN/YELLOW/RED
  tier. Tier answers "is this the right kind of role" (keyword-only);
  band answers "is the rate actually in range." Triggered by a real,
  live incident: a $50-60/hr consulting gig and several $86k-225k/yr
  salaried roles were tiering GREEN ("Strong fit") despite failing
  every configured group's rate floor entirely.
- A new `/config/match-quality` settings page — per-group near-band
  tolerance percentage and a hide-out-of-band-by-default toggle, both
  real, tunable settings (never hardcoded).
- A new Band filter on every giglist view (`/today`, `/gigs`,
  `/[group]/gigs`), defaulting to hiding out-of-band gigs per each
  group's own setting — the direct fix for "I cannot be filtering
  through 100 $140k/yr salaries."
- `autoDraftOnScan`/auto-fire now also require a gig to be in-band, not
  just green-tier, before drafting or firing automatically.

## [0.34.0] - 2026-09-04

### Changed

- The Config Dashboard's 6 cards now show real, multi-row detail —
  rate anchor/home base/timezone on Profile, a healthy/needs-login
  breakdown on Sources, each group's real rate range and AI-verify
  state on Groups, a human-readable schedule (new small cron
  humanizer, falling back to the raw cron string for anything it
  doesn't recognize), and kill-switch/rules-armed detail on Automation
  — instead of one generic line per card.
- The group-switcher pills (shown once 2+ groups are configured) now
  link to the giglist while you're browsing gigs, and to the Dashboard
  everywhere else, instead of always dropping you onto the Dashboard.
  Relabeled "Search:" to "Groups:" and "All groups" to "All Groups."

### Fixed

- Two groups sharing the same label could produce duplicate React keys
  on the Config Dashboard's Groups & Needs card.

## [0.33.0] - 2026-09-04

### Fixed

- Gigs that stopped being re-seen by their source (delisted, or source
  listing churn) kept whatever tier they were first stamped with forever,
  even after redKeywords/coreTitles config changed — a real, live example
  being a stale "Fractional COO" match still showing green weeks after
  "coo" was added to the exclusion list. Gigs still in `new` status are
  now periodically re-tiered against current config once they've gone
  stale (3+ days unseen), and archived with a real `expired_unapplied`
  reason once they're old enough (30+ days) that re-tiering no longer
  makes sense.
- The giglist's filter row was invisible after scrolling even slightly —
  only the column-label row was pinned, not the filter row beneath it.
  Both rows are now sticky with matching heights, so filters stay usable
  the whole way down the list.

### Changed

- The sync-status control on the giglist (GoFractional/Wellfound) is now
  a single dropdown driven by a real per-source registry instead of two
  hardcoded buttons — a future third reconciliation adapter needs one
  registry entry, not a UI change.

## [0.32.0] - 2026-09-04

### Fixed

- AI verification (`GroupConfig.aiVerify`) was already correctly running
  and its verdict was already correctly persisted — but the displayed
  tier never consulted it, so a semantically-rejected match still showed
  as a strong green match. A green tier the AI rejects now downgrades to
  yellow with the model's real reason, visible as a badge on the giglist.

### Changed

- Rebuilt `/config` as a real dashboard: a card-grid home (one card per
  section, real status at a glance) plus a collapsible sidebar, with
  every section (Profile, Sources, Groups & Needs, Schedule, Automation,
  Appearance) now its own dedicated page instead of one long scroll.

## [0.31.1] - 2026-09-03

### Fixed

- `/config` took up to ~2.8s to respond (vs. 0.01-0.3s for every other
  route) — a sequential loop spawned one real `portunus` subprocess per
  configured source. Now runs concurrently.

## [0.31.0] - 2026-09-03

### Added

- **Real Dashboard at `/`**: an animated sonar-sweep header (rotating
  scan icon, live Sources/Profile/Last-sweep readout, a real "Sweep now"
  button that triggers an actual scan), a small set of customizable
  glance tiles, a "Today" teaser, and a compact metrics teaser — each
  section links deeper into its own full page rather than duplicating it.
  The giglist/table that used to live at `/` moved to a new **All Gigs**
  (`/gigs`) page.
- **Bulk "Mark as applied elsewhere"** on both the giglist and Drafts —
  a manual reconciliation fallback for sources gigradar can't yet sync
  application status from directly.
- Draft review cards now show rate/TC, tier, and source for the gig
  behind each draft, instead of just a title and company.

### Fixed

- The scheduler's headed-Chrome fallback (`real-chrome.ts`) could target
  the wrong window via Chrome's own ambiguous `window 1` addressing —
  now targets the exact spawned process by pid.
- Unattended scans (scheduled or button-triggered) never fall back to a
  headed browser window on a headless auth failure anymore — they raise
  an Issue instead, matching this project's own "the app should work
  behind the scenes" design goal.
- Several Server Actions only called `revalidatePath("/")` after gigs
  moved off that route to `/gigs`, leaving the giglist showing stale data
  after a sync/status change.

## [0.30.0] - 2026-09-03

### Added

- **Command Center redesign**: a new multi-page information architecture.
  **Signal Deck** is now the default theme and main `/` dashboard (status
  strip, radial signal meter, reworked row interactions). **Daily
  Shortlist** (`/today`) is a fast daily check-in view separate from the
  full working dashboard. **Metrics** (`/metrics`) is a real
  applied/failed/run-rate throughput dashboard with graphs — this
  project's own founding, previously-unbuilt success criterion, finally
  shipped. **Interview workspace** (`/gigs/[key]/interview`) gives an
  interviewing gig its own dedicated page for the full prep packet and
  grounded application materials, promoted out of a table row. **Signal
  Desk** ships as a 5th selectable theme (a calmer, lighter look).
- **Multi-group support**: track separate groups (e.g. different role
  profiles) each with their own sources, needs, and dashboard —
  per-group dashboard routing, MCP `groupId` support, and dashboard
  filtering/grouping by matched engagement profile.
- **AI-driven match verification** (opt-in per group): an LLM
  double-check on top of keyword-based tiering, to catch false positives
  like "Interim Finance Director" matching on "interim."
- **Customizable tiering**: score-threshold and percentile modes as
  alternatives to keyword-based GREEN/YELLOW/RED tiering, configurable
  per group.
- **Chat co-pilot**: persistent memory across sessions, a gated
  config-edit proposal tool, and contextual hover chat available from
  Dashboard, Drafts, and Config.
- **Platform-aware application drafting**: draft content (proposal /
  why-fit / form-fields / cover-letter) now resolves per-platform instead
  of a one-size-fits-all cover letter.
- **Headless-first scanning** with an automatic headed fallback only when
  a source actually needs it, plus an interactive embedded profile-assist
  pane for guided sessions instead of a flashing native window taking
  over the screen.
- Real resume/career context now reaches draft generation and match
  verification, not just profile ingestion.
- A real Playwright end-to-end test scaffold, with CI now gating every
  PR.
- A dead sidecar process now raises a real issue instead of the app
  silently looking frozen.

### Fixed

- GoFractional company-name scraping bug (a doubled leading letter).
- `recordScan()` no longer mass-archives genuinely-applied gigs on a
  backfill write — a real data-corruption bug found and fixed during a
  deep-dive audit.
- SSRF hardening in the profile-link fetcher: DNS-resolution-based IP
  validation (loopback/link-local/RFC1918, including the cloud metadata
  address), a request timeout, and a streaming response-size cap.
- Windows fallback now separates the encryption-key directory from the
  data directory (was previously the same path, defeating the point of
  the separation).

## [0.25.2] - 2026-08-17

### Fixed

- **macOS JIT entitlements** so the signed Tauri bundle's Node sidecar can
  actually start on a fresh install (was silently failing to launch).

## [0.25.1] - 2026-08-17

### Fixed

- **Free-port detection uses a real connect check**, not a bind check —
  fixes a race where the dev server could pick a port another process was
  about to claim.

## [0.25.0] - 2026-08-17

### Added

- **Catalant added as a source preset**, plus 5 more researched
  fractional/contract platforms added to the source-preset list.
- **Profile-assist: read-only embedded live-view pane** (Slice 1 of the
  `embedded-profile-assist` epic) — watch the guided/full-auto session
  drive the browser without leaving `/config`.

### Fixed

- **Profile-assist now offers every configured browser-session source**,
  not just the 3 that were previously hardcoded into the picker.

## [0.24.2] - 2026-08-17

### Fixed

- **No more hardcoded port 3000** in the Tauri/Electron runtime modes —
  both now resolve the real dev-server port dynamically. Gmail OAuth's
  redirect URI is decoupled from the port-resolution logic as part of the
  same fix.
- Install docs updated for the codesign failure mode fixed in 0.24.1.

## [0.24.1] - 2026-08-16

### Fixed

- **Deep ad-hoc codesigning of the whole `.app` bundle**, not just the
  main binary — fixes a Gatekeeper/launch failure on some macOS versions.

## [0.24.0] - 2026-08-16

### Added

- **`ats-navigator` epic** (4 slices): source presets for guided ATS
  platforms (Indeed, Welcome to the Jungle, Zoho Recruit), a preset
  dropdown in `/config`'s Add-a-source flow, chat-guided source onboarding
  (`list_source_presets`/`add_source` tools), and bidirectional ATS
  keyword scanning surfaced in interview-prep packets.
- **`career-documents` epic** (4 slices): encrypted-at-rest resume
  storage, persisting an uploaded resume + a `/config` Resume section,
  persisted links reaching every LLM call site, and a real
  parseability check.
- Docs: the unsigned `.dmg` + Gatekeeper workaround documented everywhere
  a first-time installer would look.

## [0.23.0] - 2026-08-16

### Added

- **Agent chat (`/chat`)** — a real tool-use loop against your own tracked
  gigs: read-only tools first (Slice 1), propose/approve write tools
  (Slice 2, human-in-the-loop before anything mutates), then
  source-connection + screenshot tools (Slice 3).
- 8 broader, engagement-type-agnostic starter role-area templates, on top
  of the original 5 fractional-C-suite-flavored ones.
- A real Download link/CTA on the GitHub Pages site.

## [0.22.0] - 2026-08-16

### Added

- **`oauth-session-capture-v2` epic** (3 slices): spawn-then-attach a real,
  non-fingerprinted Chrome for Capture Login (fixes Google OAuth's
  automation detection), an owner-selectable Portunus session-vault
  backend alongside the local encrypted vault, and an LLM-guided "does
  this look signed in yet?" capture-readiness check.
- **`llm-custom-sources` epic** (4 slices): add any job board as a source
  by URL — an LLM derives the extraction recipe, caches it, supports
  authenticated (browser-session) sources, and handles pagination — plus
  the `/config` UI to add one with zero code.
- **`verification-copilot` epic** (2 slices): shared Cloudflare/human-
  verification detection with its own distinct issue type, plus an in-UI
  co-pilot action to resolve a blocked source directly from `/issues`.
- **`email-digest-ingestion` epic** (4 slices): a generic OAuth2
  mechanism (PKCE, refresh), a Gmail provider, an LLM-driven digest-email
  extractor, and a `/config` "Connect Gmail" flow — job-alert emails
  become another source.
- **`career-crm` epic, Slice 1** (interview prep): `generatePrepPacket()`
  — fit/gap analysis + interview prep, generated on demand and persisted;
  Slice 2 surfaces a "Generate prep packet" action on the dashboard.
- **Profile-assist** (3 autonomy modes): a persistent browser session +
  Manual mode, Guided mode (human-approval-gated tool-use loop), and
  Full-auto mode (unsupervised).
- Brand styling pass tying the app's chrome to the selected app icon's
  palette.
- Dashboard rebuilt on TanStack Table — real per-column sort + filter.

## [0.21.1] - 2026-08-15

### Added

- **True 1-click macOS installer (Tauri).** A real, double-clickable
  `.app`/`.dmg` alongside the existing browser/Electron modes — a Tauri
  shell spawns a bundled, pinned Node sidecar running gigradar's own
  `.next/standalone` server (never Node-SEA/`pkg`-compiled, for
  `node:sqlite`/Playwright native-binding robustness), polls it for real
  readiness, and only then opens a window — no window before the server
  is confirmed up. Playwright's Chromium is bundled too (zero code
  changes needed in `browser-session.ts` — `PLAYWRIGHT_BROWSERS_PATH` is
  transparently respected), so Capture Login and browser-session sources
  work fully packaged, no first-run download.
- **Real GitHub Actions release pipeline.** Pushing a `vX.Y.Z` (prod) or
  `vX.Y.Z-dev.N` (dev channel) tag builds and publishes a real, signed
  `.dmg` to GitHub Releases (`.github/workflows/tauri-release.yml`).
- **Real in-app auto-update**, dev/prod channel toggle included. A native
  tray menu ("Check for Updates", "Update channel: Dev/Prod", "Quit") —
  checks on launch and on demand, downloads, installs, and restarts.
  Channel preference is a small sibling file next to gigradar's own data
  dir (installer-level state, not `Config`), defaulting to prod (the
  safer choice). Prod's endpoint uses GitHub's own "latest release" alias
  (only resolves non-prerelease tags); dev's endpoint is a `latest.json`
  kept current on a dedicated `dev-manifest` branch, since GitHub has no
  "latest prerelease" equivalent. Live-verified end to end: a real
  installed build detected and applied a real published update, channel
  preference intact across the update-triggered restart. Signed with a
  local test keypair for now — the real production signing key is a
  later, owner-gated step (Portunus-vaulted).
- **App icon picker.** 10 new icon candidates (Gemini "Nano Banana"),
  plus the original hand-drawn mark, selectable per-install from
  `Config → Appearance` — drives both the web app's favicon and the
  desktop app's bundle icon. `iso-radar` is the new default.
- **Dashboard table rebuilt on TanStack Table.** Every column now has
  both a sort control and its own filter control (previously one
  combined search box + a separate filter panel): independent title/
  company text filters, min-rate and max-weekly-hours thresholds, and a
  seen-within-window preset (24h/7d/30d) are all genuinely new.

## [0.21.0] - 2026-08-14

### Added

- **Severity-tiered issue signaling.** A durable `issues` store
  (`warning`/`error`), `raiseIssue()`/`resolveIssue()`/`listIssues()`
  with dedupe-on-open (a repeatedly-failing source raises once, not once
  per cycle), reusing the existing desktop-notification mechanism
  best-effort. Wired into three real, already-existing failure paths:
  per-source fetch errors, auto-draft failures (both `warning`), and
  auto-fire evaluation/submit failures (`warning`/`error`). A new
  `/issues` dashboard page (open issues, Resolve action, collapsed
  resolved history) and a nav badge (hidden at zero open, amber for
  warnings-only, red whenever any error is open).

### Fixed

- **Test isolation**: several pre-existing scheduler/backoff tests were
  silently writing fixture rows to the real production database as an
  unintended side effect of the new `raiseIssue()` wiring above. Added a
  global vitest safety net (`vitest.setup.ts`) so no test can touch the
  owner's real database again, even incidentally.

## [0.20.0] - 2026-08-14

### Added

- **Graduated auto-fire trust system.** Real, per-`(sourceId, tier)`
  submission automation — off by default, earned rather than flipped on.
  `Config.autoFire` (a global `killSwitch` plus per-pair
  `{enabled, minApprovals, dailyCap}` rules); `approvedCount()`/
  `isGraduated()` (pure computation over real approval history, never a
  separate driftable counter); `evaluateAutoFire()`'s full 6-step decision
  tree (kill switch → rule exists → enabled → graduated → a `SubmitAdapter`
  is registered → 4 default checks: tier=green, draft-content sanity,
  freshness/not-delisted, daily fire cap); an append-only
  `autofire_decisions` audit table logging every evaluation, fired or not;
  a `SubmitAdapter` registry (mirrors `Source`'s own registration pattern)
  with a double-submit safety net (`'submitting'` status +
  `markDraftSubmitting()`/`markDraftFailed()`); scheduler wiring
  (isolated per-gig, never crashes a cycle); and a `/config` Auto-fire
  section (kill switch, rule editor, on-demand trust-status check).
  **The first real `SubmitAdapter` (GoFractional) is paused, not
  shipped** — live-verified that GoFractional's job-detail page still
  shows a Cloudflare verification challenge even from a real,
  authenticated, human-worked session. "No `SubmitAdapter` registered"
  is the correct, safe, fully-tested state every pair reaches today; see
  docs/ARCHITECTURE.md's roadmap entry for the live-verified finding and
  a likely real fix flagged for a future story.
- **Local dev-update helper** (`npm run update`, `scripts/update.sh`) —
  pulls the configured channel branch (`dev` by default, `prod` = `main`),
  rebuilds, and restarts the local web server + scheduler in place. A
  same-day dogfooding convenience, not the real end-user auto-updater
  (that's a separate, future 1-click-installer epic).

## [0.19.0] - 2026-08-14

### Added

- **LinkedIn `Source` adapter (`src/lib/sources/linkedin.ts`, `auth: "none"`).**
  Fetches LinkedIn's public, fully server-rendered guest job-search page
  (`/jobs/search/?keywords=...&f_JT=...`) — live-verified (both a real headed
  browser and a bare cookieless `fetch()`) to return real, current listings
  with zero authentication required, no Playwright dependency. Extracts
  id/title/company/location/an absolute posted date per card; strips
  ephemeral tracking query params (`position`/`pageNum`/`refId`/`trackingId`)
  from each `Gig.url`, keeping only the stable per-listing permalink.
  `rate`/`weeklyHours` are left `undefined` — LinkedIn's guest cards show
  neither, never guessed. Registered in the runner, scheduler, and MCP
  server's source lists alongside every other adapter (fixing, in the same
  pass, a pre-existing gap where the MCP server was only registering 4 of
  the project's then-9 adapters).
- **Deliberate, documented exception to this project's `robots.txt`
  convention** for the LinkedIn adapter only — see
  `docs/ARCHITECTURE.md`'s "Deliberate exception: `linkedin.ts` and
  `robots.txt`" section for the full rationale (personal, local-only,
  never-republished use is a materially different situation from operating
  a public scraping service against a `Disallow: /` aimed at bulk/commercial
  crawlers). Scoped to this one adapter; every other adapter's
  `robots.txt`-respecting default is unchanged.

## [0.18.0] - 2026-08-14

### Added

- **Desktop notifications on new green-tier matches (`Config.notifyOnGreenMatch`,
  opt-in, off by default).** Each scheduled scan that finds one or more
  BRAND-NEW (never seen before) green-tier matches fires one best-effort
  native desktop notification (macOS `osascript`, Linux `notify-send`) —
  one summarizing notification per cycle, never one per gig. A gig re-seen
  on a later scan is never re-notified, even if still green-tier. A
  notification failure (unsupported platform, missing OS tool) is logged
  and swallowed — never breaks the scan. New `src/lib/notify/desktop.ts`,
  zero external dependencies; untrusted scraped content (gig title/company)
  is sanitized and escaped before ever reaching a shell command. Live-fired
  a real notification end-to-end through the actual scheduler pipeline to
  confirm.
- `runRadar()` now also returns `newlyInsertedKeys` (from `recordScan()`'s
  own insertion signal) — the new mechanism the notify feature uses to tell
  "just discovered this cycle" apart from "already existed, re-seen."
- **Closed a real gap found while building this:** `autoDraftOnScan` has
  existed since the `auto-draft-on-scan` epic but had ZERO config UI
  wiring — hand-edit-config.json only. Both `autoDraftOnScan` and the new
  `notifyOnGreenMatch` now have real checkboxes in `/config`'s Schedule
  section. Live-verified against the owner's real config.json: "Auto-draft"
  correctly showed pre-checked (matching the value set earlier by hand),
  "Notify" correctly showed unchecked.
- 14 new tests (610 total, 3 opt-in real-browser tests).

## [0.17.1] - 2026-08-14

### Fixed

- **Sticky dashboard table header, take two — found the real root cause.**
  A prior attempt (0.16.0) was reverted after a live-confirmed rendering
  glitch (a scrolled-past row bleeding through above the header). Root
  cause, confirmed by direct DOM experimentation against the live page: the
  table wrapper's `overflow-x-auto` (needed for horizontal scroll on narrow
  viewports) implicitly computes `overflow-y: auto` too, per the CSS2.1
  overflow computed-value rule — so it was already a scroll container, just
  with no bounded height, which broke a page-relative sticky attempt (the
  sticky cells' containing block was that div, not the viewport). Fixed by
  bounding the wrapper (`max-h-[70vh] overflow-auto`) and adding
  `isolation: isolate` to each sticky `<th>` — confirmed live to be the
  actual missing ingredient for the bleed-through: `z-index` alone didn't
  reliably force a new stacking context for a sticky table cell in testing.
  Live-verified against the real running dashboard (296 real gigs) at both
  a small and large scroll offset, and confirmed column sorting still works
  correctly with the header stuck.

## [0.17.0] - 2026-08-13

### Added

- **Ranked engagement profiles — real job-requirements filtering, replacing
  the old flat `minRate`/`allowContractToHire`.** `Needs.engagementProfiles`
  is now a list of named profiles, each with its own accepted engagement
  type(s) (contract / fractional / contract-to-hire / full-time) and its own
  rate floor, in its own unit ($/hr or $/yr total comp). A gig is checked
  against every profile whose type it matches — not just the first — so it
  can clear more than one at once, and each match is recorded
  (`Gig.matchedProfileIds`, persisted). Concretely: a user can say "I want
  $250+/hr fractional or contract work, AND I'd also take a full-time role
  but only above $700k total comp" — a $500k salaried listing is excluded
  while a $750k one passes, and a good hourly contract still passes
  independently. A gig's real engagement type comes from the strongest
  available signal: an explicit `contractToHire` flag, a source's own
  `employmentType` (BuiltIn's real `JobPosting` JSON-LD reports
  `"FULL_TIME"`/`"CONTRACTOR"` — live-confirmed and now extracted), a $/year
  rate (a strong real-world full-time signal — confirmed against 74 of the
  owner's own real tracked listings), or unknown (falls back to hourly
  profiles, matching this project's pre-existing behavior exactly).
- Config UI: the old 4-number-fields-plus-a-checkbox Needs section is now a
  real repeatable profile editor — add/remove profiles, per-profile
  engagement-type checkboxes, rate unit selector (hours fields hide
  automatically for a $/year profile, live-verified).
- A config.json still in the old flat shape (every existing install, until
  next save) is migrated transparently on read into one equivalent profile
  — live-verified against the owner's own real config.
- 30 new tests (576 total, 3 opt-in real-browser tests) — new `gate.test.ts`
  (gate.ts previously had zero dedicated unit tests despite being the
  core matching logic).

## [0.16.0] - 2026-08-12

### Added

- **Dashboard table sorting + a Source filter.** All 8 data-backed columns
  (Source, Title, Company, Tier, Status, Rate, Weekly hrs, Seen) are now
  clickable sort headers — click once for ascending, click again to reverse,
  click a different column to jump straight to ascending on it. Tier sorts
  green→yellow→red (its actual meaning, not alphabetical); Status follows
  its real lifecycle order (new→applied→interview→archived/ignored), not
  alphabetical either. Missing values (no company, no rate, no tier) always
  sort last, in both directions — never silently interleaved as if they
  were zero. New `Source` filter dropdown (options built from the sources
  actually present in your data, never a hardcoded list) combines with the
  existing tier/status/search filters as AND. Live-verified against the
  real running dashboard (228 real gigs): clicking Rate sorted ascending
  ($15/hr → up), clicking again reversed it ($185,000/yr salary listings on
  top).
- 18 new tests (564 total, 3 opt-in real-browser tests) — `dashboard-sort.ts`
  is a new pure, directly-unit-tested module mirroring
  `dashboard-filter.ts`'s existing pattern.
- **General dashboard/nav styling pass.** Nav header: sticky at the top of
  the page, a "gigradar" wordmark, and active-link highlighting
  (`usePathname()`). Dashboard: filter controls grouped into one cohesive
  card, status strip rendered as pills, table gets zebra-striped rows, a row
  hover state, and a card-style border/shadow. Tried (and reverted) a sticky
  table header: `position: sticky` on `<thead>`/per-`<th>` produced a real,
  live-confirmed rendering glitch (a scrolled-past row bleeding through
  above the header) that couldn't be cleanly resolved in this pass, so the
  header stays in normal flow rather than shipping a visible bug — flagged
  as a real follow-up, not silently dropped.

## [0.15.1] - 2026-08-12

### Fixed

- **Capture Login / browser-session Google OAuth rejection.** Both headed
  browser launches (`session-capture.ts`'s guided login capture and
  `browser-session.ts`'s per-run session use) were launching Playwright's
  *bundled* Chromium build ("Chrome for Testing"), which Google's sign-in
  flow actively fingerprints and rejects ("This browser or app may not be
  secure"), independent of session validity. Fixed by launching the real,
  locally-installed Google Chrome (`channel: "chrome"`) instead, via a new
  shared `launchHeadedBrowser()` helper — confirmed live to launch, navigate
  to `accounts.google.com`, and close cleanly using the real Chrome binary.
  Falls back to bundled Chromium (with a one-time warning) on machines
  without Chrome installed, so the module keeps working everywhere; only the
  OAuth-rejection risk is unresolved in that fallback case.
- 3 new tests covering the real-Chrome-preferred launch, the
  bundled-Chromium fallback path, and the both-launches-fail error case
  (551 total).
- **Config UI's Settings editor showed a misleading API-key hint for
  sources that need no credentials at all.** Braintrust and BuiltIn are
  both `auth:"none"` — their optional `settings` (`roleIds`, `category`)
  are listing filters, not credentials — but the Settings editor showed
  the same "value — e.g. env:BRAINTRUST_API_KEY"-style hint for every
  source regardless of its actual auth type. `KNOWN_SOURCES`
  (`src/lib/sources/origins.ts`) now carries each source's real `auth`
  field, and the Settings editor picks a hint that actually matches: a
  plain "no credentials needed" note for `auth:"none"`, a
  `sessionStatePath`-specific note for `auth:"browser-session"`
  (GoFractional, A.Team, Wellfound), and the API-key hint only for a
  future `auth:"api-key"` source. Live-verified in the running dashboard:
  Braintrust's Settings row now reads "value (optional listing filter —
  this source needs no credentials)"; GoFractional/A.Team show
  "value — e.g. a sessionStatePath, or env:VAR_NAME" with an explanatory
  note pointing at "Capture login".

## [0.15.0] - 2026-08-12

### Added

- **`auto-draft-on-scan` epic.** A new, OPT-IN (`Config.autoDraftOnScan`,
  off by default) integration between `scan-scheduler` and
  `assisted-apply-drafting`: when enabled, each scheduled scan
  auto-generates real drafts for up to 5 new green-tier matches per
  cycle, so a scheduled overnight run leaves real, ready-to-review
  drafts in `/drafts` instead of just a longer gig list. This is
  auto-DRAFTING only — nothing about submission changes; the existing
  manual review/approve/mark-submitted flow is untouched, matching this
  project's confirmed "assisted, not auto" posture. A gig with ANY
  existing draft (draft/approved/rejected/submitted) is never
  auto-drafted again. Both prerequisites (an Anthropic API key, an apply
  profile) are checked once per cycle, not rediscovered per-gig, so a
  missing one logs one clear line instead of repeating per eligible gig
  forever.
- 8 new tests (546 total, 3 opt-in real-browser tests).


## [0.14.1] - 2026-08-12

### Fixed

- **`builtin-jd-capture` epic.** BuiltIn's adapter previously captured
  only a short list-card snippet as each gig's `description` — now it
  fetches each listing's own detail page (real, structured `JobPosting`
  JSON-LD, more robust than a hand-rolled HTML regex) for the full job
  posting text. Both role-area tiering and LLM-drafted applications
  directly consume `gig.description`, so this measurably improves match
  quality and draft quality — live-verified: 25/25 real current listings
  went from ~300-500 character snippets to 3-10K character full
  descriptions. Bounded to 4 concurrent detail-page requests at a time;
  a single listing's detail fetch failing falls back to the snippet
  rather than failing the whole scan.
- 5 new tests (538 total, 3 opt-in real-browser tests).


## [0.14.0] - 2026-08-12

### Added

- **`scan-scheduler` epic.** `Config.schedule` has existed since the
  project's very first epic but nothing ever read it — `npm run
  scheduler` is the real thing: a standalone, long-running process
  (`croner`, zero dependencies, timezone-aware via `Profile.timezone`)
  that fires real scans on your configured cadence. Per-source
  exponential backoff (doubling per consecutive failure, capped at 24h,
  resetting on the next success) means a source that starts erroring
  gets skipped for a while instead of hammered every cycle — the
  retry/backoff gap `adapter-batch-public-boards` explicitly deferred to
  this epic, now closed. The scheduler never writes to `config.json`
  under any circumstance (grep-verifiable, regression-tested) — backoff
  filtering is strictly in-memory per cycle. If no schedule is
  configured yet, it idles and rechecks hourly rather than exiting,
  so it plays nicely with a process supervisor set up ahead of time.
- A real, copy-pasteable macOS `launchd` template
  (`docs/scheduler-launchd-template.plist`) for keeping the scheduler
  alive across a machine restart — generic placeholders only, matching
  the legacy tool's own real, proven precedent structurally.
- 26 new tests (534 total, 3 opt-in real-browser tests).


## [0.13.0] - 2026-08-12

### Added

- **`assisted-apply-drafting` epic — the first real INTERACT
  implementation.** `stageApplication()` has been a documented
  `TODO(build)` stub since the project's very first epic; it's now real.
  A new, optional `Config.applyProfile` section (email, phone, LinkedIn,
  headline, bio, rate anchor — encrypted at rest like everything else in
  `config.json`) feeds an LLM call (`@anthropic-ai/sdk`) that drafts a
  real, per-gig application grounded strictly in your actual profile
  data — never fabricating unstated experience, and treating the gig's
  own scraped title/company/description as clearly-delimited untrusted
  data, never instructions.
- **A real review/approve workflow, not a black box.** Drafts land in a
  new `/drafts` page: full editable text, Approve/Reject, and once
  approved, the real gig listing link plus a copy-ready draft. "Mark
  submitted" atomically updates both the draft's own status AND the
  underlying gig's status to "applied" — one action, two consistent
  states, never a desync. Matches this project's standing, confirmed
  architecture principle: **assisted, not auto — nothing submits
  itself.** A minimal guardrail (no red-tier drafting) prevents wasting
  a real LLM call on a gig already flagged clearly off-target; a full
  4-check auto-fire gate and real per-source submit automation are
  explicitly named, deliberately separate, later epics — not silently
  folded into this one.
- A "Generate draft" button appears on green/yellow-tier dashboard rows
  only — never offered for a red-tier gig the backend would reject
  anyway.
- 55 new tests (508 total, 3 opt-in real-browser tests).


## [0.12.1] - 2026-08-12

### Fixed

- **`security-hardening` epic — two confirmed pre-launch findings from
  the security audit.** (1) On Windows, the vault key and all encrypted
  data resolved to the identical default directory, defeating the
  encrypted-local-storage epic's core security property — the key's
  Windows fallback now resolves to a genuinely separate directory, with
  a new test asserting this can't silently regress, plus a non-blocking
  warning if the two ever collide for any reason (including a user
  setting both XDG override vars to the same value themselves). (2) The
  resume/link ingestion feature's link-fetching had zero SSRF
  protection — it now resolves every hostname via real DNS before
  fetching and blocks loopback/link-local (including the cloud metadata
  IP)/RFC1918 targets (with IPv4-mapped-IPv6 bypass addresses
  normalized first), enforces a 10-second timeout and a 5MB streaming
  response cap covering the ENTIRE fetch — including the body-streaming
  phase, not just getting response headers (a real gap a slow-trickle
  response could otherwise exploit, caught and fixed during this epic's
  own review) — and never echoes raw fetch-error detail back to the
  caller.
- 22 new tests (453 total, 3 opt-in real-browser tests).


## [0.12.0] - 2026-08-12

### Added

- **`adapter-batch-public-boards` epic.** Four new source adapters, ported
  from the owner's real legacy pipeline: **FractionalJobs**, **Fractionus**,
  and **FractionalFinders** (all public boards, `auth:"none"`, zero login —
  live-verified with 63/53/8 real listings respectively) follow the same
  fetch()+regex pattern as the existing BuiltIn adapter, not the legacy
  tool's heavier Playwright approach these sites don't actually need.
  **Wellfound** (`auth:"browser-session"`) extracts listings from the
  page's `__NEXT_DATA__` JSON via new recursive-walk logic, with its own
  dedicated Capture Login session (never reusing GoFractional's, unlike
  the legacy tool). The three public adapters are enabled in the owner's
  real local config today; Wellfound is left unenabled pending a real
  Capture Login and a URL-scheme fix (see below).
- The owner's real local `config.json` now has 7 configured sources.
- 49 new tests (431 total, 3 opt-in real-browser tests).

### Known issue

- **Wellfound's board URLs from the legacy tool are dead** — both
  `/role/l/chief-technology-officer` and `/role/l/vp-of-engineering`
  return HTTP 404 today (confirmed live; the site was restructured since
  the legacy tool was built). The adapter's `__NEXT_DATA__`-extraction
  logic is real and tested, but against a clearly-labeled SYNTHETIC
  fixture, not real captured data — the real board URL still needs to be
  found before this adapter can actually run. Standing follow-up, not
  silently claimed as working.


## [0.11.0] - 2026-08-12

### Added

- **`electron-wrapper` epic.** An optional native-window runtime mode —
  `npm run electron` builds and opens gigradar as a real desktop app,
  alongside the existing (completely unchanged) `npm run dev`/`start`
  browser mode. Server code never runs inside Electron's own bundled Node
  runtime — the main process spawns the exact same `npm run start`
  command as a genuine child process and displays it in a window, so
  Electron's own runtime never needs to support `node:sqlite` directly.
  Live-verified on a real machine, not just reasoned through: the window
  opens with the real dashboard and real data, and shutdown cleanly kills
  the full process tree (a naive single-process kill was tested and
  found insufficient, since `next start` spawns a `next-server`
  grandchild — the process-group-kill design was validated by that real
  failure, not assumed).
- 6 new tests (388 total, 3 opt-in real-browser tests).


## [0.10.0] - 2026-08-12

### Added

- **`agent-integration` epic.** A real MCP server (`src/mcp/server.ts`,
  `@modelcontextprotocol/sdk`, stdio transport, `npm run mcp`) exposing 5
  tools — `list_gigs`, `get_gig`, `update_gig_status`, `get_status_summary`,
  `run_scan` — so any MCP client (Claude Desktop, Claude Code, or another)
  can work with a running gigradar instance directly: list/filter tracked
  gigs, change a gig's status, check setup status, or trigger a real scan.
  Every tool is a thin wrapper around the exact `src/lib` functions the
  dashboard and CLI already use — no parallel logic. `update_gig_status`
  enforces the real status enum at the tool's own schema boundary, before
  the handler ever runs. `get_status_summary` only ever reads the
  non-resolving config reader — a resolved secret can never cross this
  boundary.
- **`CLAUDE.md`** — this repo's first, a short pointer to
  `docs/ARCHITECTURE.md` plus the core/user-layer boundary and
  secret-handling rules stated plainly.
- **`docs/mcp-setup.md`** — copy-pasteable MCP client config for both
  Claude Desktop and Claude Code, written against the real shipped tool
  names.
- `src/app/status-strip.ts` relocated to `src/lib/status/` so both the
  dashboard and the new MCP server import the same logic from one neutral
  location, rather than the MCP layer reaching sideways into `src/app`.
- 15 new tests (382 total, 3 opt-in real-browser tests).

## [0.9.1] - 2026-08-12

### Fixed

- **`npm run radar` never actually ran anything.** `runRadar()` was fully
  built and tested since the very first epic, but the CLI entrypoint at
  the bottom of `src/lib/apply/runner.ts` was left as an unimplemented
  `TODO(build)` stub — the script exited 0 having done nothing. Found
  while producing a real, populated dashboard screenshot for this
  project's GitHub Pages site. Now loads the local config, runs one real
  scan, and prints passers + any per-source errors. Source registration
  (`registerSource()`) happens inside the CLI-only code path, not at
  module scope, so `runner.test.ts`'s network-free test doubles (registered
  under the same ids as the real adapters) don't collide with the real ones.

### Added

- A GitHub Pages site (`docs/index.html`) — the project's public landing
  page, once the repo is public: features, a real dashboard screenshot,
  a 4-step "how it works," and an OSS/license section.

## [0.9.0] - 2026-08-12

### Added

- **`profile-overview-ingestion` epic.** A shared nav header (Dashboard /
  Config) and a dashboard status strip — sources configured, profile
  completeness, and last scan time — so the two existing pages are
  actually connected and show real status at a glance.
- **Resume/link → Profile skills ingestion.** An "Extract from
  resume/link" control in `/config`'s Profile section: upload a resume
  (PDF or plain text) and/or paste public links (GitHub, portfolio),
  and Claude's API extracts `{roles, skills}`, merged (case-insensitive,
  deduplicated) into the existing draft — never a silent overwrite,
  nothing persisted until the user's own explicit Save. gigradar's first
  external API dependency (`@anthropic-ai/sdk`) and first LLM use,
  entered as an explicit, per-use, opt-in action.
- The Anthropic API key gets its own UI field (writes to `.env`,
  encrypted at rest) rather than requiring a hand-edited dotfile — a real
  gap caught during design review: the epic's own "no hand-editing"
  north star would otherwise have been violated by its own headline
  feature.
- Uploaded resume content and fetched link text are processed in-memory
  only for the duration of the extraction call and never written to
  disk — a deliberate scope decision that avoids a new sensitive-file
  storage surface entirely.
- Link fetching strips `<script>`/`<style>` element content (not just
  tags) before extracting visible text, and detects known login-wall
  signatures (e.g. LinkedIn) rather than a false-positive-prone
  page-length heuristic — LinkedIn is explicitly documented as not
  reliably supported in v1.
- 59 new tests (367 total, 3 opt-in real-browser/API tests).

## [0.8.0] - 2026-08-11

### Added

- **`encrypted-local-storage` epic — encryption-at-rest by default.**
  `config.json`, `.env`, and every captured browser session-state file
  are now encrypted at rest with AES-256-GCM (`src/lib/security/vault.ts`,
  `node:crypto` only, zero new dependencies), replacing the prior
  `0600`-permissions-only protection. The encryption key lives in a
  separate directory (`XDG_CONFIG_HOME`) from the data it protects
  (`XDG_DATA_HOME`) — never next to it. Existing plaintext files migrate
  transparently and automatically on next read; no manual step required.
  A corrupted or tampered file throws a specific, distinct error rather
  than failing silently or looking like "missing." Losing the key file is
  real, permanent, unrecoverable data loss for what it protects — accepted
  as a tradeoff for this simpler pass, but never silent: losing the key
  while encrypted data still exists throws a specific, actionable error
  rather than silently minting an orphan key. Threat model: this protects
  against accidental exposure through channels that don't respect OS file
  permissions (a stray `git add`, an over-broad backup/sync tool, casual
  browsing by another local account) — it does not protect against
  anything with the same OS-user access gigradar itself runs as. Scoped to
  config/secrets/session files only; the SQLite gig database is unchanged
  (lower sensitivity class, not credentials). An OS-keychain-backed
  design is a deliberately deferred, separate follow-up.
- Went through a full grill (4 findings) + collaborative review (7
  findings) pass before any code was written — including catching a real
  bug before it happened: a naive migrate-on-read implementation would
  have silently broken `save.ts`'s existing "a validation failure leaves
  the file completely untouched" guarantee.
- 34 new tests (278 total, 3 opt-in real-browser tests).

## [0.7.0] - 2026-08-11

### Added

- **`role-templates` epic.** Five generic fractional C-suite role
  templates (CTO, COO, CFO, CMO, CPO) — a "Start from a template" picker
  in `/config`'s role-area section, populating `coreTitles`/`keywords`/
  `redKeywords` with real, thought-through content, including genuine
  title-abbreviation traps (e.g. CMO ↔ Chief Medical Officer, CPO ↔ Chief
  Procurement Officer) as `redKeywords` so tiering doesn't misclassify.
- 17 new tests (222 total, 3 opt-in real-browser tests).

## [0.6.0] - 2026-08-11

### Added

- **`session-capture-ui` epic — guided login through the UI.** A
  "Capture login" button per browser-session source in the config
  editor: opens a real headed Chromium window, you log in normally, click
  "I'm done," and gigradar saves an origin-scoped, sanity-checked,
  atomically-written, `0600`-permissioned session file — no more manual
  `playwright-cli` CLI dance (kept documented as a fallback).
- `src/lib/auth/session-capture.ts` — a genuinely new pattern for this
  codebase: a `globalThis`-pinned capture-session map that survives
  Next.js dev's Hot Module Reloading (a real, previously-undocumented
  failure mode caught during design review before any code was written).
- Shared `src/lib/sources/origins.ts` registry — `gofractional.ts`/
  `ateam.ts`'s origin allowlists extracted to one source of truth, reused
  by both the adapters and the new capture mechanism.
- 44 new tests (205 total, 3 opt-in real-browser integration tests).

### Fixed

- A real hang in `finishCapture()`/`cancelCapture()`/the idle timeout,
  found during real-browser integration testing:
  `browser.removeAllListeners("disconnected")` was also stripping
  Playwright's own internal listener that `browser.close()` depends on to
  resolve — invisible to mocked tests alone.

## [0.5.0] - 2026-08-11

### Added

- **`dashboard-config-ui` epic — gigradar's first UI.** A Next.js 15
  app-router dashboard (Tailwind v4) reading the SQLite store: tier tabs,
  status filters, search, sortable results, and status-change actions
  that actually persist across a production build (a real
  `revalidatePath()` gotcha was caught and regression-tested, not just
  assumed away).
- **Secret-safe config write path** (`src/lib/config/save.ts`) — always
  re-reads raw `config.json` directly; never touches `loadConfig()`'s
  resolved output, so an `env:` reference can never be overwritten with
  its real secret value. First-run (no `config.json` yet) is
  ENOENT-tolerant, not a hard error.
- **Config editing UI** (`/config`) — a real form for Profile/Needs/
  Sources/RoleArea/schedule, with a key/value pairs editor for source
  settings instead of a raw JSON textarea, so a user can configure
  gigradar without ever hand-editing JSON.
- Localhost-only binding by default (`-H 127.0.0.1` on `dev`/`start`) —
  no LAN exposure of pipeline/config data from an unauthenticated
  dev/prod server.
- 31 new tests (158 total).

### Deferred

- Guided browser-session login/session-capture UI and role/engagement
  templates were both scoped out of this epic (confirmed/cut during
  planning review) to keep it honestly sized — each becomes its own
  small follow-on epic.

## [0.4.0] - 2026-08-11

### Added

- **`browser-session-auth` epic.** A generic `auth:"browser-session"`
  mechanism (`src/lib/auth/browser-session.ts`, real `playwright`
  dependency) for sources needing a logged-in session rather than an API
  key. Mandatory per-source origin-scoping filters a storageState file
  down to only that source's own domains before it ever reaches a browser
  context — a real storageState file can carry many unrelated sites'
  sessions (one covers 23 origins including Google SSO); loading it
  unscoped would leak unrelated credentials.
- Real, live-verified **GoFractional** adapter (20 real gigs confirmed via
  a live run) — headed Chromium + a valid stored session, with no
  privilege escalation needed, contrary to the legacy tool's more
  elaborate approach.
- **A.Team** adapter, built on the identical mechanism, code- and
  fixture-tested; live verification is explicitly deferred (its stored
  session is logged out — re-authentication is a standing owner follow-up,
  not a blocker).
- 28 new tests (127 total).

### Changed

- Extracted `env:`-reference string resolution in
  `src/lib/config/load.ts` into a reusable `resolveEnvString()`, shared
  between API-key and browser-session-path resolution.

## [0.3.0] - 2026-08-11

### Added

- **`local-secrets-config-storage` epic.** A local `config.json` +
  `.env` loading layer (`src/lib/config/`), both stored outside the repo
  tree in the same XDG data directory the persistence layer already
  resolves for the SQLite DB — never relying on `.gitignore` alone.
- `env:`-prefixed `SourceConfig.settings` values (e.g.
  `"env:BRAINTRUST_API_KEY"`) resolve against `.env` at load time; a
  referenced-but-unset var throws naming the var, never a value. Resolved
  secrets are never logged, never appear in error messages, and the loaded
  `Config` is never serialized wholesale.
- `config.example.json` / `.env.example` templates at the repo root,
  schema-checked against the real loader so they can't silently drift.
- 20 new tests (72 total), including a real `git check-ignore` subprocess
  check and a file-permission (`0600`) warning path.

## [0.2.0] - 2026-08-11

### Added

- **`find-pipeline-foundation` epic.** Real SQLite-backed persistence
  (`src/lib/store/`) replacing the previous in-memory-only dedup — WAL mode,
  a single shared connection, and a delisting-detection algorithm that only
  flags a gig unavailable when its source is confirmed still working.
- Real, live `Source` adapters for **Braintrust** and **BuiltIn** (both
  public boards, no login required), each with fixture-based unit tests and
  a confirmed one-time live verification run.
- **Role-area tiering** (`src/lib/matching/tiering.ts`) — green/yellow/red
  classification wired into `runRadar()` after the existing gate, driven by
  a user-supplied `RoleAreaConfig` (never hardcoded keywords).
- Full test coverage for all of the above: 43 tests across 6 files, zero
  live-network calls in the automated suite.

### Changed

- `runRadar()` now persists every scan through the new store instead of an
  in-memory `Set`, and stamps a `tier` onto each `MatchResult`.
