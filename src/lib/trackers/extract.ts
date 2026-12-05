// One page reader, three ways in (#302). A tracker writes a single
// function from a `Document` to rows. `pageExtractor()` turns it into:
// - `script`: the function's own source wrapped as an expression, which
//   gigradar's browser session evaluates in the page (the fetch path) and
//   which any other signed-in browser can evaluate too (the page-side
//   extractor);
// - `parse(html)`: the same function run over a saved copy of the page.
// So a row read live, a row read by someone else's browser and a row read
// from a snapshot cannot drift apart.
//
// Because the function is shipped to a page as text, it must stand alone:
// no imports, no module-level names, no helper declared outside it, and no
// function or class declared by name inside it (callbacks passed inline
// are fine). extract.test.ts runs every built-in tracker's script as text
// to hold that.
import { parseHTML } from "linkedom";
import { z } from "zod";
import type { SourceConfig } from "../types.js";
import type { TrackerRow } from "./tracker.js";

export type RowExtractor = (doc: Document) => TrackerRow[];

export interface PageExtractor {
  script: string;
  parse(html: string): TrackerRow[];
}

export function pageExtractor<Args extends unknown[]>(
  extract: (doc: Document, ...args: Args) => TrackerRow[],
  ...args: Args
): PageExtractor {
  const serializedArgs = args.map((value) => `, ${JSON.stringify(value)}`).join("");
  return {
    script: `(${extract.toString()})(document${serializedArgs})`,
    parse: (html) => extract(parseHTML(html).document as unknown as Document, ...args),
  };
}

const text = (max: number) => z.string().max(max);

/** A row as it arrives from outside the process: an extractor's JSON, a file, an MCP call. Unknown keys are dropped. */
export const TrackerRowSchema = z.object({
  company: text(300).default(""),
  title: text(500).default(""),
  stageLabel: text(200).default(""),
  updatedText: text(200).optional(),
  deadlineText: text(5000).optional(),
  assessmentDomains: z.array(text(253)).max(100).optional(),
  rate: text(200).optional(),
  hours: text(200).optional(),
  applicationUrl: z.string().url().max(2000).optional(),
  jobUrl: z.string().url().max(2000).optional(),
  jobId: text(200).optional(),
  appliedAt: z.iso.datetime({ offset: true }).optional(),
  signals: z.array(text(200)).max(20).optional(),
  list: text(100).optional(),
  thread: z.object({ lastInboundAt: z.iso.datetime({ offset: true }), replied: z.boolean(), inboundText: text(5000).optional(), sender: text(250).optional() }).optional(),
});

/** The most rows one import takes. A board's own list is far shorter; this only stops a runaway paste. */
export const MAX_IMPORT_ROWS = 5000;
export const TrackerRowsSchema = z.array(TrackerRowSchema).max(MAX_IMPORT_ROWS);

/** Validates rows from outside and drops keys left undefined, so a stored snapshot holds only what the page said. */
export function parseTrackerRows(input: unknown): TrackerRow[] {
  return TrackerRowsSchema.parse(input).map((row) => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) if (value !== undefined) out[key] = value;
    return out as unknown as TrackerRow;
  });
}

/**
 * `settings.cdpUrl` of a tracker's source: the endpoint of a browser that
 * is already running and signed in, for `withBrowserSession()` to attach
 * to instead of starting one. A literal or an "env:VAR_NAME" reference;
 * the value is passed on as it is and never logged.
 */
export function cdpUrlFrom(cfg: SourceConfig): string | undefined {
  const configured = cfg.settings?.cdpUrl;
  return typeof configured === "string" && configured.length > 0 ? configured : undefined;
}
