import { finishAsSubmitted } from "./apply-queue.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
import type { StuckItem } from "../apply/stuck.js";

export type WorkState = "stuck" | "reopened" | "owner-cleared" | "refused" | "submitted" | "abandoned";
export interface Checkpoint {
  questionId: string;
  tabId: string;
  page: string;
  step: string;
  filledFields: string[];
}

export interface WorkRow {
  checkpoint_json: string | null;
  state: WorkState;
  holder: string | null;
  lease_until: string | null;
  tab_url: string | null;
  refusal_code: string | null;
  reason: string | null;
  updated_at: string;
  history_json: string;
  blocker_json: string;
}

export function workFor(item: Pick<StuckItem, "gigKey" | "episodeStartedAt">, db = getDb()) {
  return db.prepare("SELECT * FROM stuck_work WHERE gig_key=? AND episode_started_at=?")
    .get(item.gigKey, item.episodeStartedAt) as unknown as WorkRow | undefined;
}

export function activeLease(key: string, now: string, db = getDb()) {
  return db.prepare("SELECT holder,state FROM stuck_work WHERE gig_key=? AND lease_until>?")
    .get(key, now) as { holder: string; state: WorkState } | undefined;
}

export function postingClosed(key: string, now: string, db = getDb()) {
  return !!db.prepare("SELECT 1 FROM gigs WHERE key=? AND (unavailable_since IS NOT NULL OR julianday(closes_at)<=julianday(?))").get(key, now);
}

export function blockerReport(item: StuckItem, db = getDb()) {
  return db.prepare(`SELECT tab_url,detail,observed_at FROM apply_browser_reports
    WHERE gig_key=? AND status='blocked' AND julianday(observed_at)>=julianday(?)
    ORDER BY julianday(observed_at) DESC LIMIT 1`).get(item.gigKey, item.episodeStartedAt);
}

type Move = {
  state: WorkState;
  holder?: string;
  reason?: string;
  refusalCode?: string;
  note?: string;
  questionId?: string;
  via: "park" | "resume" | "set" | "report" | "sweep" | "record";
  channel?: string;
};

// Called with the current evidence inside the caller's transaction. Only
// resume may acquire a fresh lease. Owner buttons never impersonate a holder.
export function transition(item: StuckItem, move: Move, opts: DbOption & { now: string; minutes?: number }) {
  const { db = getDb(), now } = opts;
  return withTransaction(db, () => {
    const old = workFor(item, db);
    const from = old?.state ?? "stuck";
    const { via, holder, reason, refusalCode } = move;
    const to = via === "resume" && from === "owner-cleared" ? from : move.state;
    const live = !!old?.lease_until && old.lease_until > now;
    if (to === "owner-cleared" && via === "set" && old?.checkpoint_json &&
        move.questionId !== JSON.parse(old.checkpoint_json).questionId) {
      throw new Error("Answer the current parked question");
    }
    const owner = via === "set" && !holder;
    const system = via !== "park" && via !== "resume" && via !== "set";
    const lease = activeLease(item.gigKey, now, db);
    if (!system && holder && lease && lease.holder !== holder) throw new Error("Lease held by " + lease.holder);
    const renew = live && holder === old?.holder;
    const undo = from === "abandoned" && to === "stuck" && owner && reason === "undo";
    const terminal = to === "submitted" || to === "abandoned";
    let allowed = false;
    if (undo) {
      if (postingClosed(item.gigKey, now, db)) throw new Error("Posting closed");
      allowed = true;
    } else if (from !== "submitted" && from !== "abandoned") {
      if (via === "park") allowed = holder ? to === "reopened" : !live && to === "stuck";
      else if (via === "record") allowed = to === "submitted" && !!move.channel && now >= item.episodeStartedAt;
      else if (to === "abandoned") {
        if (!reason?.trim()) throw new Error("Abandon requires a reason");
        allowed = owner || via === "sweep";
      } else if (via === "sweep") allowed = to === "stuck" && !!old?.lease_until && !live;
      else if (via === "report") allowed = from === "owner-cleared" && to === "reopened" && live;
      else if (via === "resume") allowed = !!holder && ((from === "stuck" && !lease) || (renew && from === to));
      else if (from === "refused") allowed = !!holder && !lease && (to === "owner-cleared" || to === "reopened");
      else if (live) {
        if (from === to) allowed = renew;
        else if (from === "reopened") allowed = to === "owner-cleared" && (owner || (renew && !!move.note?.trim()));
        else if (from === "owner-cleared") allowed = (owner && to === "reopened") || (renew && to === "refused" && !!refusalCode?.trim());
      }
    }
    if (!allowed) throw new Error("Illegal stuck transition " + from + " to " + to +
      (from === "abandoned" ? ". Undo first." : ". Ask the agent first, check the lease, observation note or refusal code."));

    const actor = system ? "system" : owner ? "owner-app" : "agent";
    const leased = to === "reopened" || to === "owner-cleared";
    const until = !leased ? null : holder ? new Date(Date.parse(now) + (opts.minutes ?? 30) * 60000).toISOString() : old!.lease_until;
    const resolved = to === "submitted" ? (renew ? "work-together" : move.channel!) : null;
    const report = blockerReport(item, db);
    const history: unknown[] = JSON.parse(old?.history_json ?? "[]");
    history.push({ ...move, state: to, actor, at: now });
    db.prepare(`INSERT INTO stuck_work (gig_key,episode_started_at,state,holder,lease_until,blocker_json,
      tab_url,tab_url_checked_at,refusal_code,reason,actor,resolved_by,history_json,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(gig_key,episode_started_at) DO UPDATE SET state=excluded.state,holder=excluded.holder,
      lease_until=excluded.lease_until,blocker_json=excluded.blocker_json,tab_url=excluded.tab_url,
      tab_url_checked_at=excluded.tab_url_checked_at,refusal_code=excluded.refusal_code,reason=excluded.reason,
      actor=excluded.actor,resolved_by=excluded.resolved_by,history_json=excluded.history_json,updated_at=excluded.updated_at`)
      .run(item.gigKey,item.episodeStartedAt,to,leased ? holder ?? old!.holder : null,until,JSON.stringify(item),
        report?.tab_url ?? old?.tab_url ?? null,report?.observed_at ?? null,to === "refused" ? refusalCode! : null,
        reason ?? null,actor,resolved,JSON.stringify(history),now);
    if (terminal) db.prepare("UPDATE stuck_work SET checkpoint_json=NULL WHERE gig_key=? AND episode_started_at=?")
      .run(item.gigKey, item.episodeStartedAt);
    if (terminal || undo) {
      if (to === "submitted") {
        const rows = db.prepare("SELECT id FROM apply_queue WHERE gig_key=? AND state!='done'").all(item.gigKey);
        for (const row of rows) finishAsSubmitted(db, Number(row.id), now, "Application recorded");
      } else {
        db.prepare(`UPDATE apply_queue SET state=?,last_status=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=?
        WHERE gig_key=? AND (state!='done' OR last_status IN ('abandoned','filled'))`)
          .run(undo ? "parked" : "done",to,now,item.gigKey);
      }
      if (terminal) db.prepare("UPDATE issues SET resolved_at=? WHERE dedupe_key=? AND resolved_at IS NULL")
        .run(now,"stuck:" + item.gigKey + ":" + item.episodeStartedAt);
    }
    return workFor(item, db)!;
  });
}
