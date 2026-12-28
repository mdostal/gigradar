// Hiring posts: public posts by people who look for someone, each kept once
// with the readings of it. A post is not a Gig and creates neither a gig nor
// a person (docs/hiring-posts.md).
//
// Like warm-leads.ts, this module creates its own tables on first use. The
// stored state is `open`, `gone` or `erased`; `aside` is worked out when
// listing, because it follows config, scam marks and the reading that counts.
import type { DatabaseSync } from "node:sqlite";

import { canonicalCompanyKey } from "../apply/dedupe.js";
import { sanitizeOptionalBoardText } from "../board-mcp/untrusted.js";
import type { HiringPosts } from "../config/hiring-posts.js";
import { knownScam } from "../forensics/screen.js";
import { postKey } from "../hiring-posts/post-key.js";
import { checkReading, cleanPostText, foldSpace, type Reading } from "../hiring-posts/reading.js";
import { withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
import { networkingDb } from "./networking.js";
import { linkedinProfileHandle } from "./people.js";
import { ensureResearchSchema, getResearchDossier } from "./research.js";

const DAY = 86_400_000;
const KEEP_DAYS = 90;
/** Under this many answers a share says nothing. */
const ENOUGH_ANSWERS = 20;

export type HiringPostsOptions = DbOption & { now?: string; settings?: HiringPosts };

export interface HiringPostInput {
  link: string;
  platform: string;
  author?: string;
  profileLink?: string;
  headline?: string;
  /** The day the post shows, or null when it shows none. */
  postedAt?: string | null;
  text: string;
  /** Who or what found it: "owner" or a search id. */
  foundBy: string;
  reading?: Reading;
}

export interface RecordedHiringPost {
  id: number;
  outcome: "new" | "known" | "changed" | "cut-off" | "erased";
  needsReading: boolean;
  readingTaken: boolean;
}

export interface HiringPostUpdate {
  reading?: { by: "agent" | "owner"; reading: Reading; reason: string };
  company?: string;
  founder?: { note: string; link: string };
  research?: { result: "nothing-public"; pages: string[] };
  gone?: boolean;
  sameAs?: number | null;
  erase?: boolean;
}

type Place = "toResearch" | "ranked" | "unclear" | "aside" | "gone";
type StoredReading = { by: "agent" | "owner"; at: string; reason: string | null } & Reading;

export interface HiringPostView extends Omit<Reading, "company" | "country" | "intent"> {
  id: number;
  platform: string;
  link: string;
  author: string | null;
  profileLink: string | null;
  headline: string | null;
  postedAt: string | null;
  firstSeen: string;
  lastSeen: string;
  foundBy: string;
  text: string;
  state: "open" | "aside" | "gone";
  needsReading: boolean;
  intent: Reading["intent"] | null;
  readBy: "agent" | "owner" | null;
  company: string;
  country: string;
  founder: { note: string; link: string } | null;
  research: "company dossier" | "nothing public" | null;
  pagesTried: string[];
  /** Why it stands where it stands. */
  reasons: string[];
  rank?: number;
  /** Every reading of the post, oldest first; only when one post is asked for. */
  readings?: StoredReading[];
}

interface Row {
  id: number; key: string; link: string; platform: string; author: string | null; profile_link: string | null; headline: string | null;
  posted_at: string | null; first_seen: string; last_seen: string; found_by: string; text: string; text_version: number;
  company: string | null; state: "open" | "gone" | "erased"; same_as: number | null;
  founder_note: string | null; founder_link: string | null; pages_tried: string | null;
}

const initialized = new WeakSet<DatabaseSync>();

function open(opts: DbOption): DatabaseSync {
  const db = networkingDb(opts); // An open follow-up there keeps a post from being erased.
  if (initialized.has(db)) return db;
  ensureResearchSchema(db); // Here, not inside a transaction that may roll it back.
  db.exec(`
    CREATE TABLE IF NOT EXISTS hiring_posts (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      key           TEXT NOT NULL UNIQUE,         -- SHA-256, see post-key.ts
      platform      TEXT NOT NULL,
      link          TEXT, author TEXT, profile_link TEXT, headline TEXT, posted_at TEXT, found_by TEXT, text TEXT,
      text_version  INTEGER NOT NULL DEFAULT 1,   -- a reading counts for the text it was made on
      first_seen    TEXT NOT NULL,
      last_seen     TEXT NOT NULL,
      company       TEXT,                         -- found by research; wins over the reading
      state         TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','aside','gone','erased')),
      same_as       INTEGER REFERENCES hiring_posts(id),
      founder_note  TEXT, founder_link TEXT,
      pages_tried   TEXT                          -- JSON; set when research found nothing public
    );
    CREATE TABLE IF NOT EXISTS hiring_post_readings (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id       INTEGER NOT NULL REFERENCES hiring_posts(id),
      text_version  INTEGER NOT NULL,
      by            TEXT NOT NULL CHECK (by IN ('agent','owner')),
      intent        TEXT NOT NULL,
      reading       TEXT,
      reason        TEXT,
      answers_shown INTEGER NOT NULL DEFAULT 0,   -- the owner answered a post the agent's reading had shown
      at            TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_hiring_post_readings_post ON hiring_post_readings(post_id);
  `);
  initialized.add(db);
  return db;
}

const nowOf = (opts: HiringPostsOptions): string => opts.now ?? new Date().toISOString();

/** Past keepDays with no open follow-up. Takes one argument, the oldest last_seen that is kept. */
const EXPIRED = `last_seen < ? AND NOT EXISTS (SELECT 1 FROM networking_opportunities n
  WHERE n.source_ref = 'hiring-post:' || hiring_posts.id || ':message' AND n.status = 'open' AND n.follow_up_at IS NOT NULL)`;
const keptSince = (opts: HiringPostsOptions): string =>
  new Date(Date.parse(nowOf(opts)) - (opts.settings?.keepDays ?? KEEP_DAYS) * DAY).toISOString();

/** Leaves the key, the platform, the intents and the dates, so the post is not judged twice. */
function erase(db: DatabaseSync, id: number): void {
  db.prepare(`UPDATE hiring_posts SET state = 'erased', link = NULL, author = NULL, profile_link = NULL, headline = NULL, posted_at = NULL,
    found_by = NULL, text = NULL, company = NULL, founder_note = NULL, founder_link = NULL, pages_tried = NULL WHERE id = ?`).run(id);
  db.prepare("UPDATE hiring_post_readings SET reading = NULL, reason = NULL WHERE post_id = ?").run(id);
}

/**
 * Every write goes through here: one transaction that first erases what is
 * past its time. SQLite overwrites what is freed, so an erased or replaced
 * text does not stay readable in the file.
 */
function write<T>(opts: HiringPostsOptions, fn: (db: DatabaseSync) => T): T {
  const db = open(opts);
  const before = Number(Object.values(db.prepare("PRAGMA secure_delete").get()!)[0]);
  db.exec("PRAGMA secure_delete = ON");
  try {
    return withTransaction(db, () => {
      for (const { id } of db.prepare(`SELECT id FROM hiring_posts WHERE state <> 'erased' AND ${EXPIRED}`).all(keptSince(opts))) erase(db, Number(id));
      return fn(db);
    });
  } finally {
    db.exec(`PRAGMA secure_delete = ${before === 2 ? "FAST" : before}`);
  }
}

function readingsOf(db: DatabaseSync, id: number, version?: number): StoredReading[] {
  return db.prepare("SELECT by, at, reason, reading FROM hiring_post_readings WHERE post_id = ? AND (? IS NULL OR text_version = ?) ORDER BY id")
    .all(id, version ?? null, version ?? null)
    .map((r) => ({ by: r.by as "agent" | "owner", at: String(r.at), reason: r.reason as string | null, ...JSON.parse(String(r.reading)) as Reading }));
}

/** The latest reading by the owner, else the latest by the agent, of the text as it is now. */
function countingReading(db: DatabaseSync, row: Pick<Row, "id" | "text_version">): StoredReading | undefined {
  const all = readingsOf(db, row.id, row.text_version);
  return all.filter((r) => r.by === "owner").at(-1) ?? all.at(-1);
}

function addReading(db: DatabaseSync, row: Pick<Row, "id" | "text" | "text_version">, given: NonNullable<HiringPostUpdate["reading"]>, answersShown: boolean, opts: HiringPostsOptions): void {
  const reading = checkReading(given.reading, row.text);
  const roles = opts.settings?.roles;
  if (roles?.length && reading.roleId !== null && !roles.some((role) => role.id === reading.roleId)) {
    throw new Error(`role "${reading.roleId}" is not in hiringPosts.roles (${roles.map((role) => role.id).join(", ")}); use one of these or null`);
  }
  const last = db.prepare("SELECT reading, reason FROM hiring_post_readings WHERE post_id = ? AND text_version = ? AND by = ? ORDER BY id DESC LIMIT 1")
    .get(row.id, row.text_version, given.by);
  if (last?.reading === JSON.stringify(reading) && last.reason === given.reason) return; // The same call again.
  db.prepare("INSERT INTO hiring_post_readings (post_id, text_version, by, intent, reading, reason, answers_shown, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(row.id, row.text_version, given.by, reading.intent, JSON.stringify(reading), given.reason, answersShown ? 1 : 0, nowOf(opts));
}

/** Whether `text` is only the start of `stored`, with or without a closing "... see more". */
function isCutOff(text: string, stored: string): boolean {
  return foldSpace(stored).startsWith(foldSpace(text).replace(/\s*(…|\.\.\.)\s*((see|show|read) )?(more)?$/i, ""));
}

function recordOne(db: DatabaseSync, input: HiringPostInput, opts: HiringPostsOptions): RecordedHiringPost {
  const now = nowOf(opts);
  const key = postKey(input.link);
  const text = cleanPostText(input.text);
  if (!text) throw new Error("the post has no text");
  const line = (value: string | undefined) => sanitizeOptionalBoardText(value, 500) ?? null;
  const details = [line(input.author), input.profileLink ?? null, line(input.headline), input.postedAt ?? null];
  const find = () => db.prepare("SELECT * FROM hiring_posts WHERE key = ?").get(key) as unknown as Row | undefined;
  const stored = find();
  if (stored?.state === "erased") return { id: stored.id, outcome: "erased", needsReading: false, readingTaken: false };

  let outcome: RecordedHiringPost["outcome"];
  if (!stored) {
    outcome = "new";
    db.prepare(`INSERT INTO hiring_posts (key, link, platform, author, profile_link, headline, posted_at, found_by, text, first_seen, last_seen)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(key, input.link, input.platform, ...details, input.foundBy, text, now, now);
  } else {
    outcome = foldSpace(stored.text) === foldSpace(text) ? "known" : isCutOff(text, stored.text) ? "cut-off" : "changed";
    // Details first seen now fill the gaps; what is there stays, unless the text changed.
    db.prepare(`UPDATE hiring_posts SET last_seen = ?, author = coalesce(author, ?), profile_link = coalesce(profile_link, ?),
      headline = coalesce(headline, ?), posted_at = coalesce(posted_at, ?) WHERE id = ?`).run(now, ...details, stored.id);
    if (outcome === "changed") {
      db.prepare(`UPDATE hiring_posts SET text = ?, text_version = text_version + 1, state = 'open', author = coalesce(?, author),
        profile_link = coalesce(?, profile_link), headline = coalesce(?, headline), posted_at = coalesce(?, posted_at) WHERE id = ?`)
        .run(text, ...details, stored.id);
    }
  }
  const row = find()!;
  // A text that already has a reading keeps it: a later look at the surface
  // must not undo what research showed. update_hiring_post corrects it.
  const readingTaken = !!input.reading && outcome !== "cut-off" && !countingReading(db, row);
  if (readingTaken) addReading(db, row, { by: "agent", reading: input.reading!, reason: "first look" }, false, opts);
  return { id: row.id, outcome, needsReading: !countingReading(db, row), readingTaken };
}

/** Records posts by link. All or nothing: a refused reading saves none of them. */
export function recordHiringPosts(inputs: HiringPostInput[], opts: HiringPostsOptions = {}): RecordedHiringPost[] {
  return write(opts, (db) => inputs.map((input, index) => {
    try {
      return recordOne(db, input, opts);
    } catch (e) {
      throw new Error(`hiring posts: post ${index + 1}: ${(e as Error).message}. Nothing was saved.`);
    }
  }));
}

function ordinaryReasons(row: Row, reading: StoredReading, settings: HiringPosts): string[] {
  const role = settings.roles?.findIndex((r) => r.id === reading.roleId) ?? -1;
  return [
    ...(role >= 0 ? [`role ${role + 1} of ${settings.roles!.length}: ${settings.roles![role]!.label}`] : []),
    reading.pay === "unknown" ? "pay not stated" : reading.pay === "paid" ? "paid" : "equity only",
    row.posted_at ? `posted ${row.posted_at}` : `first seen ${row.first_seen.slice(0, 10)}, post date not shown`,
  ];
}

const NOT_A_HIRE: Record<Exclude<Reading["intent"], "hiring" | "unclear">, string> = {
  offering: "sells a service", seeking: "looks for work", recruiter: "hires for others", other: "not a hire",
};

function asideReason(db: DatabaseSync, row: Row, reading: StoredReading, company: string | null, settings: HiringPosts): string | undefined {
  const head = headOf(db, row.id);
  if (head !== row.id) return `same need as #${head}`;
  if (reading.intent !== "hiring") return NOT_A_HIRE[reading.intent as keyof typeof NOT_A_HIRE];
  if (reading.roleId === null || (settings.roles?.length && !settings.roles.some((role) => role.id === reading.roleId))) return "none of your roles";
  const country = reading.country?.toLowerCase();
  if (country && settings.countries && !settings.countries.some((name) => name.toLowerCase() === country)) return "hires in a country you left out";
  if (reading.pay === "equity-only" && settings.equityOnly === "aside") return "equity only";
  if (company && knownScam({ db }, company)) return "scam mark on the company";
  // By profile link only: a shared name is no proof that it is the same person.
  const profile = row.profile_link;
  if (profile && (knownScam({ db }, undefined, profile) || knownScam({ db }, undefined, linkedinProfileHandle(profile)))) return "scam mark on the author";
  return undefined;
}

function researchOf(db: DatabaseSync, row: Row, company: string | null, now: string): HiringPostView["research"] {
  const key = canonicalCompanyKey(company);
  const dossier = key ? getResearchDossier("company", key, { db }) : undefined;
  // A read that failed or met a login wall found nothing out.
  if (dossier && dossier.expiresAt > now && ["verified", "partial", "bypassed"].includes(dossier.status)) return "company dossier";
  return row.pages_tried ? "nothing public" : null;
}

function evaluate(db: DatabaseSync, row: Row, opts: HiringPostsOptions): { place: Place; view: HiringPostView } {
  const settings = opts.settings ?? {};
  const reading = countingReading(db, row);
  const company = row.company ?? reading?.company ?? null;
  const research = researchOf(db, row, company, nowOf(opts));
  let place: Place;
  let reasons: string[];
  const aside = reading && reading.intent !== "unclear" ? asideReason(db, row, reading, company, settings) : undefined;
  if (row.state === "gone") [place, reasons] = ["gone", ["removed or filled"]];
  else if (!reading) [place, reasons] = ["unclear", ["needs a reading"]];
  else if (reading.intent === "unclear") [place, reasons] = ["unclear", ["can't be told from the text"]];
  else if (aside) [place, reasons] = ["aside", [aside]];
  else [place, reasons] = [research ? "ranked" : "toResearch", ordinaryReasons(row, reading, settings)];
  if (reading?.by !== "owner" && place !== "gone") {
    const earlier = readingsOf(db, row.id).filter((r) => r.by === "owner").at(-1);
    if (earlier) reasons = [...reasons, `you read an earlier text of it as ${earlier.intent}`];
  }
  return {
    place,
    view: {
      id: row.id, platform: row.platform, link: row.link, author: row.author, profileLink: row.profile_link, headline: row.headline,
      postedAt: row.posted_at, firstSeen: row.first_seen, lastSeen: row.last_seen, foundBy: row.found_by, text: row.text,
      state: place === "gone" || place === "aside" ? place : "open", needsReading: !reading,
      intent: reading?.intent ?? null, readBy: reading?.by ?? null, hiresFor: reading?.hiresFor ?? "unknown", roleId: reading?.roleId ?? null,
      company: company ?? "unknown", contactWish: reading?.contactWish ?? "unknown", pay: reading?.pay ?? "unknown", country: reading?.country ?? "unknown",
      quotes: reading?.quotes ?? [], founder: row.founder_note && row.founder_link ? { note: row.founder_note, link: row.founder_link } : null,
      research, pagesTried: row.pages_tried ? JSON.parse(row.pages_tried) as string[] : [], reasons,
    },
  };
}

/** The post that stands for the need `id` belongs to: the last open one it is joined to, so a removed post never hides a live one. */
function headOf(db: DatabaseSync, id: number): number {
  let head = id;
  for (let next: number | null = id; next !== null;) {
    const row = db.prepare("SELECT same_as, state FROM hiring_posts WHERE id = ?").get(next)!;
    if (row.state === "open") head = next;
    next = row.same_as as number | null;
  }
  return head;
}

export function updateHiringPost(id: number, input: HiringPostUpdate, opts: HiringPostsOptions = {}): HiringPostView | { id: number; state: "erased" } {
  return write(opts, (db) => {
    const find = () => db.prepare("SELECT * FROM hiring_posts WHERE id = ?").get(id) as unknown as Row | undefined;
    const row = find();
    if (!row) throw new Error(`hiring posts: no post #${id}`);
    if (row.state === "erased") throw new Error(`hiring posts: post #${id} was erased`);
    if (input.erase) {
      erase(db, id);
      return { id, state: "erased" as const };
    }
    if (input.reading) {
      const before = evaluate(db, row, opts);
      const shown = (before.place === "toResearch" || before.place === "ranked") && before.view.readBy === "agent";
      addReading(db, row, input.reading, input.reading.by === "owner" && shown, opts);
    }
    const set = (column: string, value: string | number | null) => db.prepare(`UPDATE hiring_posts SET ${column} = ? WHERE id = ?`).run(value, id);
    if (input.company !== undefined) set("company", input.company);
    if (input.founder) {
      set("founder_note", input.founder.note);
      set("founder_link", input.founder.link);
    }
    if (input.research) set("pages_tried", JSON.stringify(input.research.pages));
    if (input.gone !== undefined) set("state", input.gone ? "gone" : "open");
    if (input.sameAs !== undefined) {
      if (input.sameAs !== null && !db.prepare("SELECT 1 FROM hiring_posts WHERE id = ? AND state <> 'erased'").get(input.sameAs)) throw new Error(`hiring posts: no post #${input.sameAs}`);
      const head = input.sameAs === null ? null : headOf(db, input.sameAs);
      if (head === id) throw new Error(`hiring posts: #${input.sameAs} is already the same need as #${id}`);
      // The head may still point to a removed post; it now stands for itself, so no circle can form.
      if (head !== null) db.prepare("UPDATE hiring_posts SET same_as = NULL WHERE id = ?").run(head);
      set("same_as", head);
    }
    return evaluate(db, find()!, opts).view;
  });
}

function share(answered: number, right: number) {
  return { answered, right, share: answered < ENOUGH_ANSWERS ? "too few to say" as const : Math.round((right / answered) * 100) / 100 };
}

/** Of the posts the agent's reading had shown and the owner answered, how many the owner calls a hire. */
function corrected(db: DatabaseSync) {
  const answers = db.prepare(`SELECT platform, (SELECT intent FROM hiring_post_readings r WHERE r.post_id = p.id AND r.by = 'owner' ORDER BY id DESC LIMIT 1) AS intent
    FROM hiring_posts p WHERE EXISTS (SELECT 1 FROM hiring_post_readings r WHERE r.post_id = p.id AND r.answers_shown = 1) ORDER BY platform`).all();
  const tally = (rows: typeof answers) => share(rows.length, rows.filter((row) => row.intent === "hiring").length);
  return {
    ...tally(answers),
    platforms: [...new Set(answers.map((row) => String(row.platform)))].map((platform) => ({ platform, ...tally(answers.filter((row) => row.platform === platform)) })),
  };
}

export interface HiringPostQuery {
  view?: "unclear" | "aside" | "gone";
  id?: number;
  limit?: number;
}

/**
 * By default the posts to research and the ranked ones; with `view` one of
 * the other piles, with `id` one post and all its readings. Writes nothing:
 * a post past its time is left out until the next write erases it.
 */
export function listHiringPosts(query: HiringPostQuery = {}, opts: HiringPostsOptions = {}) {
  const db = open(opts);
  const rows = db.prepare(`SELECT * FROM hiring_posts WHERE state <> 'erased' AND NOT (${EXPIRED}) AND (? IS NULL OR id = ?) ORDER BY last_seen DESC, id DESC`)
    .all(keptSince(opts), query.id ?? null, query.id ?? null) as unknown as Row[];
  const all = rows.map((row) => evaluate(db, row, opts));
  if (query.id !== undefined) return { posts: all.map(({ view }) => ({ ...view, readings: readingsOf(db, view.id) })) };
  const at = (place: Place) => all.filter((post) => post.place === place).map((post) => post.view);
  if (query.view) return { posts: at(query.view).slice(0, query.limit) };

  const roles = opts.settings?.roles?.map((role) => role.id) ?? [];
  const pay = ["paid", "unknown", "equity-only"];
  const date = (post: HiringPostView) => post.postedAt ?? post.firstSeen;
  const ordered = (place: Place) => at(place).sort((a, b) =>
    roles.indexOf(a.roleId ?? "") - roles.indexOf(b.roleId ?? "") || pay.indexOf(a.pay) - pay.indexOf(b.pay) || date(b).localeCompare(date(a)) || b.id - a.id);
  const toResearch = ordered("toResearch");
  const ranked = ordered("ranked").map((post, index) => ({ ...post, rank: index + 1 }));
  const unread = at("unclear").filter((post) => post.needsReading).length;
  return {
    toResearch: toResearch.slice(0, query.limit),
    ranked: ranked.slice(0, query.limit),
    counts: { toResearch: toResearch.length, ranked: ranked.length, needsReading: unread, unclear: at("unclear").length - unread, aside: at("aside").length, gone: at("gone").length },
    corrected: corrected(db),
  };
}
