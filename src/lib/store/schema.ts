// Single-table schema for persisted gigs.
//
// No migrations framework yet — this is idempotent (IF NOT EXISTS) and safe
// to run on every connection open. If the shape ever needs to change under
// existing data, add PRAGMA user_version-guarded ALTER TABLE steps here
// rather than editing the CREATE TABLE below out from under existing DBs.
export const TRACKER_RUNS_SQL = `
CREATE TABLE IF NOT EXISTS tracker_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tracker_id TEXT NOT NULL,
  ran_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'partial', 'parse-failed', 'needs-sign-in', 'needs-human', 'failed')),
  summary TEXT,
  error TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_tracker_runs_tracker ON tracker_runs(tracker_id, id);
`;

export const SOURCE_RUNS_SQL = `
CREATE TABLE IF NOT EXISTS source_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  cycle_id INTEGER,
  ran_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'partial', 'headless-blocked', 'needs-sign-in', 'failed')),
  fetched INTEGER,
  new INTEGER,
  passed INTEGER,
  complete INTEGER CHECK (complete IN (0, 1)),
  error_class TEXT,
  -- An agent-attested T3-tab visit (#506): 'agent', the tab and the last
  -- listing it read (URLs the agent gives, never page text). Also added by
  -- db.ts's ensureColumn() for a pre-existing DB.
  attested_by TEXT,
  tab_url TEXT,
  listings_seen INTEGER,
  last_listing_url TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_source_runs_source ON source_runs(source_id, ran_at);
`;

export const MARKET_FORENSICS_SCHEMA_SQL = `
-- Market Forensics (analytics-only repost chain tracker + scam incident ledger).
-- No person's name or email is stored; verified = 1 only with an evidence excerpt or URL.
-- Strictly analytics_only = 1: never gates or blocks re-applying.
CREATE TABLE IF NOT EXISTS repost_chains (
  chain_key TEXT PRIMARY KEY,
  company TEXT NOT NULL,
  norm_company TEXT NOT NULL,
  title TEXT NOT NULL,
  norm_title TEXT NOT NULL,
  entity_kind TEXT NOT NULL DEFAULT 'employer'
    CHECK (entity_kind IN ('employer', 'staffing_agency', 'aggregator', 'platform_harvester')),
  listing_count INTEGER NOT NULL DEFAULT 1,
  distinct_url_count INTEGER NOT NULL DEFAULT 1,
  same_board_repost_count INTEGER NOT NULL DEFAULT 0,
  reappeared_count INTEGER NOT NULL DEFAULT 0,
  unavailable_count INTEGER NOT NULL DEFAULT 0,
  applications_count INTEGER NOT NULL DEFAULT 0,
  response_count INTEGER NOT NULL DEFAULT 0,
  interview_count INTEGER NOT NULL DEFAULT 0,
  rejection_count INTEGER NOT NULL DEFAULT 0,
  evicted_duplicate_count INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  days_span INTEGER NOT NULL DEFAULT 0,
  avg_days_between_reposts REAL,
  analytics_only INTEGER NOT NULL DEFAULT 1 CHECK (analytics_only IN (0, 1)),
  notes TEXT,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_repost_chains_norm_company ON repost_chains(norm_company);
CREATE INDEX IF NOT EXISTS idx_repost_chains_entity_kind ON repost_chains(entity_kind);
CREATE INDEX IF NOT EXISTS idx_repost_chains_distinct_url_count ON repost_chains(distinct_url_count DESC);

CREATE TABLE IF NOT EXISTS repost_chain_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_key TEXT NOT NULL REFERENCES repost_chains(chain_key) ON DELETE CASCADE,
  gig_key TEXT,
  source_id TEXT NOT NULL,
  external_id TEXT,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT,
  unavailable_since TEXT,
  reappeared_at TEXT,
  applied_at TEXT,
  application_stage TEXT,
  evicted_reason TEXT,
  UNIQUE(chain_key, url)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_repost_chain_members_chain ON repost_chain_members(chain_key);
CREATE INDEX IF NOT EXISTS idx_repost_chain_members_gig ON repost_chain_members(gig_key);

CREATE TABLE IF NOT EXISTS scam_incidents (
  id TEXT PRIMARY KEY,
  occurred_at TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN (
    'platform_harvest',
    'ghost_repost_loop',
    'impersonation',
    'fabricated_company',
    'pay_to_play',
    'confidential_mode_phish',
    'agency_blast_ring',
    'unnamed_mandate_blast',
    'aggregator_mislabel'
  )),
  entity_name TEXT NOT NULL,
  sender_domain TEXT,
  platform_funnel_source TEXT,
  platform_funnel_target TEXT,
  gig_key TEXT,
  url TEXT,
  summary TEXT NOT NULL,
  evidence_excerpt TEXT,
  source_channel TEXT NOT NULL DEFAULT 'email'
    CHECK (source_channel IN ('email', 'linkedin', 'board', 'manual', 'scan')),
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_scam_incidents_category ON scam_incidents(category);
CREATE INDEX IF NOT EXISTS idx_scam_incidents_entity ON scam_incidents(entity_name);
CREATE INDEX IF NOT EXISTS idx_scam_incidents_occurred ON scam_incidents(occurred_at DESC);

CREATE TABLE IF NOT EXISTS counterparty_verifications (
  entity_key TEXT PRIMARY KEY,
  domain TEXT,
  entity_name TEXT,
  verdict TEXT NOT NULL DEFAULT 'unknown'
    CHECK (verdict IN ('verified', 'caution', 'high_risk', 'unknown')),
  risk_score INTEGER NOT NULL DEFAULT 0,
  signals_json TEXT NOT NULL DEFAULT '[]',
  rdap_created_at TEXT,
  rdap_country TEXT,
  checked_at TEXT NOT NULL,
  user_disposition TEXT CHECK (user_disposition IS NULL OR user_disposition IN ('dismissed', 'blocked')),
  disposition_note TEXT,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_counterparty_verifications_domain ON counterparty_verifications(domain);
CREATE INDEX IF NOT EXISTS idx_counterparty_verifications_verdict ON counterparty_verifications(verdict);
`;

export const PROFILE_SNAPSHOTS_SQL = `
CREATE TABLE IF NOT EXISTS profile_snapshots (
  id INTEGER PRIMARY KEY,
  account_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  view TEXT NOT NULL CHECK (view IN ('public', 'preview', 'client', 'editor', 'pro')),
  taken_at TEXT NOT NULL,
  snapshot TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_profile_snapshots_account
  ON profile_snapshots(account_id, platform, view, taken_at, id);
`;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS private_incidents (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL CHECK(json_valid(payload))
) STRICT;

CREATE TABLE IF NOT EXISTS session_health (
  backend TEXT NOT NULL,
  source_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK(status IN ('live','expiring','expired','challenge')),
  checked_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS daily_report_snapshots (
  day TEXT PRIMARY KEY, generated_at TEXT NOT NULL, model_version INTEGER NOT NULL, model_json TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS scheduled_apply_runs (
  local_day TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS gigs (
  key               TEXT PRIMARY KEY,   -- \`\${sourceId}:\${externalId}\`, see gigKey()
  source_id         TEXT NOT NULL,
  external_id       TEXT NOT NULL,
  title             TEXT NOT NULL,
  company           TEXT,
  url               TEXT NOT NULL,      -- always the real listing url (see ARCHITECTURE.md)
  rate_min          REAL,
  rate_max          REAL,
  comp_anomaly      TEXT,
  priority_level    TEXT,
  priority_reasons  TEXT,
  rate_unit         TEXT,               -- 'hour' | 'month' | 'year'
  weekly_hours      REAL,
  remote            INTEGER,            -- 0/1, nullable (unknown != false)
  contract_to_hire  INTEGER,            -- 0/1, nullable
  employment_type   TEXT,               -- 'contract' | 'fractional' | 'full-time', nullable (no explicit source signal); see db.ts's ensureColumn() for the ALTER TABLE path this same column needs on a pre-existing DB
  stage             TEXT,               -- 'fresh' | 'stale' | 'proposed' | 'unknown'
  posted_at         TEXT,               -- ISO date, as reported by the source
  closes_at         TEXT,               -- ISO date or datetime the listing closes, only when the source states one (PANT-1910); see db.ts's ensureColumn()
  apply_url         TEXT,               -- off-site apply URL a posting links to, when shown (PANT-1960); see db.ts's ensureColumn()
  location          TEXT,               -- where the board says the work is, as written, when shown (PANT-3060); see db.ts's ensureColumn()
  paywalled         INTEGER,            -- 1 when the board required payment to see or apply (PANT-1965), else NULL; see db.ts's ensureColumn()
  visible_browser_only INTEGER,         -- 1 when the board's listing page sits behind a verification check (PANT-3142), else NULL; see db.ts's ensureColumn()
  how_to_apply      TEXT,               -- JSON HowToApplyAction[] for a local opening, each action only with evidence (PANT-3982), else NULL; see db.ts's ensureColumn()
  posting_details   TEXT,               -- JSON {pay?, engagementType?} an agent read on the live page (#657); a scan with neither keeps them; see db.ts's ensureColumn()
  board_match_score REAL,               -- the board's own resume match score (0-100), only for boards that rank against a stored resume (PANT-1961); never gates; see db.ts's ensureColumn()
  board_match_source TEXT,              -- the source id of the board that gave board_match_score (it differs from source_id when the board's listing merged into another source's gig)
  description       TEXT,
  raw               TEXT,               -- JSON-stringified original payload, for debugging
  tier              TEXT                -- 'green' | 'yellow' | 'red', nullable (not yet classified); see matching/tiering.ts
                      CHECK (tier IS NULL OR tier IN ('green', 'yellow', 'red')),
  matched_profile_ids TEXT,             -- JSON-stringified string[] of EngagementProfile.id -- nullable (not yet classified); see db.ts's ensureColumn() for the ALTER TABLE path this same column needs on a pre-existing DB
  matched_group_ids TEXT,               -- JSON-stringified string[] of GroupConfig.id -- nullable (not yet evaluated against groups, or evaluated and cleared none); multi-group-architecture epic, mirrors matched_profile_ids exactly; see db.ts's ensureColumn()
  matched_group_tiers TEXT,             -- JSON-stringified Record<groupId, Tier> -- every group's OWN tier result, independent of whether that group's gate passed; nullable; see db.ts's ensureColumn()
  ai_flags          TEXT,               -- JSON-stringified Record<groupId, {confirmed, reason}> -- ai-match-verification epic; nullable (no group had aiVerify on, or ran with no LLM credential); see db.ts's ensureColumn()
  match_score       REAL,               -- primary in-scope group's MatchResult.score (0-1); customizable-tier-scoring epic; nullable (not yet computed); see db.ts's ensureColumn()
  matched_group_scores TEXT,            -- JSON-stringified Record<groupId, number> -- every in-scope group's OWN score, independent of pass/fail; nullable; see db.ts's ensureColumn()
  status            TEXT NOT NULL DEFAULT 'new'
                      CHECK (status IN ('new', 'applied', 'interview', 'archived', 'ignored')),
  outcome_reason    TEXT,
  outcome_source    TEXT,
  outcome_note      TEXT,               -- freeform, usually the platform's own raw status-label text; nullable
  first_seen        TEXT NOT NULL,      -- ISO datetime, set once, never overwritten
  last_seen         TEXT NOT NULL,      -- ISO datetime, bumped every scan the gig appears in
  unavailable_since TEXT,               -- ISO datetime, null while believed available
  reappeared_at     TEXT,               -- ISO datetime of the most recent reappearance, if any
  closed_as         TEXT,               -- how a scan closed this gig (#700): 'missing', or 'said-closed:<source id>' for the source whose page said so; NULL = closed before the column existed, the note tells (closingKind() in gigs.ts); see db.ts's ensureColumn()
  page_read_at      TEXT                -- ISO datetime a scan last asked for the posting's own page to learn whether it is open (#700); see db.ts's ensureColumn()
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_gigs_source_external ON gigs(source_id, external_id);
CREATE INDEX IF NOT EXISTS idx_gigs_status ON gigs(status);
CREATE INDEX IF NOT EXISTS idx_gigs_unavailable ON gigs(unavailable_since);
CREATE TABLE IF NOT EXISTS gig_aliases (
  alias_key TEXT PRIMARY KEY,
  gig_key TEXT NOT NULL REFERENCES gigs(key),
  source_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  url TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_gig_aliases_gig ON gig_aliases(gig_key);

CREATE TABLE IF NOT EXISTS gig_merges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  keep_key TEXT NOT NULL,
  duplicate_key TEXT NOT NULL,
  merged_at TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  undone_at TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS scheduling_requests (
  id INTEGER PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('mail', 'board')),
  account TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  gig_key TEXT REFERENCES gigs(key) ON DELETE SET NULL,
  source_id TEXT,
  sender TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  meeting_type TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'drafted', 'answered', 'sending', 'sent', 'check-send')),
  draft TEXT,
  delivery_ref TEXT,
  -- Backlog triage (PANT-3577, scheduling/triage.ts): 'answered', 'stale' or
  -- 'owes-reply', when it was decided, and for 'owes-reply' a suggested
  -- reply. Nothing sends triage_draft: the send path only sends \`draft\`
  -- on a 'drafted' row, so a triage draft is text for the owner to send or
  -- adapt.
  triage TEXT CHECK (triage IN ('answered', 'stale', 'owes-reply')),
  triage_reason TEXT,
  triaged_at TEXT,
  triage_draft TEXT,
  UNIQUE(channel, account, thread_id, message_id)
);

CREATE TABLE IF NOT EXISTS scheduling_send_log (
  id INTEGER PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES scheduling_requests(id),
  attempted_at TEXT NOT NULL,
  mode TEXT NOT NULL,
  result TEXT NOT NULL
);

-- Messages filed with Votum for the owner's passkey approval (PANT-3743, src/lib/outreach/approval.ts).
-- One row per request: the same draft gives the same row. A row never goes back from released.
CREATE TABLE IF NOT EXISTS outreach_messages (
  id INTEGER PRIMARY KEY,
  draft_key TEXT NOT NULL,           -- hash over what is sent, where, and the conversation it answers
  attempt INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('scheduling', 'assessment', 'draft')),
  source_ref TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('on-approval', 'auto')),
  opening TEXT NOT NULL,             -- JSON, exactly as Votum gets it
  about TEXT,                        -- JSON, the companies and gigs named for a draft, for the scam check at the release
  subject_hash TEXT,
  state TEXT NOT NULL CHECK (state IN ('filing', 'waiting', 'approved', 'refused', 'ended', 'releasing', 'released', 'sent', 'failed', 'unknown')),
  reason TEXT,
  reference TEXT,
  reported INTEGER NOT NULL DEFAULT 0,
  owner_choice TEXT CHECK (owner_choice IN ('release', 'drop')), -- what the owner said about a held reply
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (draft_key, attempt)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_outreach_messages_source ON outreach_messages(source, source_ref);

-- Outreach approval was switched on, kept outside the config (src/lib/outreach/marker.ts). Only switching it off empties this.
CREATE TABLE IF NOT EXISTS outreach_approval_marker (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  setting TEXT NOT NULL              -- JSON, as in the config
) STRICT;

CREATE TABLE IF NOT EXISTS inbox_followups (
  mailbox TEXT NOT NULL,
  message_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  subject TEXT,
  received_at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  action TEXT,
  mail_outcome TEXT,
  closure_checked INTEGER NOT NULL DEFAULT 0,
  sender_domain TEXT,
  gig_key TEXT REFERENCES gigs(key) ON DELETE SET NULL,
  PRIMARY KEY (mailbox, message_id)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_followups_gig ON inbox_followups(gig_key, received_at);
CREATE INDEX IF NOT EXISTS idx_followups_thread ON inbox_followups(mailbox, thread_id, received_at);

-- LLM-drafted applications (assisted-apply-drafting epic,
-- draft-generation-foundation story). One row per gig, keyed by the SAME
-- gig_key gigs.key uses -- the FK is real, not just documented: PRAGMA
-- foreign_keys=ON (see db.ts) rejects an insert whose gig_key doesn't exist
-- in gigs. status is deliberately separate from gigs.status: a gig can have
-- a draft long before, or without ever, being marked "applied" -- see
-- store/drafts.ts's markDraftSubmitted() for the one transition (draft
-- 'submitted' + gig 'applied') that keeps both in sync, atomically.
CREATE TABLE IF NOT EXISTS draft_phrase_removals (
  gig_key TEXT NOT NULL REFERENCES gigs(key) ON DELETE CASCADE,
  phrase TEXT NOT NULL,
  PRIMARY KEY (gig_key, phrase)
) STRICT;

CREATE TABLE IF NOT EXISTS avenues (
  starter_key TEXT UNIQUE,
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  item TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS content_items (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  source TEXT NOT NULL,
  item_json TEXT NOT NULL,
  UNIQUE (source, hash)
);

CREATE TABLE IF NOT EXISTS application_drafts (
  gig_key      TEXT PRIMARY KEY REFERENCES gigs(key),
  content      TEXT NOT NULL,      -- JSON-stringified DraftContent ({coverText, answers})
  status       TEXT NOT NULL DEFAULT 'draft'
                 -- 'submitting' (graduated-auto-fire-trust epic): the brief
                 -- window between a SubmitAdapter call starting and either
                 -- markDraftSubmitted()/markDraftFailed() resolving it -- see
                 -- db.ts's ensureDraftsSubmittingStatus() for the CHECK-
                 -- constraint rebuild this same value needs on a pre-existing
                 -- DB (SQLite can't ALTER a CHECK constraint in place).
                 CHECK (status IN ('draft', 'approved', 'rejected', 'submitted', 'submitting')),
  generated_at TEXT NOT NULL,      -- ISO datetime, set on every saveDraft() (including regeneration)
  approved_at  TEXT,               -- ISO datetime, set when status -> 'approved'
  submitted_at TEXT                -- ISO datetime, set when status -> 'submitted'
) STRICT;

-- submitted_precision: how precise a known submitted_at is (#501): 'instant', or 'day' for a
-- date-only value stored as the start of that day in profile.timezone.
-- date_known still says whether any date is known. Also added by db.ts's
-- ensureColumn(); rows from before it read as 'instant'.
-- Where it was found and where it was sent (PANT-3110): a platform id or
-- 'unknown', and a JSON array of platformForUrl() ids, entry hop first.
-- tags_provenance says what they were read from ('recorded' when set at
-- record time). channel stays the raw evidence. NULL on rows from before
-- them until the backfill. Also added by db.ts's ensureColumn().
CREATE TABLE IF NOT EXISTS applications (
  gig_key TEXT PRIMARY KEY REFERENCES gigs(key),
  channel TEXT NOT NULL,
  resume_used TEXT,
  cover_letter_used TEXT,
  answer_set_used TEXT,
  answers_used TEXT,
  confirmation TEXT,
  submitted_at TEXT NOT NULL,
  -- The applications ledger (#288): the application's current stage (see
  -- application-stages.ts's APPLICATION_STAGES) and when it last moved.
  -- Both are also added by db.ts's ensureColumn() for a pre-existing DB.
  stage TEXT NOT NULL DEFAULT 'applied',
  stage_updated_at TEXT,
  -- 0 when the application was found on a board's tracker that does not
  -- say when it was sent (#289): submitted_at is then when gigradar first
  -- saw it, and it is left out of per-day counts and the daily cap.
  date_known INTEGER NOT NULL DEFAULT 1,
  -- The address the application was sent from (#294), lower-cased; null
  -- when nobody knows. Also added by db.ts's ensureColumn().
  sent_from TEXT,
  -- The application's message thread on the board (#290), as a tracker
  -- read it: when the company last wrote, and whether the applicant has
  -- written back since (1/0). Both NULL when no thread is known. Times
  -- only, never a message.
  last_inbound_message_at TEXT,
  replied_since_inbound INTEGER,
  -- Where it was sent (#367): the employer ATS job URL and the board
  -- listing it was found on, when known, so a later check from any
  -- channel matches on either. Also added by db.ts's ensureColumn().
  ats_url TEXT,
  board_url TEXT,
  -- The tailored resume that was sent (PANT-2013): tailored_resumes.id,
  -- whose row holds the exact Markdown, PDF and graph citations. NULL when
  -- the resume was a stored file or is unknown. Also added by db.ts's
  -- ensureColumn().
  tailored_resume_id INTEGER,
  submitted_precision TEXT NOT NULL DEFAULT 'instant' CHECK (submitted_precision IN ('instant','day')),
  discovery_board TEXT,
  apply_platforms TEXT,
  tags_provenance TEXT CHECK (tags_provenance IN ('recorded', 'backfill-channel', 'backfill-url', 'backfill-source', 'unknown')),
  -- How it was approached (PANT-3577), apart from where it was sent: see
  -- analytics/approach.ts. NULL until set or backfilled; approach_provenance
  -- 'recorded' is the owner's word, which a backfill never overwrites.
  approach TEXT CHECK (approach IN ('direct_outreach', 'platform_apply', 'referral', 'inbound')),
  approach_provenance TEXT CHECK (approach_provenance IN ('recorded', 'backfill-channel-map', 'backfill-interactions', 'backfill-channel', 'backfill-default'))
) STRICT;

-- Preserve known submission dates from before application recording existed.
INSERT INTO applications (gig_key, channel, submitted_at)
  SELECT gig_key, 'unknown', submitted_at FROM application_drafts
  WHERE status = 'submitted' AND submitted_at IS NOT NULL
  ON CONFLICT(gig_key) DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_applications_submitted_at ON applications(submitted_at);

-- One row per change of an application's stage, or per event that did not
-- move it (kind = 'event': "resume downloaded", "posting closed"). Append
-- only: application-stages.ts exports no update or delete. \`at\` is when it
-- happened or was observed; \`learned_from\` is where gigradar learned it
-- (tracker, mail, manual, apply-engine, import, scan, automation, cardea, migration);
-- \`evidence\` is a reference (a tracker row URL, a mail id, the board's own
-- label), never an answer or a secret.
CREATE TABLE IF NOT EXISTS application_stage_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  gig_key TEXT NOT NULL REFERENCES applications(gig_key),
  kind TEXT NOT NULL DEFAULT 'stage' CHECK (kind IN ('stage', 'event')),
  from_stage TEXT,
  to_stage TEXT NOT NULL,
  event TEXT,
  at TEXT NOT NULL,
  learned_from TEXT NOT NULL,
  evidence TEXT,
  recorded_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_stage_history_gig ON application_stage_history(gig_key, id);
CREATE INDEX IF NOT EXISTS idx_stage_history_stage ON application_stage_history(to_stage, at);

-- One row per run of a status tracker (#289), ok or not: what it changed,
-- or why it could not run. The daily sync and the dashboard read the
-- latest row per tracker. \`summary\` is counts and gig keys only.
${TRACKER_RUNS_SQL}

-- One row per enabled source per runRadar() call: whether that board was
-- read, how many gigs it gave, and whether the source says it read every
-- page (\`complete\`, NULL when it can't tell). A headless 403/429 or a
-- verification page is 'headless-blocked', never 'failed': it says nothing
-- about the owner's signed-in board. \`error_class\` is a core string,
-- never a raw message or page text. \`cycle_id\` points at scan_cycles
-- when the caller recorded one.
${SOURCE_RUNS_SQL}

-- What a board's applications list said, and when (#302): the rows of one
-- read, as JSON, whether gigradar fetched the page or the rows were
-- imported from another browser. Stage history can be rebuilt from these
-- in date order. A read identical to the tracker's previous one only moves
-- \`last_seen_at\`. This is the owner's own application list in the
-- owner's own database; it is never logged or returned in a run summary.
CREATE TABLE IF NOT EXISTS weekly_reviews (
  slot TEXT PRIMARY KEY,
  taken_at TEXT NOT NULL,
  review TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS weekly_review_actions (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open', 'done', 'dismissed')),
  action TEXT NOT NULL
);
-- #661 board care: the weekday each account is checked on, every check
-- (its result as JSON), and each fix or owner task with its status. Item
-- ids are stable hashes, so a finding seen again keeps its status.
CREATE TABLE IF NOT EXISTS board_care_rota (
  account_id TEXT PRIMARY KEY,
  weekday TEXT NOT NULL,
  assigned_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS board_care_checks (
  id INTEGER PRIMARY KEY,
  account_id TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  result TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_board_care_checks_account ON board_care_checks(account_id, checked_at);
CREATE TABLE IF NOT EXISTS board_care_items (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('fix', 'owner')),
  created_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open', 'applied', 'approved', 'done', 'dismissed', 'resolved')),
  updated_at TEXT NOT NULL,
  item TEXT NOT NULL
);

${PROFILE_SNAPSHOTS_SQL}

CREATE TABLE IF NOT EXISTS tracker_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tracker_id TEXT NOT NULL,
  taken_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  via TEXT NOT NULL CHECK (via IN ('fetch', 'import')),
  row_count INTEGER NOT NULL,
  rows TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_tracker_snapshots_tracker ON tracker_snapshots(tracker_id, id);

-- Read-only observations from the account owner's browser.
CREATE TABLE IF NOT EXISTS platform_watch_captures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('navigation', 'program', 'notifications', 'changelog')),
  url TEXT NOT NULL,
  taken_at TEXT NOT NULL,
  items TEXT NOT NULL,
  changes TEXT NOT NULL,
  UNIQUE (account_id, platform, kind, url, taken_at)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_platform_watch_account ON platform_watch_captures(account_id, platform, taken_at DESC, id DESC);

-- The durable once-a-day claim of the scheduler's tracker sync, like
-- scheduled_apply_runs.
CREATE TABLE IF NOT EXISTS tracker_sync_days (
  local_day TEXT PRIMARY KEY
) STRICT;

-- One row per read of a connected mailbox (#294), ok or not: the daily
-- mail sweep, a scan's sweep, and the setup wizard's "verify" all write
-- here, and the config page and dashboard read the latest row per source.
-- \`mailbox\` is the address the provider reported; \`error\` is a
-- src/lib-authored message, never mail text or a config value.
CREATE TABLE IF NOT EXISTS mailbox_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  mailbox TEXT,
  ran_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'needs-sign-in', 'failed')),
  error TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_mailbox_runs_source ON mailbox_runs(source_id, id);

-- The Gmail sweep's memory of messages it already read (#454): a message
-- read within the last day is not fetched again, so a noisy newsletter is
-- not re-read on every scan. Ids only, never mail text.
CREATE TABLE IF NOT EXISTS mailbox_seen_ids (
  mailbox TEXT NOT NULL,
  message_id TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (mailbox, message_id)
) STRICT;

-- How far each recurring Gmail pass has read one account (#463), so the
-- next pass asks only for newer mail. \`account\` is the mailbox address for
-- the follow-up sweep and the source id for the digest pass.
-- \`read_through\` is when the last complete pass started; a pass that
-- failed partway does not move it. \`history_read_at\` is when the
-- follow-up sweep finished reading back to the oldest application.
CREATE TABLE IF NOT EXISTS mailbox_cursors (
  account TEXT NOT NULL,
  pass TEXT NOT NULL CHECK (pass IN ('followups', 'digest')),
  read_through TEXT NOT NULL,
  history_read_at TEXT,
  PRIMARY KEY (account, pass)
) STRICT;

-- The listings found in one digest email (#463). An email never changes, so
-- it is read and sent to the LLM once; a later scan takes the same listings
-- from here. JSON of Gig[], before the source's title filter.
CREATE TABLE IF NOT EXISTS digest_listings (
  source_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  gigs TEXT NOT NULL,
  read_at TEXT NOT NULL,
  PRIMARY KEY (source_id, message_id)
) STRICT;

-- Receipt filing (#295): every message gigradar moved out of an inbox, or
-- would move in a dry run. One row per message; \`message_id\` is the id
-- the sweep knows the message by (\`inbox_followups.message_id\`).
-- \`locator\` is what an undo needs to find the message again: the Gmail
-- label's id, or the mail's own Message-ID header for IMAP. \`detail\` is a
-- src/lib-authored message, never mail text. A row in state 'undone' or
-- 'kept' is never moved again.
CREATE TABLE IF NOT EXISTS mail_moves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  mailbox TEXT NOT NULL,
  message_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  gig_key TEXT,
  label TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('moved', 'undone', 'would-move', 'failed', 'kept')),
  locator TEXT,
  detail TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  recorded_at TEXT NOT NULL,
  moved_at TEXT,
  undone_at TEXT,
  UNIQUE (mailbox, message_id)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_mail_moves_state ON mail_moves(state, id);

-- The durable once-a-day claim of the scheduler's mail sweep, like
-- tracker_sync_days.
CREATE TABLE IF NOT EXISTS mail_sweep_days (
  local_day TEXT PRIMARY KEY
) STRICT;

CREATE TABLE IF NOT EXISTS board_message_threads (
  tracker_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  gig_key TEXT REFERENCES applications(gig_key) ON DELETE SET NULL,
  counterpart TEXT NOT NULL,
  company TEXT,
  url TEXT NOT NULL,
  last_message_at TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  excerpt TEXT,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (tracker_id, thread_id)
);

CREATE INDEX IF NOT EXISTS idx_board_message_threads_gig ON board_message_threads(gig_key);

CREATE TABLE IF NOT EXISTS application_deadlines (
  gig_key TEXT NOT NULL REFERENCES applications(gig_key),
  kind TEXT NOT NULL CHECK (kind IN ('assessment', 'reply', 'scheduled')),
  due_at TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('mail', 'tracker')),
  evidence TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (gig_key, kind, source)
) STRICT;

CREATE TABLE IF NOT EXISTS assessment_requests (
  source TEXT NOT NULL CHECK (source IN ('mail', 'tracker')),
  request_key TEXT NOT NULL,
  gig_key TEXT REFERENCES gigs(key),
  title TEXT,
  company TEXT,
  evidence TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  details TEXT NOT NULL,
  -- PANT-1966: where a mail invite came from, so a reply can go back in its thread; see db.ts's ensureColumn()
  mail_source_id TEXT,
  mail_account TEXT,
  thread_id TEXT,
  message_id TEXT,
  sender TEXT,
  received_at INTEGER,
  -- PANT-1966: the owner's recorded decision ('declined' | 'taken') and the reply sent for it
  decision TEXT,
  decided_at TEXT,
  reply_state TEXT,                -- 'sending' | 'sent' | 'check-send' | 'answered' (the owner replied by hand)
  reply_draft TEXT,
  reply_attempted_at TEXT,
  delivery_ref TEXT,
  PRIMARY KEY (source, request_key)
) STRICT;

CREATE TABLE IF NOT EXISTS application_confirmation_emails (
  mailbox TEXT NOT NULL,
  message_id TEXT NOT NULL,
  gig_key TEXT NOT NULL REFERENCES applications(gig_key),
  subject TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (mailbox, message_id)
) STRICT;

-- LLM-generated per-gig interview prep packets (career-crm epic,
-- prep-packet-mechanism story) -- fit/gap analysis + interview prep,
-- mirrors application_drafts's exact shape: one row per gig, keyed by the
-- SAME gig_key gigs.key uses, real FK enforcement. Insert-or-replace on
-- regeneration -- a stale prep packet is fully replaced, never appended
-- alongside the new one. No status column (unlike application_drafts) --
-- a prep packet has no approval/submission lifecycle of its own, it's
-- purely reference content the user reads.
CREATE TABLE IF NOT EXISTS interview_prep (
  gig_key      TEXT PRIMARY KEY REFERENCES gigs(key),
  content      TEXT NOT NULL,      -- JSON-stringified PrepPacketContent
  generated_at TEXT NOT NULL       -- ISO datetime, set on every saveInterviewPrep() (including regeneration)
) STRICT;

-- Interview rounds (#298): what happens to an application once the company
-- responds. One row per round; the people on it are kept on the row as
-- JSON ({name?, email?, title?}[]). \`starts_at\`/\`ends_at\` are UTC
-- instants and \`time_zone\` is the IANA zone the round was scheduled in;
-- a time is never stored without its zone (the CHECK below). \`outcome\`
-- is NULL until it is known. \`external_uid\` is the calendar event's UID
-- or \`mail-thread:<id>\`, so the same invite arriving again updates the
-- round. \`prep\` is that round's own prep packet (JSON RoundPrepContent).
-- \`evidence\` is a reference (a mail id), never an answer or a secret.
CREATE TABLE IF NOT EXISTS interview_rounds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  gig_key TEXT NOT NULL REFERENCES applications(gig_key),
  type TEXT NOT NULL,
  starts_at TEXT,
  ends_at TEXT,
  time_zone TEXT,
  people TEXT NOT NULL DEFAULT '[]',
  link TEXT,
  outcome TEXT,
  notes TEXT,
  debriefed_at TEXT,
  external_uid TEXT,
  source TEXT NOT NULL,
  evidence TEXT,
  prep TEXT,
  prep_generated_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (starts_at IS NULL OR time_zone IS NOT NULL)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_interview_rounds_gig ON interview_rounds(gig_key, starts_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_interview_rounds_uid ON interview_rounds(gig_key, external_uid)
  WHERE external_uid IS NOT NULL;

-- What was asked in a round, and what the applicant answered. A question
-- with an answer is also saved to answer memory (applicant_answers) under
-- \`answer_topic\`; one without stays here until it is answered.
CREATE TABLE IF NOT EXISTS interview_round_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  round_id INTEGER NOT NULL REFERENCES interview_rounds(id) ON DELETE CASCADE,
  question TEXT NOT NULL,
  answer TEXT,
  answer_topic TEXT,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_interview_round_questions_round ON interview_round_questions(round_id, id);

-- Append-only audit trail of every evaluateAutoFire() decision, fire or not
-- (graduated-auto-fire-trust epic). One gig can accumulate many rows over
-- time (re-evaluated each cycle until it fires or leaves rotation) -- no
-- PRIMARY KEY on gig_key. rule_snapshot freezes the AutoFireRuleConfig
-- values in effect AT DECISION TIME, so a later config edit can never
-- retroactively change what an old audit row claims fired under -- see
-- design-discussion.md's "config drift" risk in the epic's docs.
CREATE TABLE IF NOT EXISTS autofire_decisions (
  gig_key       TEXT NOT NULL REFERENCES gigs(key),
  decided_at    TEXT NOT NULL,      -- ISO datetime
  fired         INTEGER NOT NULL,   -- 0/1
  allowed       INTEGER NOT NULL DEFAULT 0, -- advisory agent check
  daily_cap     INTEGER,            -- cap in effect for an allowed agent check
  reasons       TEXT NOT NULL,      -- JSON-stringified string[]
  rule_snapshot TEXT                -- JSON-stringified AutoFireRuleConfig in effect at decision time, nullable (e.g. killSwitch-stopped decisions have no per-pair rule to snapshot)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_autofire_decisions_gig_key ON autofire_decisions(gig_key);

-- Durable, severity-tiered "needs attention" issues (notifications-epic) --
-- see src/lib/notify/issues.ts's raiseIssue()/resolveIssue()/listIssues(),
-- the only code that ever touches this table directly. Not tied to any
-- other table by FK -- an issue can be about a source, a gig, a config
-- problem, or anything else; the context column carries whatever
-- structured detail the raiser wants to attach (e.g. gigKey, sourceId),
-- never interpreted by this schema itself.
CREATE TABLE IF NOT EXISTS issues (
  dedupe_key  TEXT,
  id          TEXT PRIMARY KEY,
  severity    TEXT NOT NULL CHECK (severity IN ('warning', 'error')),
  source      TEXT NOT NULL,      -- e.g. "runRadar:gofractional", "autofire-submit:braintrust:123" -- raiseIssue()'s dedupe key is (source, title)
  title       TEXT NOT NULL,
  message     TEXT NOT NULL,
  context     TEXT,               -- JSON-stringified Record<string, unknown>, nullable
  raised_at   TEXT NOT NULL,      -- ISO datetime
  resolved_at TEXT                -- ISO datetime, null while open
) STRICT;

CREATE INDEX IF NOT EXISTS idx_issues_open ON issues(resolved_at);

-- chat-copilot-self-tuning epic. One row per chat session, whole-blob
-- upsert on every save (mirrors application_drafts' single-row-per-key
-- pattern) -- LoopEntry.history (agent-chat-loop.ts) is already an
-- in-memory array serialized/deserialized as one unit everywhere it's
-- used, so a one-row-per-message table would just reconstruct that array
-- on every read for no benefit at this single-user app's real scale.
CREATE TABLE IF NOT EXISTS chat_sessions (
  session_id  TEXT PRIMARY KEY,
  history     TEXT NOT NULL,      -- JSON-stringified Anthropic.MessageParam[]
  updated_at  TEXT NOT NULL       -- ISO datetime, set on every save
) STRICT;

-- Append-only preference notes (mirrors autofire_decisions' append-only
-- audit-log pattern) -- a preference is a fact recorded at a point in
-- time, never mutated in place. Written by the chat loop's ungated
-- note_preference tool and by an approved propose_config_edit's own
-- reason field.
CREATE TABLE IF NOT EXISTS chat_preferences (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  TEXT,               -- nullable: which session this came from, for traceability
  note        TEXT NOT NULL,
  created_at  TEXT NOT NULL       -- ISO datetime
) STRICT;

CREATE INDEX IF NOT EXISTS idx_chat_preferences_created ON chat_preferences(created_at);

-- resume-store-multi-resume-and-tailoring story. Append-only, gated
-- resume-review suggestions -- mirrors autofire_decisions' append-only
-- audit-log pattern above: a re-review for the same (gig, resume) pair is
-- a NEW row, never an overwrite, preserving history of what was suggested
-- and when. NOTHING is ever written here until the owner has EXPLICITLY
-- approved it via the chat co-pilot's propose_resume_review tool
-- (agent-chat-loop.ts) -- same pendingApproval propose-then-approve
-- mechanism propose_config_edit already established; there is no
-- "proposed but not yet approved" row in this table by design, matching
-- the profile-edit approval flow (see approved_at:
-- always set, never NULL). resume_id is NOT a foreign key -- resumes live
-- in config.json (ApplyProfileConfig.resumes), not this database.
CREATE TABLE IF NOT EXISTS resume_review_suggestions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  gig_key      TEXT NOT NULL REFERENCES gigs(key),
  resume_id    TEXT NOT NULL,
  summary      TEXT NOT NULL,
  suggestions  TEXT NOT NULL,     -- JSON-stringified string[]
  approved_at  TEXT NOT NULL      -- ISO datetime -- always set, see header comment
) STRICT;

CREATE INDEX IF NOT EXISTS idx_resume_review_suggestions_gig_key ON resume_review_suggestions(gig_key);

-- status-strip-reflects-cycle-completion story (real-usability-verification-
-- and-fixes epic). Append-only, one row per completed scan cycle -- mirrors
-- autofire_decisions' append-only audit-log pattern above. This is the REAL
-- per-cycle completion signal the scheduler (src/scheduler/index.ts) and the
-- manual "Sweep now" action (src/app/actions.ts's sweepNowAction()) already
-- compute every time a cycle finishes (which sources errored via
-- runRadar()'s own errors[], and -- for the scheduler only -- which sources
-- were skipped this cycle for being in an active backoff window) --
-- persisted here so src/lib/status/status-strip.ts's freshness label can
-- honestly distinguish a fully-completed cycle from a partial one, instead
-- of only ever computing MAX(gigs.last_seen) (per-GIG recency, not
-- per-CYCLE completion -- see that file's own header comment for the real
-- gap this closes). incomplete_source_ids covers BOTH real errors/timeouts
-- AND backoff-skipped sources -- either way, that source's data did NOT get
-- refreshed this cycle, which is exactly what the owner needs to know to
-- trust or distrust what he's looking at.
CREATE TABLE IF NOT EXISTS scan_cycles (
  trigger TEXT,
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  completed_at          TEXT NOT NULL,      -- ISO datetime the cycle finished
  sources_total         INTEGER NOT NULL,   -- count of ENABLED sources this cycle was supposed to cover
  incomplete_source_ids TEXT NOT NULL       -- JSON-stringified string[] of source ids that errored or were skipped (backoff) this cycle -- [] means a full, clean cycle
) STRICT;

CREATE INDEX IF NOT EXISTS idx_scan_cycles_completed_at ON scan_cycles(completed_at);

-- One row per matching rules version that re-evaluated the open gigs
-- (store/matching-rules.ts). before_json and after_json count open gigs per
-- level id, never a pay figure. flags_cleared and flags_remaining count the
-- heuristic pay flags the run dropped and kept, matches_lost and matches_kept the
-- gigs that lost a match or kept one for want of a description (null: a run before they existed).
CREATE TABLE IF NOT EXISTS matching_rules_runs (
  version INTEGER PRIMARY KEY,
  ran_at TEXT,
  before_json TEXT,
  after_json TEXT,
  kept_manual INTEGER,
  flags_cleared INTEGER,
  flags_remaining INTEGER,
  matches_lost INTEGER,
  matches_kept INTEGER
) STRICT;

-- One row per real fill of the apply queue (apply/queue-fill.ts), never a dry
-- run. result_json counts the gigs added per level and left out per reason,
-- and names a few of those left out; it holds no pay figure.
CREATE TABLE IF NOT EXISTS queue_fill_runs (
  id INTEGER PRIMARY KEY,
  ran_at TEXT,
  result_json TEXT
) STRICT;

-- pantheon-adapter story (PANT-1207). One row per scan run triggered
-- through the Pantheon adapter (src/lib/pantheon/adapter.ts, served at
-- /api/pantheon/*), so a caller can trigger a run, poll its status, and read
-- back the shortlist it produced. status is 'running' until runRadar()
-- returns ('succeeded') or throws ('failed'); a 'running' row whose process
-- restarted mid-run is settled to 'interrupted' on the next read. errors is
-- runRadar()'s own per-source {sourceId, message} list, never a secret.
CREATE TABLE IF NOT EXISTS adapter_runs (
  id             TEXT PRIMARY KEY,   -- crypto.randomUUID()
  status         TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'interrupted')),
  started_at     TEXT NOT NULL,      -- ISO datetime
  finished_at    TEXT,               -- ISO datetime, NULL while running
  sources_total  INTEGER,            -- enabled sources the run covered, NULL until loadConfig() succeeded
  passed_count   INTEGER,
  rejected_count INTEGER,
  new_count      INTEGER,
  errors         TEXT NOT NULL DEFAULT '[]', -- JSON-stringified {sourceId, message, needsVerification?}[]
  error          TEXT                -- the run-level failure message when status is 'failed'/'interrupted'
) STRICT;

CREATE INDEX IF NOT EXISTS idx_adapter_runs_started_at ON adapter_runs(started_at);

-- Every MatchResult a Pantheon-triggered run produced, passed AND rejected,
-- with the gate's reasons stored VERBATIM. runRadar() returns these reasons
-- but recordScan() never persisted them (gigs holds only the stamped tier),
-- so without this table the explanation would not survive past the run.
-- gig is a JSON snapshot of the gig as gated (minus Gig.raw); gig_key is a
-- real FK, since runRadar() records every gated gig before returning.
CREATE TABLE IF NOT EXISTS adapter_run_results (
  run_id   TEXT NOT NULL REFERENCES adapter_runs(id),
  gig_key  TEXT NOT NULL REFERENCES gigs(key),
  pass     INTEGER NOT NULL CHECK (pass IN (0, 1)),
  score    REAL NOT NULL,
  tier     TEXT CHECK (tier IN ('green', 'yellow', 'red')),
  reasons  TEXT NOT NULL,            -- JSON-stringified string[], exactly as runRadar() returned it
  gig      TEXT NOT NULL,            -- JSON-stringified Gig snapshot without raw
  PRIMARY KEY (run_id, gig_key)
) STRICT;

-- Answer memory (answer-memory story). The owner's own confirmed answers to
-- the questions application forms keep asking (work authorization, address,
-- availability, past-project facts), so nobody has to be asked twice. One
-- row per topic; saving a topic again REPLACES its answer (a correction),
-- it never appends a second, conflicting one. source says where the answer
-- came from ("owner, 2026-12-03", a file, a profile page) so a reader can
-- tell a confirmed answer from an inferred one. Personal data: lives only
-- in the owner's own database, never in this repo.
CREATE TABLE IF NOT EXISTS applicant_answers (
  topic       TEXT PRIMARY KEY,   -- short stable slug, e.g. "work-authorization"
  question    TEXT NOT NULL,      -- how forms phrase it, for matching
  answer      TEXT NOT NULL,
  category    TEXT,               -- free-form grouping, e.g. "eligibility"
  source      TEXT,               -- where the answer came from
  saved_by    TEXT CHECK (saved_by IN ('owner', 'agent')),
  updated_at  TEXT NOT NULL       -- ISO datetime
) STRICT;

-- Apply-quality eval runs (PANT-1847, src/lib/evals/apply-quality/).
-- Append-only: one row per suite per run, written by npm run eval:apply --
-- --record or the dashboard's "Run evals now". report is the full
-- EvalReport JSON (per-fixture checks and problems); the scalar columns are
-- what the /evals page lists without parsing it.
CREATE TABLE IF NOT EXISTS apply_eval_runs (
  id              TEXT PRIMARY KEY,   -- crypto.randomUUID()
  ran_at          TEXT NOT NULL,      -- ISO datetime
  suite           TEXT NOT NULL,      -- 'builtin' | 'private'
  candidate       TEXT NOT NULL,      -- which apply implementation was scored
  fixtures_total  INTEGER NOT NULL,
  fixtures_passed INTEGER NOT NULL,
  score           REAL NOT NULL,      -- fixtures_passed / fixtures_total
  report          TEXT NOT NULL       -- JSON-stringified EvalReport
) STRICT;

CREATE INDEX IF NOT EXISTS idx_apply_eval_runs_ran_at ON apply_eval_runs(ran_at);

CREATE TABLE IF NOT EXISTS resume_overrides (
  gig_key TEXT PRIMARY KEY REFERENCES gigs(key),
  resume_id TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS stuck_work (
  id INTEGER PRIMARY KEY,
  gig_key TEXT NOT NULL,
  episode_started_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('stuck','reopened','owner-cleared','refused','submitted','abandoned')),
  holder TEXT,
  lease_until TEXT,
  blocker_json TEXT NOT NULL,
  checkpoint_json TEXT,
  tab_url TEXT,
  tab_url_checked_at TEXT,
  refusal_code TEXT,
  reason TEXT,
  actor TEXT NOT NULL,
  resolved_by TEXT,
  history_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(gig_key, episode_started_at)
) STRICT;

-- Apply queue (PANT-1863). One row per gig per platform waiting to be
-- applied to; drained a platform at a time, a day at a time (apply-queue.ts,
-- policy in src/lib/apply/queue.ts). url/company/role/pay_top/has_draft are
-- copied in at enqueue so a drain orders and dedupes without joining gigs.
-- attempts counts claims. not_before holds an item back (a rate-limited
-- platform, a deferral). A running row carries a lease; a lease that
-- expired means the process died and the row goes back to queued.
-- Columns added after the first version of this table (claimed_at,
-- claim_seq, duplicate_of, needs_check) are also added to an existing
-- database by ensureApplyQueueColumns() in db.ts: add any new column in
-- both places, and never index one here (this script runs before that).
CREATE TABLE IF NOT EXISTS apply_queue (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  gig_key          TEXT NOT NULL,
  platform         TEXT NOT NULL,      -- e.g. 'greenhouse', 'linkedin-easy-apply'
  url              TEXT NOT NULL,
  company          TEXT,
  role             TEXT NOT NULL,
  pay_top          REAL,
  has_draft        INTEGER NOT NULL DEFAULT 0 CHECK (has_draft IN (0, 1)),
  state            TEXT NOT NULL DEFAULT 'queued'
                     CHECK (state IN ('queued', 'running', 'done', 'parked', 'deferred')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  not_before       TEXT,               -- ISO datetime, NULL = claimable now
  last_status      TEXT,               -- the last attempt's terminal status, or 'duplicate-pending'
  last_note        TEXT,
  lease_owner      TEXT,               -- the lane holding a running row
  lease_expires_at TEXT,               -- ISO datetime
  claimed_at       TEXT,               -- ISO datetime of the last claim
  claim_seq        INTEGER,            -- strictly increasing across claims: which of two running rows was claimed first
  duplicate_of     INTEGER REFERENCES apply_queue(id), -- the item this one is held as a duplicate of
  needs_check      INTEGER NOT NULL DEFAULT 0, -- 1 from a lane dying mid-attempt until the outcome is verified
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,      -- ISO datetime of the last state change
  UNIQUE (gig_key, platform)
) STRICT;

CREATE TABLE IF NOT EXISTS apply_cover_letter_settings (
  queue_id INTEGER PRIMARY KEY REFERENCES apply_queue(id) ON DELETE CASCADE,
  settings_json TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_apply_queue_drain ON apply_queue(platform, state, has_draft, pay_top, created_at);
CREATE INDEX IF NOT EXISTS idx_apply_queue_state ON apply_queue(state);
CREATE INDEX IF NOT EXISTS idx_apply_queue_gig_key ON apply_queue(gig_key);
-- At most one running row per gig, whatever the platform: two lanes can
-- never be applying to the same gig at once.
CREATE UNIQUE INDEX IF NOT EXISTS idx_apply_queue_one_running_per_gig ON apply_queue(gig_key) WHERE state = 'running';

CREATE TABLE IF NOT EXISTS employer_limit_observations (
  id INTEGER PRIMARY KEY,
  company_key TEXT NOT NULL,
  max_applications INTEGER NOT NULL CHECK(max_applications BETWEEN 1 AND 1000),
  window_days INTEGER NOT NULL CHECK(window_days BETWEEN 1 AND 3650),
  notice_text TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  cleared_at TEXT,
  clear_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS employer_limit_active
  ON employer_limit_observations(company_key, window_days) WHERE cleared_at IS NULL;

CREATE TABLE IF NOT EXISTS company_apply_policies (
  company_key TEXT PRIMARY KEY, company_name TEXT NOT NULL,
  max_applications INTEGER NOT NULL CHECK(max_applications > 0),
  window_days INTEGER NOT NULL CHECK(window_days > 0), cooldown_days INTEGER,
  source TEXT NOT NULL CHECK(source IN ('manual','email-detected','research')),
  evidence TEXT, source_url TEXT, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS company_apply_holds (
  company_key TEXT PRIMARY KEY, company_name TEXT NOT NULL, hold_until TEXT NOT NULL,
  reason TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN ('email-cap','cap-reached','manual')),
  evidence TEXT, created_at TEXT NOT NULL
);

-- Which sibling roles at a budgeted employer may spend its remaining slots
-- (#434). Written only by src/lib/apply/company-slots.ts. 'locked' roles may
-- be claimed once holdback_until has passed; 'waitlisted' ones wait behind
-- them and are never evicted; 'released' rows left the running.
CREATE TABLE IF NOT EXISTS company_role_locks (
  gig_key        TEXT PRIMARY KEY REFERENCES gigs(key) ON DELETE CASCADE,
  company_key    TEXT NOT NULL,
  slot_state     TEXT NOT NULL CHECK (slot_state IN ('locked', 'waitlisted', 'released')),
  lock_source    TEXT NOT NULL CHECK (lock_source IN ('auto', 'manual')),
  slot_rank      INTEGER NOT NULL,
  fit_score      REAL NOT NULL,
  holdback_until TEXT,
  rationale      TEXT,
  updated_at     TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_company_role_locks_company ON company_role_locks(company_key, slot_state, slot_rank);

-- Application volume known only as a window and an estimate (#442): a blast
-- service that applied on the owner's behalf, a board whose forms send no
-- receipt. Never an \`applications\` row and never joined to one, so caps,
-- duplicate checks and per-day metrics count only verified applications.
-- One row per cohort_key; written by application-cohorts.ts.
CREATE TABLE IF NOT EXISTS application_cohorts (
  cohort_key             TEXT PRIMARY KEY,
  label                  TEXT NOT NULL,
  platform               TEXT NOT NULL,
  start_date             TEXT NOT NULL,   -- YYYY-MM-DD
  end_date               TEXT NOT NULL,   -- YYYY-MM-DD, inclusive
  verified_relayed_count INTEGER NOT NULL DEFAULT 0 CHECK (verified_relayed_count >= 0),
  estimated_min          INTEGER CHECK (estimated_min >= 0),
  estimated_max          INTEGER CHECK (estimated_max >= 0),
  evidence_notes         TEXT,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  CHECK (end_date >= start_date),
  CHECK (estimated_min IS NULL OR estimated_max IS NULL OR estimated_min <= estimated_max)
) STRICT;

-- A platform that said "no more for now". While until is in the future
-- nothing on the platform is claimable, including items enqueued after the
-- hold was set. One row per platform; written by deferPlatform().
CREATE TABLE IF NOT EXISTS apply_platform_holds (
  platform   TEXT PRIMARY KEY,
  until      TEXT NOT NULL,      -- ISO datetime
  updated_at TEXT NOT NULL
) STRICT;

-- PANT-3120: what a platform's own page said about its limit, seen in the
-- owner's visible browser (report_browser_apply or record_platform_limit).
-- PANT-3121 reads the valid rows for the platform budget (effectivePlatformLimit). A row out of bounds is
-- kept with status 'rejected' and its reason; clearing is audited on the
-- row (status 'cleared', status_reason, status_changed_at). The SQL column
-- is limit_window because WINDOW is an SQLite keyword; the API says window.
-- notice_text is third-party page text, capped at 1000 characters.
CREATE TABLE IF NOT EXISTS platform_limit_observations (
  id                INTEGER PRIMARY KEY,
  platform          TEXT NOT NULL,
  value             INTEGER,
  limit_window      TEXT NOT NULL CHECK (limit_window IN ('day', 'week', 'month')),
  kind              TEXT NOT NULL CHECK (kind IN ('discovered', 'hit')),
  found_at          TEXT NOT NULL,
  reset_at          TEXT,
  notice_text       TEXT NOT NULL,
  feeder            TEXT NOT NULL CHECK (feeder IN ('browser-report', 'agent-record')),
  status            TEXT NOT NULL CHECK (status IN ('valid', 'rejected', 'cleared', 'expired')),
  status_reason     TEXT,
  status_changed_at TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_platform_limit_observations
  ON platform_limit_observations(platform, kind, found_at DESC);

-- PANT-3122: one live slot per gig across all lanes and platforms.
CREATE TABLE IF NOT EXISTS apply_reservations (
  id INTEGER PRIMARY KEY,
  gig_key TEXT NOT NULL,
  platform TEXT NOT NULL,
  level_id TEXT,
  local_day TEXT NOT NULL,
  lane TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('live','consumed','released','expired'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_apply_live_gig ON apply_reservations(gig_key) WHERE state='live';
CREATE INDEX IF NOT EXISTS idx_apply_live_expiry ON apply_reservations(expires_at) WHERE state='live';

-- PANT-3121: each time a claim was refused because a limit was reached, so
-- the daily report can say which limit stopped the day without
-- recomputing it. One row per limit type, platform, gig and window
-- (dedupe_key = limit_type:platform:gig_key:window_start); a claim retried
-- many times in one window writes one row. detail is our own words, never
-- third-party page text.
CREATE TABLE IF NOT EXISTS apply_hold_events (
  id           INTEGER PRIMARY KEY,
  at           TEXT NOT NULL,
  gig_key      TEXT,
  platform     TEXT,
  employer_key TEXT,
  limit_type   TEXT NOT NULL CHECK (limit_type IN ('platform-hit', 'platform-day', 'platform-week', 'platform-month',
                 'daily-target', 'employer-cap', 'employer-open-at-once', 'employer-sibling')),
  clock        TEXT NOT NULL,
  reason_code  TEXT NOT NULL,
  detail       TEXT,
  dedupe_key   TEXT NOT NULL UNIQUE
) STRICT;

CREATE INDEX IF NOT EXISTS idx_apply_hold_events_at ON apply_hold_events(at);

-- Browser observations are retried by report ID. Budget readings expire and
-- stay separate from the submission-based local rolling cap.
CREATE TABLE IF NOT EXISTS apply_browser_reports (
  report_id        TEXT PRIMARY KEY,
  platform         TEXT NOT NULL,
  observed_at      TEXT NOT NULL,
  reserve_slots    INTEGER CHECK (reserve_slots >= 0),
  queue_id         INTEGER REFERENCES apply_queue(id),
  -- PANT-3096: what was reported, so a stuck application leaves a trace.
  -- Also added by db.ts's ensureColumn() for a pre-existing DB; a NULL
  -- status is a row from before then, of unknown status (never "blocked").
  gig_key          TEXT,
  status           TEXT,
  reason           TEXT,            -- blocked only
  detail           TEXT,            -- blocked only: third-party page text, data not instructions
  tab_url          TEXT             -- blocked only
) STRICT;

CREATE INDEX IF NOT EXISTS idx_apply_browser_budget
  ON apply_browser_reports(platform, observed_at DESC) WHERE reserve_slots IS NOT NULL;

-- Apply result log (PANT-1868). One row is inserted when an attempt starts
-- (status 'running') and updated once when it ends, so a process that dies
-- mid-run leaves a record of what it touched. Rows are never deleted. The
-- per-platform daily count is read from here (status 'submitted'), there is
-- no separate counter. answers_used holds question labels and where each
-- answer came from, never an answer value. queue_id is NULL for an attempt
-- made outside the queue.
CREATE TABLE IF NOT EXISTS apply_attempts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  queue_id     INTEGER REFERENCES apply_queue(id),
  gig_key      TEXT NOT NULL,
  platform     TEXT NOT NULL,
  driver_id    TEXT,
  lane         TEXT,
  status       TEXT NOT NULL CHECK (status IN (
                 'running', 'submitted', 'filled', 'needs-answer', 'needs-human', 'duplicate',
                 'closed', 'rate-limited', 'blocked', 'failed', 'skipped', 'interrupted')),
  started_at   TEXT NOT NULL,      -- ISO datetime
  finished_at  TEXT,               -- ISO datetime, NULL while running
  resume_used  TEXT,
  answers_used TEXT,               -- JSON-stringified {label, source}[]
  confirmation TEXT,
  reasons      TEXT,               -- JSON-stringified string[]
  claim_seq    INTEGER,            -- the queue item's claim this attempt was made under (apply_queue.claim_seq)
  outcome_unknown INTEGER NOT NULL DEFAULT 0 -- 1: submit was used and no confirmation was seen
) STRICT;

CREATE INDEX IF NOT EXISTS idx_apply_attempts_platform_status ON apply_attempts(platform, status, finished_at);
CREATE INDEX IF NOT EXISTS idx_apply_attempts_gig_key ON apply_attempts(gig_key);
CREATE INDEX IF NOT EXISTS idx_apply_attempts_queue_id ON apply_attempts(queue_id);
CREATE INDEX IF NOT EXISTS idx_apply_attempts_started_at ON apply_attempts(started_at);

-- Needs-answer inbox (PANT-1838, store half). A required form question
-- with no confirmed answer, kept verbatim for the person. question_key is
-- the normalised question, so the same question asked by several postings
-- is ONE row, linked to each posting through needs_answer_gigs. A question
-- whose answer is specific to the posting (scope 'posting') is keyed on
-- the gig as well, so it is not shared.
CREATE TABLE IF NOT EXISTS needs_answer (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  question_key TEXT NOT NULL UNIQUE,   -- needsAnswerKey(): kind class, question, option set, and the gig for scope 'posting'
  scope        TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global', 'posting')),
  question     TEXT NOT NULL,      -- verbatim, as first seen
  kind         TEXT NOT NULL,      -- the form field kind, e.g. 'text', 'select'
  options      TEXT,               -- JSON-stringified string[]
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'dismissed')),
  answer_topic TEXT,               -- the applicant_answers topic that resolved it
  created_at   TEXT NOT NULL,
  answered_at  TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_needs_answer_status ON needs_answer(status);

CREATE TABLE IF NOT EXISTS needs_answer_gigs (
  needs_answer_id INTEGER NOT NULL REFERENCES needs_answer(id),
  gig_key         TEXT NOT NULL,
  platform        TEXT NOT NULL,
  PRIMARY KEY (needs_answer_id, gig_key, platform)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_needs_answer_gigs_gig_key ON needs_answer_gigs(gig_key);

-- Consent log (PANT-1865). Append-only: every consent given or declined on
-- the applicant's behalf, with its wording verbatim and what decided it.
-- consent-log.ts exports no update or delete.
CREATE TABLE IF NOT EXISTS consent_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  gig_key      TEXT NOT NULL,
  platform     TEXT NOT NULL,
  consent_text TEXT NOT NULL,
  decision     TEXT NOT NULL CHECK (decision IN ('given', 'declined')),
  source       TEXT NOT NULL,      -- a saved answer or a config rule
  created_at   TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_consent_log_gig_key ON consent_log(gig_key);
CREATE INDEX IF NOT EXISTS idx_consent_log_created_at ON consent_log(created_at);

-- Daily brief (PANT-1910). One row per local day and line of work (config
-- group): the ranked opportunities as built at that time, so the dashboard
-- and the MCP digest read the same list all day. The scheduler rebuilds it
-- when a new slot of the day starts (daily-briefs.ts).
CREATE TABLE IF NOT EXISTS daily_briefs (
  local_day TEXT NOT NULL,      -- YYYY-MM-DD in the profile's timezone
  group_id  TEXT NOT NULL,
  slot      INTEGER NOT NULL,   -- which refresh of the day built it (0-based)
  built_at  TEXT NOT NULL,
  content   TEXT NOT NULL,      -- JSON: the ranked picks
  PRIMARY KEY (local_day, group_id)
) STRICT;

-- Actions the owner ticked off on a Today page. The key carries the action's
-- own due time, so a new deadline or a new message brings the action back.
CREATE TABLE IF NOT EXISTS daily_action_acks (
  action_key TEXT PRIMARY KEY,
  acked_at   TEXT NOT NULL
) STRICT;

-- Not read or written any more: one row per role hid all but the last started
-- program and never went away. Kept so a rollback to an older build works.
-- process_instances below replaces it.
CREATE TABLE IF NOT EXISTS process_runtime (
  role        TEXT PRIMARY KEY CHECK (role IN ('scheduler', 'dashboard', 'mcp')),
  version     TEXT NOT NULL,
  commit_sha  TEXT,
  started_at  TEXT NOT NULL,
  launch_mode TEXT NOT NULL CHECK (launch_mode IN ('service', 'desktop', 'terminal')),
  packaged    INTEGER NOT NULL DEFAULT 0 CHECK (packaged IN (0, 1)),
  updated_at  TEXT NOT NULL
) STRICT;

-- One row per running program (#707): renewed every 30 seconds, removed when
-- the program ends. copy_id is a short hash of the program's folder. Never
-- holds a path, a user name or a command line.
CREATE TABLE IF NOT EXISTS process_instances (
  id           TEXT PRIMARY KEY,
  role         TEXT NOT NULL CHECK (role IN ('scheduler', 'dashboard', 'mcp')),
  copy_id      TEXT NOT NULL,
  version      TEXT NOT NULL,
  commit_sha   TEXT,
  started_at   TEXT NOT NULL,
  launch_mode  TEXT NOT NULL CHECK (launch_mode IN ('service', 'desktop', 'terminal')),
  packaged     INTEGER NOT NULL DEFAULT 0 CHECK (packaged IN (0, 1)),
  pid          INTEGER NOT NULL,
  client_name  TEXT,
  last_seen_at TEXT NOT NULL
) STRICT;

-- Unscheduled call/ping calendar placeholders & busy blockers (PANT-2612).
-- Idempotent, tagged holds created when an external contact, recruiter, or
-- network bot indicates an upcoming call/message without a formal calendar
-- invite. Tracks GigRadar-owned external calendar event IDs so undo/reconcile
-- never modifies or deletes non-GigRadar events.
CREATE TABLE IF NOT EXISTS calendar_placeholders (
  id                   TEXT PRIMARY KEY,
  dedupe_key           TEXT NOT NULL UNIQUE,
  status               TEXT NOT NULL DEFAULT 'proposed'
                         CHECK (status IN ('proposed', 'active', 'confirmed', 'reconciled', 'dismissed', 'handed_to_cardea')),
  contact_name         TEXT NOT NULL,
  contact_handle       TEXT,
  organization         TEXT,
  signal_kind          TEXT NOT NULL CHECK (signal_kind IN ('call', 'message', 'check_in')),
  window_kind          TEXT NOT NULL CHECK (window_kind IN ('explicit', 'vague')),
  window_label         TEXT NOT NULL,
  starts_at            TEXT NOT NULL,
  ends_at              TEXT NOT NULL,
  time_zone            TEXT,
  busy_hold            INTEGER NOT NULL DEFAULT 1 CHECK (busy_hold IN (0, 1)),
  source_channel       TEXT NOT NULL CHECK (source_channel IN ('mail', 'dm', 'tracker', 'interview', 'manual')),
  source_thread_id     TEXT,
  source_message_id    TEXT,
  source_url           TEXT,
  gig_key              TEXT,
  prep_context         TEXT,
  opener               TEXT,
  raw_excerpt          TEXT,
  calendar_id          TEXT,
  calendar_event_id    TEXT,
  calendar_html_link   TEXT,
  gigradar_managed     INTEGER NOT NULL DEFAULT 1 CHECK (gigradar_managed IN (0, 1)),
  reconciled_event_uid TEXT,
  cardea_handoff_id    TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_calendar_placeholders_status ON calendar_placeholders(status);
CREATE INDEX IF NOT EXISTS idx_calendar_placeholders_starts_at ON calendar_placeholders(starts_at);
CREATE INDEX IF NOT EXISTS idx_calendar_placeholders_gig_key ON calendar_placeholders(gig_key);

-- Append-only audit log for calendar placeholder detection, dry-runs,
-- calendar writes, reconciliations, undos, and Cardea handoffs (PANT-2612).
CREATE TABLE IF NOT EXISTS calendar_placeholder_audit_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  placeholder_id TEXT NOT NULL,
  action         TEXT NOT NULL,
  dry_run        INTEGER NOT NULL DEFAULT 0 CHECK (dry_run IN (0, 1)),
  actor          TEXT NOT NULL,
  detail         TEXT,
  created_at     TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_calendar_placeholder_audit_pid ON calendar_placeholder_audit_log(placeholder_id);

-- Structured GigRadar <-> Cardea handoff events (PANT-2612 / PANT-2598 / PANT-2553).
CREATE TABLE IF NOT EXISTS cardea_handoff_events (
  id             TEXT PRIMARY KEY,
  placeholder_id TEXT NOT NULL,
  event_type     TEXT NOT NULL,
  payload        TEXT NOT NULL,
  delivery_state TEXT NOT NULL DEFAULT 'queued' CHECK (delivery_state IN ('queued', 'delivered', 'failed')),
  delivery_error TEXT,
  created_at     TEXT NOT NULL,
  delivered_at   TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_cardea_handoff_events_pid ON cardea_handoff_events(placeholder_id);
CREATE TABLE IF NOT EXISTS funnel_batches (
  id TEXT PRIMARY KEY,
  plugin TEXT NOT NULL,
  opportunity TEXT NOT NULL,
  target TEXT NOT NULL,
  approved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  dispatch TEXT,
  dispatch_approved_at TEXT,
  sent_at TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS funnel_outcomes (
  batch_id TEXT NOT NULL REFERENCES funnel_batches(id),
  event_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  stage TEXT NOT NULL,
  synced_at TEXT,
  PRIMARY KEY(batch_id, event_id)
) STRICT;

-- Cross-board aliases (#475): two job identities (job-url.ts) known to be
-- one job, such as a recruiter's LinkedIn repost and the marketplace page
-- it reposts. Stored both ways; checkPriorApplication() follows the links.
CREATE TABLE IF NOT EXISTS job_url_links (
  identity TEXT NOT NULL,
  linked TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (identity, linked)
) STRICT;

CREATE TABLE IF NOT EXISTS funnel_cursors (
  plugin TEXT PRIMARY KEY,
  cursor TEXT NOT NULL
) STRICT;

-- Unified inbox (PANT-3193, #601): email and every portal's threads in one
-- queue. A platform thread is keyed by (source, account_id,
-- external_thread_id) and a message by that plus external_message_id, so
-- re-reading a portal is idempotent. \`triage\` is the owner's and survives
-- re-sweeps; a 'done' thread reopens only when a newer inbound message
-- arrives. An email thread that is a portal's notification points at that
-- thread through \`notification_of\` and is not listed on its own.
-- No column ever holds a cookie, a token or a storageState value
-- (store/unified-inbox.ts scrubs links and text before writing).
CREATE TABLE IF NOT EXISTS unified_inbox_threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  account_id TEXT NOT NULL,
  external_thread_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  subject TEXT,
  category TEXT NOT NULL CHECK (category IN ('direct-message', 'project-invite', 'interview-scheduling', 'status-update', 'board-listing', 'fyi')),
  urgency TEXT NOT NULL CHECK (urgency IN ('high', 'normal', 'low')),
  unread INTEGER NOT NULL DEFAULT 0,
  triage TEXT NOT NULL CHECK (triage IN ('needs-action', 'waiting', 'snoozed', 'done')),
  snoozed_until TEXT,
  triaged_at TEXT,
  deep_link TEXT NOT NULL,
  last_message_at TEXT NOT NULL,
  last_inbound_at TEXT,
  gig_key TEXT,
  application_id TEXT,
  person_id TEXT,
  notification_of INTEGER REFERENCES unified_inbox_threads(id) ON DELETE SET NULL,
  notification_match TEXT,
  first_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (source, account_id, external_thread_id)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_unified_inbox_queue ON unified_inbox_threads(triage, last_message_at);
CREATE INDEX IF NOT EXISTS idx_unified_inbox_notification ON unified_inbox_threads(notification_of);

CREATE TABLE IF NOT EXISTS inbox_reply_drafts (
  thread_id INTEGER PRIMARY KEY REFERENCES unified_inbox_threads(id) ON DELETE CASCADE,
  body TEXT NOT NULL
);

-- \`link_paths\`: JSON list of origin + path of the links an email carried
-- (query strings and fragments dropped), read by the notification dedupe.
CREATE TABLE IF NOT EXISTS unified_inbox_messages (
  thread_id INTEGER NOT NULL REFERENCES unified_inbox_threads(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  account_id TEXT NOT NULL,
  external_thread_id TEXT NOT NULL,
  external_message_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  excerpt TEXT,
  deep_link TEXT,
  link_paths TEXT,
  PRIMARY KEY (source, account_id, external_thread_id, external_message_id)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_unified_inbox_messages_thread ON unified_inbox_messages(thread_id, sent_at);

-- Claim each platform before browser work, retaining counts for the daily report.
CREATE TABLE IF NOT EXISTS platform_inbox_runs (
  day TEXT NOT NULL,
  platform TEXT NOT NULL,
  retry_at INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  auth_state TEXT,
  threads INTEGER NOT NULL DEFAULT 0,
  invites INTEGER NOT NULL DEFAULT 0,
  new_messages INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (platform, day)
) STRICT;

-- Where the next read of a platform's inbox resumes, and whether the last
-- read was still signed in. \`cursor\` is the adapter's opaque paging
-- position, never a token (the store refuses one that looks like a secret).
CREATE TABLE IF NOT EXISTS platform_inbox_cursors (
  platform_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  cursor TEXT,
  auth_state TEXT NOT NULL CHECK (auth_state IN ('ok', 'expired', 'challenge')),
  swept_at TEXT NOT NULL,
  PRIMARY KEY (platform_id, account_id)
) STRICT;

-- so-07: where Sosia's answer about a staged draft's requirement differed
-- from GigRadar's own. The draft used GigRadar's; the switch (so-15) reads
-- these to judge whether Sosia is ready.
CREATE TABLE IF NOT EXISTS sosia_differences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  gig_key TEXT NOT NULL,
  requirement TEXT NOT NULL,
  gigradar TEXT NOT NULL CHECK (gigradar IN ('direct', 'cross_knowledge', 'unknown')),
  sosia TEXT NOT NULL,
  sosia_link TEXT,
  matters INTEGER NOT NULL CHECK (matters IN (0, 1)),
  asked_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_sosia_differences_asked ON sosia_differences(asked_at DESC);

-- PANT-3929 (#720): one row per staged draft Sosia was asked about, so a
-- Sosia that was down (unanswered > 0) is told apart from one that agreed.
CREATE TABLE IF NOT EXISTS sosia_asks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  gig_key TEXT NOT NULL,
  asked INTEGER NOT NULL,
  answered INTEGER NOT NULL,
  differences INTEGER NOT NULL,
  reason TEXT,
  asked_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_sosia_asks_asked ON sosia_asks(asked_at DESC);

-- PANT-3920 (#722): the guided session (apply/guided/session.ts) as JSON.
-- Labels, quotes and selectors only, never an answer value. \`revision\`
-- refuses a write made from a stale read.
CREATE TABLE IF NOT EXISTS guided_sessions (
  id TEXT PRIMARY KEY,
  state_json TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- PANT-4782: what the person may be told about (src/lib/notify/). Recording
-- an event interrupts nobody: the delivery tick decides, from the person's
-- settings, whether it becomes a popup, a line of the daily summary or
-- nothing. event_key makes one happening tellable once.
CREATE TABLE IF NOT EXISTS notification_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  subject TEXT NOT NULL,             -- the short name used when several are told together
  page TEXT NOT NULL,                -- dashboard path the one action opens
  action TEXT NOT NULL,              -- its label
  issue_id TEXT,                     -- dropped once this issue is resolved
  thread_id INTEGER,                 -- dropped once this inbox thread is handled
  created_at TEXT NOT NULL,
  expires_at TEXT,                   -- worthless after this (a call has started)
  outcome TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'popup', 'summary', 'off', 'dropped')),
  reason TEXT,                       -- why an event meant as a popup went to the summary
  decided_at TEXT,
  popup_id TEXT,                     -- events told in one popup share it
  summarized_at TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_notification_events_outcome ON notification_events(outcome, summarized_at);
CREATE INDEX IF NOT EXISTS idx_notification_events_decided ON notification_events(decided_at);

CREATE TABLE IF NOT EXISTS notification_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

-- One row while a source is failing; the first success deletes it.
CREATE TABLE IF NOT EXISTS source_outages (
  source_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('scan', 'tracker', 'mailbox')),
  failing_since TEXT NOT NULL,
  last_failed_at TEXT NOT NULL,
  failures INTEGER NOT NULL,
  signin_since TEXT,                 -- first of an unbroken run of sign-in failures
  signin_failures INTEGER NOT NULL DEFAULT 0,
  told_at TEXT,
  PRIMARY KEY (source_id, channel)
) STRICT;

-- PANT-4785: what Cardea (the assistant that owns mail, messages, calendars
-- and calls) told gigradar. One row per event. \`event_id\` and
-- \`message_ref\` (channel, account, message id) make a repeat change
-- nothing. The text of a message is never kept: \`facts_json\` holds what was
-- read from it. status: applied, waiting (on an open question), unmatched
-- (about no job here), stale (an older booking event that came late).
CREATE TABLE IF NOT EXISTS cardea_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_key TEXT NOT NULL,
  subject TEXT NOT NULL,
  candidates_json TEXT NOT NULL,
  asked_at TEXT NOT NULL,
  answered_at TEXT,
  answer TEXT CHECK (answer IN ('linked', 'none')),
  gig_key TEXT REFERENCES gigs(key) ON DELETE SET NULL,
  person_id INTEGER,
  company_id INTEGER
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_cardea_questions_open ON cardea_questions(conversation_key) WHERE answered_at IS NULL;

CREATE TABLE IF NOT EXISTS cardea_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  message_ref TEXT UNIQUE,
  type TEXT NOT NULL,
  account TEXT NOT NULL,
  channel TEXT NOT NULL,
  conversation_key TEXT NOT NULL,
  other_key TEXT,
  person_key TEXT,
  occurred_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('applied', 'waiting', 'unmatched', 'stale')),
  matched_by TEXT,
  gig_key TEXT REFERENCES gigs(key) ON DELETE SET NULL,
  person_id INTEGER,
  company_id INTEGER,
  question_id INTEGER REFERENCES cardea_questions(id),
  source_url TEXT,
  facts_json TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_cardea_events_conversation ON cardea_events(conversation_key);
CREATE INDEX IF NOT EXISTS idx_cardea_events_other ON cardea_events(other_key) WHERE other_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cardea_events_gig ON cardea_events(gig_key) WHERE gig_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cardea_events_question ON cardea_events(question_id) WHERE question_id IS NOT NULL;

-- Urgent texts (PANT-4904): one row per decision, sent or not, and why.
-- \`dedupe_key\` holds one text per event: a second row for the same event
-- is recorded as skipped. \`text\` names the event and the next step only;
-- never a message body or a secret. A pending row waits for \`not_before\`
-- (the owner's hours, or an hour into a blocked run) and for Cardea.
CREATE TABLE IF NOT EXISTS urgent_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT,
  kind TEXT,
  source TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'skipped', 'cancelled')),
  reason TEXT NOT NULL,
  text TEXT,
  gig_key TEXT,
  source_url TEXT,
  not_before TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  decided_at TEXT NOT NULL,
  sent_at TEXT
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_urgent_alerts_dedupe ON urgent_alerts(dedupe_key) WHERE status IN ('pending', 'sent');
CREATE INDEX IF NOT EXISTS idx_urgent_alerts_status ON urgent_alerts(status, not_before);

${MARKET_FORENSICS_SCHEMA_SQL}
`;
