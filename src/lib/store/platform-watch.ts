import type { WatchItem, WatchPageKind } from "../accounts/platform-watch-page.js";
import type { AccountConfig } from "../types.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

export interface WatchSuggestion {
  relevance: string;
  action: string;
}

export interface WatchChange {
  description: string;
  item: WatchItem;
  previous?: WatchItem;
  suggestion?: WatchSuggestion;
}

interface WatchPage {
  accountId: string;
  platform: string;
  kind: WatchPageKind;
  url: string;
  takenAt: string;
  items: WatchItem[];
}

export interface WatchCapture extends WatchPage {
  id: number;
  changes: WatchChange[];
}

interface CaptureRow {
  id: number;
  account_id: string;
  platform: string;
  kind: WatchPageKind;
  url: string;
  taken_at: string;
  items: string;
  changes: string;
}

function decode(row: CaptureRow): WatchCapture {
  return {
    id: row.id,
    accountId: row.account_id,
    platform: row.platform,
    kind: row.kind,
    url: row.url,
    takenAt: row.taken_at,
    items: JSON.parse(row.items) as WatchItem[],
    changes: JSON.parse(row.changes) as WatchChange[],
  };
}

function itemKey(item: WatchItem): string {
  return JSON.stringify([item.kind, item.kind === "section" && item.url ? item.url : item.title.toLowerCase()]);
}

export function diffWatchItems(previous: WatchItem[], current: WatchItem[]): WatchChange[] {
  const oldItems = new Map(previous.map((item) => [itemKey(item), item]));
  const changes: WatchChange[] = [];
  for (const item of current) {
    const old = oldItems.get(itemKey(item));
    if (!old) {
      changes.push({ description: `New ${item.kind}: ${item.title}`, item });
      continue;
    }
    const fields = [
      ["title", "title"],
      ["dates", "dates"],
      ["terms", "terms"],
      ["state", "your status"],
      ["url", "link"],
    ] as const;
    const changed = fields.filter(([key]) => old[key] !== item[key]).map(([, label]) => label);
    if (changed.length) changes.push({
      description: `${item.title} changed ${changed.join(", ")}.`,
      item,
      previous: old,
    });
  }
  return changes;
}

/** Compare and write under one transaction so concurrent imports share the same timeline. */
export function saveWatchCapture(page: WatchPage, opts: DbOption = {}): WatchCapture {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    // Repeated navigation menus in the same rendered page represent one observation.
    const observed = new Map(page.items.map((item) => [itemKey(item), item]));
    const uniqueItems = [...observed.values()];
    const pageKey = [page.accountId, page.platform, page.kind, page.url] as const;
    const items = JSON.stringify(uniqueItems);
    const existing = db.prepare(`
      SELECT * FROM platform_watch_captures WHERE account_id = ? AND platform = ? AND kind = ? AND url = ? AND taken_at = ?
    `).get(...pageKey, page.takenAt) as CaptureRow | undefined;
    if (existing) {
      if (existing.items !== items) throw new Error("A different capture already uses this page and timestamp.");
      return decode(existing);
    }
    const previous = db.prepare(`
      SELECT * FROM platform_watch_captures WHERE account_id = ? AND platform = ? AND kind = ? AND url = ?
      ORDER BY taken_at DESC LIMIT 1
    `).get(...pageKey) as CaptureRow | undefined;
    if (previous && previous.taken_at > page.takenAt) {
      throw new Error("Import this page's captures in chronological order.");
    }
    const changes = previous ? diffWatchItems(decode(previous).items, uniqueItems) : [];
    const inserted = db.prepare(`
      INSERT INTO platform_watch_captures (account_id, platform, kind, url, taken_at, items, changes)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(...pageKey, page.takenAt, items, JSON.stringify(changes));
    return { id: Number(inserted.lastInsertRowid), ...page, items: uniqueItems, changes };
  });
}

export function listWatchCaptures(account: Pick<AccountConfig, "id" | "platform">, limit: number, opts: DbOption = {}): WatchCapture[] {
  const rows = (opts.db ?? getDb()).prepare(`
    SELECT * FROM platform_watch_captures WHERE account_id = ? AND platform = ?
    ORDER BY taken_at DESC, id DESC LIMIT ?
  `).all(account.id, account.platform, limit) as unknown as CaptureRow[];
  return rows.map(decode);
}

export function saveWatchSuggestions(id: number, changes: WatchChange[], opts: DbOption = {}): void {
  (opts.db ?? getDb()).prepare("UPDATE platform_watch_captures SET changes = ? WHERE id = ?")
    .run(JSON.stringify(changes), id);
}

export interface ObservedProgramState {
  name: string;
  state: string;
  url: string;
  observedAt: string;
}

export function observedProgramStates(account: Pick<AccountConfig, "id" | "platform">, opts: DbOption = {}): ObservedProgramState[] {
  const rows = (opts.db ?? getDb()).prepare(`
    SELECT capture.* FROM platform_watch_captures AS capture
    WHERE capture.account_id = ? AND capture.platform = ? AND capture.kind = 'program'
      AND capture.taken_at = (
        SELECT MAX(prior.taken_at) FROM platform_watch_captures AS prior
        WHERE prior.account_id = capture.account_id AND prior.platform = capture.platform
          AND prior.kind = capture.kind AND prior.url = capture.url
      )
    ORDER BY capture.taken_at DESC, capture.id DESC
  `).all(account.id, account.platform) as unknown as CaptureRow[];
  const states = new Map<string, ObservedProgramState>();
  for (const capture of rows.map(decode)) {
    for (const item of capture.items) {
      if (item.kind !== "program" || !item.state || states.has(itemKey(item))) continue;
      states.set(itemKey(item), { name: item.title, state: item.state, url: item.url ?? capture.url, observedAt: capture.takenAt });
    }
  }
  return [...states.values()];
}
