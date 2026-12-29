import { recruiterScreen } from "../forensics/recruiter.js";
import { z } from "zod";
import { getDb, withTransaction } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { recordInteraction, upsertPerson } from "../store/people.js";
import type { StoredGig } from "../store/types.js";
import type { StatusTracker, TrackerThread } from "./tracker.js";

const name = z.string().trim().min(1).max(300);
const url = z.url({ protocol: /^https$/ }).max(2000);
const threadSchema = z.object({
  id: z.string().trim().min(1).max(500),
  counterpart: name,
  counterpartHandle: name.optional(),
  company: name.optional(),
  lastMessageAt: z.iso.datetime({ offset: true }),
  direction: z.enum(["inbound", "outbound"]),
  excerpt: z.string().max(280).optional(),
  url,
  title: z.string().trim().min(1).max(500).optional(),
  applicationUrl: url.optional(),
  jobUrl: url.optional(),
  jobId: z.string().trim().min(1).max(200).optional(),
});

export const TrackerThreadsSchema = z.array(threadSchema).max(5000);

export function parseTrackerThreads(input: unknown): TrackerThread[] {
  const parsed = TrackerThreadsSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid board thread data");
  return parsed.data;
}

/** Store message text in SQLite only. People history receives fixed summaries. */
export function recordBoardThreads(
  tracker: StatusTracker,
  input: readonly TrackerThread[],
  match: (thread: TrackerThread) => StoredGig | undefined,
  opts: DbOption & { now?: string } = {},
): number {
  const db = opts.db ?? getDb();
  const observedAt = new Date(opts.now ?? Date.now()).toISOString();
  const threads = parseTrackerThreads(input);
  const screen = recruiterScreen(opts);
  const allowedOrigins = new Set(tracker.threads?.pageUrls.map((address) => new URL(address).origin));
  for (const thread of threads) {
    const address = new URL(thread.url);
    if (!allowedOrigins.has(address.origin) || address.username || address.password) {
      throw new Error("Board thread URL is outside the tracker's messaging origins");
    }
  }

  return withTransaction(db, () => {
    const previous = db.prepare(`
      SELECT gig_key AS gigKey, company, last_message_at AS at, observed_at AS observedAt
      FROM board_message_threads WHERE tracker_id = ? AND thread_id = ?
    `);
    const save = db.prepare(`
      INSERT INTO board_message_threads
        (tracker_id, thread_id, gig_key, counterpart, company, url, last_message_at, direction, excerpt, observed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tracker_id, thread_id) DO UPDATE SET gig_key = excluded.gig_key,
        counterpart = excluded.counterpart, company = excluded.company, url = excluded.url,
        last_message_at = excluded.last_message_at, direction = excluded.direction,
        excerpt = excluded.excerpt, observed_at = excluded.observed_at
    `);
    let count = 0;
    for (const thread of threads) {
      const at = new Date(thread.lastMessageAt).toISOString();
      const old = previous.get(tracker.id, thread.id) as {
        gigKey: string | null; company: string | null; at: string; observedAt: string;
      } | undefined;
      if (old && (old.at > at || (old.at === at && old.observedAt > observedAt))) continue;

      const gig = match(thread);
      const gigKey = gig?.key ?? old?.gigKey ?? undefined;
      const company = thread.company ?? gig?.company ?? old?.company ?? undefined;
      const person = upsertPerson({
        name: thread.counterpart,
        company: company ? { name: company } : undefined,
        handles: thread.counterpartHandle ? [{ channel: tracker.id, handle: thread.counterpartHandle }] : undefined,
        applications: gigKey ? [{ gigKey, relation: "contact" }] : undefined,
      }, { db, now: observedAt });
      const interaction = recordInteraction({
        personId: person.id,
        companyId: person.company?.id ?? undefined,
        gigKey,
        kind: thread.direction === "inbound" ? "board-thread" : "outbound-message",
        occurredAt: at,
        source: `tracker:${tracker.id}`,
        summary: thread.direction === "inbound" ? "Received a board message" : "Replied on the board",
        externalRef: JSON.stringify(["board-thread", tracker.id, thread.id, at, thread.direction]),
      }, { db });
      if (gigKey && !interaction.gigKey) {
        db.prepare("UPDATE interactions SET gig_key = ? WHERE id = ?").run(gigKey, interaction.id);
      }
      save.run(tracker.id, thread.id, gigKey ?? null, thread.counterpart, company ?? person.company?.name ?? null, thread.url,
        at, thread.direction, thread.excerpt ?? null, observedAt);
      const label = thread.direction === "inbound" ? screen(thread.counterpartHandle ?? thread.counterpart, thread.excerpt ?? "", company, gigKey, thread.counterpart) : null;
      db.prepare("UPDATE board_message_threads SET recruiter_label=? WHERE tracker_id=? AND thread_id=?").run(label, tracker.id, thread.id);
      count += 1;
    }
    return count;
  });
}
