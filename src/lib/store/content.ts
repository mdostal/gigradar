import { createHash } from "node:crypto";
import { z } from "zod";
import { ContentInputSchema, MAX_CONTENT_BYTES, type ContentItem } from "../content/schema.js";
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

export function addContent(input: z.input<typeof ContentInputSchema>, { db = getDb() }: DbOption = {}): ContentItem {
  const parsed = ContentInputSchema.parse(input);
  if (Buffer.byteLength(parsed.text) > MAX_CONTENT_BYTES) throw new Error("Content exceeds 1 MiB");
  const hash = createHash("sha256").update(parsed.text).digest("hex");
  const id = createHash("sha256").update(JSON.stringify([parsed.source, hash])).digest("hex").slice(0, 24);
  const item: ContentItem = { ...parsed, date: parsed.date ?? new Date().toISOString().slice(0, 10), id, hash };
  db.prepare("INSERT INTO content_items VALUES (?, ?, ?, ?) ON CONFLICT(source, hash) DO NOTHING")
    .run(id, hash, item.source, JSON.stringify(item));
  return getContent(id, { db }) ?? item;
}

export function getContent(id: string, { db = getDb() }: DbOption = {}): ContentItem | undefined {
  const row = db.prepare("SELECT item_json FROM content_items WHERE id = ?").get(id);
  return row && JSON.parse(String(row.item_json)) as ContentItem;
}

export function listContent({ db = getDb() }: DbOption = {}): ContentItem[] {
  return db.prepare("SELECT item_json FROM content_items ORDER BY rowid DESC").all()
    .map((row) => JSON.parse(String(row.item_json)) as ContentItem);
}

const controls = ContentInputSchema.pick({ tags: true, useFor: true, enabled: true, neverQuote: true });

export function editContent(id: string, input: z.input<typeof controls>): void {
  const parsed = controls.parse(input);
  getDb().prepare("UPDATE content_items SET item_json = json_patch(item_json, ?) WHERE id = ?")
    .run(JSON.stringify(parsed), id);
}

export function deleteContent(id: string): void {
  getDb().prepare("DELETE FROM content_items WHERE id = ?").run(id);
}
