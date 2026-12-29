import type { DatabaseSync } from "node:sqlite";
import { listEpisodes } from "./episodes.js";
import { getPerson, listInteractions, type UpsertPersonInput } from "./people.js";

const WINDOW = 30 * 86_400_000;
type Kind = "booked" | "attended" | "promised-link" | "delivered-link" | "sent" | "received";
type Evidence = { kind: Kind; at: string; source: string };

export function ensureIntroSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS intro_context (
      id INTEGER PRIMARY KEY REFERENCES networking_opportunities(id) ON DELETE CASCADE,
      label TEXT, email TEXT
    );
    CREATE INDEX IF NOT EXISTS intro_email ON intro_context(email);
    CREATE TABLE IF NOT EXISTS intro_mail (
      intro INTEGER REFERENCES intro_context(id) ON DELETE CASCADE,
      ref TEXT, at TEXT, kind TEXT, PRIMARY KEY(intro, ref, kind)
    );
  `);
}

// Pin the supplied address. People memory can merge namesakes by name.
export function saveIntro(db: DatabaseSync, id: number, label?: string, people: UpsertPersonInput[] = []) {
  const person = people.length === 1 ? people[0] : undefined;
  const handles = person?.handles ?? (person?.id ? getPerson(person.id, { db })?.handles : []);
  const emails = handles?.filter(h => h.channel.toLowerCase() === "email");
  const email = emails?.length === 1 ? emails[0]!.handle.trim().toLowerCase() : "";
  db.prepare(`INSERT INTO intro_context VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET label=excluded.label
    WHERE excluded.label IS NOT NULL AND label IS NOT excluded.label`).run(id, label ?? null,
    /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : null);
}

export function linkEvidence(text: string): "promised-link" | "delivered-link" | undefined {
  if (/\b(?:will|i['’]ll|promised to|to do|action item)\b.{0,50}\b(?:send|share|forward)\b.{0,50}\blink\b/i.test(text)
    || /^\s*[-*]?\s*(?:send|share)\b.{0,50}\blink\b/im.test(text)) return "promised-link";
  if (/\b(?:here(?:['’]s| is)|as promised|link|sharing)\b[^\n]{0,80}https?:\/\/[^\s]+/i.test(text)
    || /\b(?:sent|shared|delivered) (?:the |a )?(?:promised )?link\b/i.test(text)) return "delivered-link";
}

export function captureIntroMail(db: DatabaseSync, email: string, ref: string, time: number, kind: Kind) {
  const rows = db.prepare(`SELECT c.id FROM intro_context c JOIN networking_opportunities o ON o.id=c.id
    WHERE c.email=? AND o.date < ? AND o.date >= ?`).all(email, new Date(time).toISOString(), new Date(time - WINDOW).toISOString());
  if (rows.length === 1) db.prepare("INSERT OR IGNORE INTO intro_mail VALUES (?, ?, ?, ?)")
    .run(rows[0]!.id!, ref, new Date(time).toISOString(), kind);
}

export function reconcileIntro(db: DatabaseSync, intro: { id: number; date: string; status: string; people: { id: number }[] }, now: number) {
  const context = db.prepare("SELECT label, email FROM intro_context WHERE id=?").get(intro.id);
  const platformLabel = typeof context?.label === "string" ? context.label : null;
  const email = context?.email;
  const person = intro.people.length === 1 && getPerson(intro.people[0]!.id, { db });
  const evidence: Evidence[] = [];
  const start = Date.parse(intro.date);
  const end = Math.min(now, start + WINDOW);
  if (!email || !person || !person.handles.some(h => h.channel === "email" && h.handle === email)
    || db.prepare(`SELECT 1 FROM intro_context c JOIN networking_opportunities o ON o.id=c.id
      WHERE c.email=? AND c.id<>? AND o.date BETWEEN ? AND ?`).get(email, intro.id,
        new Date(start - WINDOW).toISOString(), new Date(end).toISOString())) {
    return { platformLabel, evidence, unresolved: true, action: "Reply to the introduction" };
  }
  function add(kind: Kind, at: string, source: string) {
    const time = Date.parse(at);
    if (time > start && time <= end) evidence.push({ kind, at: new Date(time).toISOString(), source });
  }
  for (const row of db.prepare("SELECT kind, at FROM intro_mail WHERE intro=?").all(intro.id)) {
    add(row.kind as Kind, String(row.at), "mail");
  }
  const dates = { since: intro.date, through: new Date(end).toISOString() };
  for (const episode of listEpisodes({ source: "mail", ...dates }, { db })) {
    if (!episode.participants.some(p => !p.owner && p.email?.trim().toLowerCase() === email)) continue;
    if (episode.metadata.fromOwner === false) add("received", episode.occurredAt, "mail");
    if (episode.metadata.fromOwner === true) {
      add("sent", episode.occurredAt, "mail");
      const link = linkEvidence(episode.body);
      if (link) add(link, episode.occurredAt, "mail");
    }
  }
  for (const episode of listEpisodes({ source: "circleback", ...dates }, { db })) {
    if (!episode.participants.some(p => !p.owner && p.email?.trim().toLowerCase() === email)) continue;
    add("attended", episode.occurredAt, "circleback");
    if (linkEvidence(episode.body) === "promised-link") add("promised-link", episode.occurredAt, "circleback");
  }
  if (person.handles.filter(h => h.channel === "email").length === 1) {
    for (const item of listInteractions({ personIds: [person.id] }, { db })) {
      const { summary, occurredAt, kind } = item;
      if (item.source === "calendar" || /\b(?:booked|scheduled|invitation|invite)\b/i.test(summary)) {
        add("booked", occurredAt, "interaction");
      } else if (kind === "call-note" || kind === "interview") {
        if (/\b(?:cancelled|canceled|no.show|missed)\b/i.test(summary)) continue;
        add("attended", occurredAt, "interaction");
        if (linkEvidence(summary) === "promised-link") add("promised-link", occurredAt, "interaction");
      } else if (/^(?:e?mail|gmail)$/i.test(item.source)) {
        if (kind === "inbound-message") add("received", occurredAt, "interaction");
        if (kind === "outbound-message") {
          add("sent", occurredAt, "interaction");
          const link = linkEvidence(summary);
          if (link) add(link, occurredAt, "interaction");
        }
      }
    }
  }
  evidence.sort((a, b) => a.at.localeCompare(b.at));
  const latest = (kind: Kind) => evidence.filter(e => e.kind === kind).at(-1)?.at ?? "";
  const pending = latest("promised-link") && latest("promised-link") >= latest("delivered-link");
  const met = Boolean(latest("attended"));
  const answered = met || latest("delivered-link") || (latest("sent") && latest("received"));
  const action = pending ? "Send the promised link" : answered ? null : "Reply to the introduction";
  const manualCorrection = answered && intro.status === "open" && (!platformLabel || !/^(?:met|answered|completed|done)$/i.test(platformLabel))
    ? "Review the platform label and mark the introduction " + (met ? "met" : "answered") + " manually."
    : undefined;
  return { platformLabel, evidence, unresolved: false, action, manualCorrection };
}
