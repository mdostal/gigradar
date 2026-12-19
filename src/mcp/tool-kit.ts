// Shared building blocks for every MCP tool module under src/mcp/tools/
// (PANT-1556): result helpers, the four annotation profiles from
// docs/t3-integration.md's "MCP tools" table, and the enums/descriptions
// several tools repeat.
//
// Annotations matter for real: T3 Code asks the user before an MCP App runs
// any tool that isn't read-only, so `readOnlyHint` must be accurate. A read
// tool marked as a write causes needless prompts; a write tool marked
// read-only skips the user's consent, which is a bug. Every tool must use
// one of the profiles below (src/mcp/__tests__/annotations.test.ts pins
// each tool to its profile).
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { readRawConfig } from "../lib/config/save.js";
import type { GigStatus } from "../lib/store/types.js";
import type { MatchBand, Tier } from "../lib/types.js";

/** Reads local state only. Safe to call without asking. */
export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** Writes local state; calling it twice with the same arguments ends in the same state. */
export const WRITE_IDEMPOTENT: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** Writes local state and talks to the network (job sites). */
export const WRITE_OPEN_WORLD: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

/** Writes local state; not idempotent (e.g. an LLM call that stores a fresh row, a state transition). */
export const WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

/** Successful tool result: JSON-serializes `data` into the single text content block every tool here returns. */
/**
 * The owner's `profile.timezone` from the raw config, the zone a date-only
 * submission and the daily cap's local days are read in; undefined when
 * the config has none (the store then uses UTC).
 */
export function ownerTimeZone(): string | undefined {
  const profile = readRawConfig().profile as { timezone?: unknown } | undefined;
  return typeof profile?.timezone === "string" && profile.timezone.trim() ? profile.timezone : undefined;
}

/** A submission time with its offset, or a date-only day read in the owner's zone. */
export const submittedAtSchema = z.union([z.iso.datetime({ offset: true }), z.iso.date()]);

export function toolOk(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

/**
 * Every tool handler funnels its catch block through this, so a thrown
 * src/lib error becomes a clean MCP `isError: true` result, never an
 * uncaught exception that could crash the stdio process. Only `e.message`
 * is surfaced (never the raw thrown value), matching this codebase's rule
 * that error messages name what went wrong without carrying a secret.
 */
export function toolError(e: unknown): CallToolResult {
  const message = e instanceof Error ? e.message : String(e);
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

/** Runs `fn` and wraps its result (or thrown error) as a tool result. */
export async function runTool(fn: () => unknown | Promise<unknown>): Promise<CallToolResult> {
  try {
    return toolOk(await fn());
  } catch (e) {
    return toolError(e);
  }
}

/**
 * GigStatus (src/lib/store/types.ts) is a compile-time-only union, so the
 * values are duplicated here for the zod input schemas. The
 * `satisfies` clause catches a typo'd or too-wide array; the
 * `_Assert...Exhaustive` type below catches GigStatus gaining a member this
 * array forgets.
 */
export const GIG_STATUS_VALUES = [
  "new",
  "applied",
  "interview",
  "archived",
  "ignored",
] as const satisfies readonly GigStatus[];
type AssertNever<T extends never> = T;
type _AssertGigStatusValuesExhaustive = AssertNever<Exclude<GigStatus, (typeof GIG_STATUS_VALUES)[number]>>;

/** Same rationale as GIG_STATUS_VALUES, for Tier (src/lib/types.ts). */
export const GIG_TIER_VALUES = ["green", "yellow", "red"] as const satisfies readonly Tier[];
type _AssertTierValuesExhaustive = AssertNever<Exclude<Tier, (typeof GIG_TIER_VALUES)[number]>>;

/** Same rationale as GIG_STATUS_VALUES, for MatchBand (src/lib/types.ts). */
export const MATCH_BAND_VALUES = ["in-band", "near-band", "out-of-band"] as const satisfies readonly MatchBand[];
type _AssertBandValuesExhaustive = AssertNever<Exclude<MatchBand, (typeof MATCH_BAND_VALUES)[number]>>;

export const GIG_KEY_DESCRIPTION =
  "The opaque `key` field from list_gigs's output, identifying one specific gig. Always copy this value verbatim from a prior list_gigs call's result — never construct it yourself.";

export const DRAFT_KEY_DESCRIPTION =
  "The opaque gig `key` the draft belongs to (a draft's `gigKey` from list_drafts, or a gig `key` from list_gigs). Copy it verbatim — never construct it yourself.";

/** zod schema for an opaque gig key. */
export const gigKeySchema = z.string().min(1).describe(GIG_KEY_DESCRIPTION);

/** Errors carry the tool name so an agent can tell which call failed. */
export function notFound(tool: string, what: string, key: string): Error {
  return new Error(`${tool}: no ${what} found with key "${key}"`);
}

/** Default page size for list_* MCP tools that can grow without bound. */
export const DEFAULT_LIST_LIMIT = 50;

export const listLimitSchema = z
  .number()
  .int()
  .positive()
  .optional()
  .describe(`Maximum number of rows to return (default ${DEFAULT_LIST_LIMIT}).`);

export const listCursorSchema = z
  .string()
  .min(1)
  .optional()
  .describe("Opaque pagination cursor from a prior call's `nextCursor` to fetch the next page.");

export function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new Error("Invalid pagination cursor");
  }
  const offset = (parsed as { offset?: unknown } | null)?.offset;
  if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
    throw new Error("Invalid pagination cursor");
  }
  return offset;
}

export interface PageSlice<T> {
  items: T[];
  total: number;
  nextCursor: string | null;
}

/** Slice an already stably ordered array into one page with total count and nextCursor. */
export function paginateList<T>(items: readonly T[], opts: { limit?: number; cursor?: string } = {}): PageSlice<T> {
  const limit = opts.limit ?? DEFAULT_LIST_LIMIT;
  const offset = opts.cursor ? decodeCursor(opts.cursor) : 0;
  const page = items.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  const nextCursor = nextOffset < items.length ? encodeCursor(nextOffset) : null;
  return { items: page, total: items.length, nextCursor };
}
