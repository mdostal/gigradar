// Backfill of the configured second memory backend (gigradar#400): copies
// what the local store already holds (people, companies and interactions,
// content items, and the owner-confirmed part of the career graph) to the
// backend in `Config.memory`, once. syncRecordsToMemory() keeps a ledger, so
// running it again sends only what is new or changed.
//
// It writes only to the backend gigradar itself is configured with; with
// none configured it sends nothing. Not re-exported from ./index.ts: it
// reads the people, content and career stores, which import the adapter.
import type { DatabaseSync } from "node:sqlite";

import { listCareerEvidence, listCareerNodes, type CareerNode } from "../store/career-graph.js";
import { peopleMemoryRecords } from "../people/index.js";
import { listContent } from "../store/content.js";
import type { ContentItem } from "../content/schema.js";
import type { MemoryRecord } from "./backend.js";
import { syncRecordsToMemory, type MemorySyncOptions, type MemorySyncResult } from "./index.js";

export const CONTENT_MEMORY_KIND = "content";
export const CAREER_MEMORY_KIND = "career";
export const MEMORY_SYNC_SOURCES = ["people", "content", "career"] as const;
export type MemorySyncSource = (typeof MEMORY_SYNC_SOURCES)[number];

/** A content item's text is cut to this many characters: the backend gets a summary to recall it by, not the document. */
const CONTENT_TEXT_MAX = 4_000;
const EVIDENCE_MAX = 5;

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** Enabled content the owner has not marked never-quote. */
export function contentMemoryRecord(item: ContentItem): MemoryRecord | null {
  if (!item.enabled || item.neverQuote) return null;
  return {
    kind: CONTENT_MEMORY_KIND,
    key: item.id,
    text: `${item.kind}: ${item.title} (${item.date})${item.tags.length ? ` [${item.tags.join(", ")}]` : ""}\n${clip(item.text, CONTENT_TEXT_MAX)}`,
    match: `${item.title} ${item.tags.join(" ")} ${clip(item.text, 600)}`,
    fields: { title: item.title, kind: item.kind, date: item.date, useFor: item.useFor, hash: item.hash },
    source: item.source,
    updatedAt: `${item.date}T00:00:00.000Z`,
  };
}

/** A current, owner-confirmed career node with the passages the owner confirmed. Anything inferred or proposed stays local. */
export function careerMemoryRecord(node: CareerNode, opts: { db?: DatabaseSync } = {}): MemoryRecord | null {
  if (node.confirmationState !== "owner_confirmed" || node.invalidatedAt !== null) return null;
  const evidence = listCareerEvidence({ nodeId: node.id }, opts)
    .filter((e) => e.ownerConfirmed && e.stance !== "denies")
    .slice(0, EVIDENCE_MAX)
    .map((e) => `- ${clip(e.passage, 400)}`);
  const when = node.validFrom || node.validTo ? ` (${node.validFrom ?? "?"} to ${node.validTo ?? "now"})` : "";
  const lines = [
    `Career ${node.kind}: ${node.name}${when}`,
    node.summary ? clip(node.summary, 1_000) : null,
    node.fluencyTier ? `Fluency: ${node.fluencyTier}${node.lastPracticedAt ? `, last practiced ${node.lastPracticedAt}` : ""}` : null,
    evidence.length ? `Owner-confirmed evidence:\n${evidence.join("\n")}` : null,
  ].filter((line): line is string => !!line);
  return {
    kind: CAREER_MEMORY_KIND,
    key: `${node.kind}:${node.key}`,
    text: lines.join("\n"),
    match: `${node.name} ${node.kind} ${node.summary ?? ""}`,
    fields: {
      nodeKind: node.kind,
      confirmationState: node.confirmationState,
      name: node.name,
      validFrom: node.validFrom,
      validTo: node.validTo,
      fluencyTier: node.fluencyTier,
      lastPracticedAt: node.lastPracticedAt,
    },
    source: "gigradar career graph (owner confirmed)",
    updatedAt: node.updatedAt,
  };
}

/** The records a backfill offers, from the chosen local sources (default: all). */
export function memoryBackfillRecords(opts: { db?: DatabaseSync; sources?: readonly MemorySyncSource[] } = {}): MemoryRecord[] {
  const sources = new Set(opts.sources ?? MEMORY_SYNC_SOURCES);
  const records: MemoryRecord[] = [];
  if (sources.has("people")) records.push(...peopleMemoryRecords(opts));
  if (sources.has("content")) records.push(...listContent(opts).flatMap((item) => contentMemoryRecord(item) ?? []));
  if (sources.has("career")) records.push(...listCareerNodes({}, opts).flatMap((node) => careerMemoryRecord(node, opts) ?? []));
  return records;
}

/** Copies the chosen local sources to the configured second backend, skipping what it already has. Never throws for a backend failure. */
export async function syncMemory(opts: MemorySyncOptions & { sources?: readonly MemorySyncSource[] } = {}): Promise<MemorySyncResult> {
  return syncRecordsToMemory(memoryBackfillRecords(opts), opts);
}
