// Board health tools (#506): get_board_health gives each configured board
// one light for a day; record_board_worked lets an agent attest it worked a
// board in the visible T3 tab, the only evidence that turns a signed-in
// board green. Neither opens a browser. get_board_health reads the raw
// config (peekRawConfig(), never a resolved secret) and derives stuck
// applications without writing them.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { getDailyReport } from "../../lib/status/daily-report.js";
import { listStuckApplications } from "../../lib/apply/stuck.js";
import { isValidTimeZone } from "../../lib/apply/zoned-time.js";
import { displayLevels } from "../../lib/config/raw-config-views.js";
import { peekRawConfig } from "../../lib/config/save.js";
import { getSource } from "../../lib/sources/source.js";
import { configuredBoards, getBoardHealth, localDay } from "../../lib/status/board-health.js";
import { MAX_VISIT_URL_LENGTH, recordBoardWorked, storeBoardHealthReaders } from "../../lib/status/board-visits.js";
import { READ_ONLY, WRITE, runTool } from "../tool-kit.js";
import { rawSources } from "./ops.js";

export const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Every configured board's light for the day (no stuck count): get_board_health and open_board_health share it. */
export function boardHealthReport(args: { day?: string } = {}, now: Date = new Date()) {
  const raw = peekRawConfig();
  const profile = typeof raw.profile === "object" && raw.profile !== null ? (raw.profile as Record<string, unknown>) : {};
  const zone = typeof profile.timezone === "string" && isValidTimeZone(profile.timezone) ? profile.timezone : "UTC";
  const day = args.day ?? localDay(now, zone);
  if (!DAY.test(day)) throw new Error(`day must be YYYY-MM-DD, got "${day}".`);
  return getBoardHealth(day, {
    now,
    timeZone: zone,
    schedule: typeof raw.schedule === "string" ? raw.schedule : undefined,
    boards: configuredBoards(rawSources(raw), (id) => getSource(id)?.auth),
    readers: storeBoardHealthReaders({ levels: displayLevels(raw), now: now.toISOString() }),
  });
}

/** get_board_health's result: every configured board's light for the day plus the stuck count. */
export function boardHealthView(args: { day?: string } = {}, now: Date = new Date()) {
  return { ...boardHealthReport(args, now), stuck: listStuckApplications(now, peekRawConfig()).length };
}

export function registerBoardHealthTools(server: McpServer): void {
  server.registerTool("get_daily_report", {
    title: "Read a daily report",
    description: "What happened on one local day, including applications, stuck timelines, boards and replies. For what is due next use get_daily_brief.",
    inputSchema: { day: z.string().regex(DAY).optional().describe("Local YYYY-MM-DD, default today.") },
    annotations: READ_ONLY,
  }, args => runTool(() => getDailyReport(args.day)));

  server.registerTool(
    "get_board_health",
    {
      title: "Board health",
      description:
        "One light per configured board for a day (the owner's local day; today by default): worked, partial, not-worked, not-yet or no-data, with fullyWorked, a cause, a fix (open-in-t3-tab or retry-source), crawled and applied counts, counts of unworked, held and done coverage gigs, the held gigs with their reason and release date (held gigs never keep a board from fullyWorked), and the evidence (agent-attested or headless). A signed-in board is worked only after record_board_worked; a public board on a complete headless read. Also returns the stuck application count. Opens no browser.",
      inputSchema: {
        day: z.string().regex(DAY).optional().describe("YYYY-MM-DD in the owner's time zone. Default: today."),
      },
      annotations: READ_ONLY,
    },
    (args) => runTool(() => boardHealthView(args)),
  );

  server.registerTool(
    "record_board_worked",
    {
      title: "Record a board worked in the T3 tab",
      description:
        "Attest that you worked a board in the visible T3 tab today: the tab's URL, how many listings you saw, and the last listing's URL. Give sourceId or platformId. Refused without tabUrl or listingsSeen, or when tabUrl is not on that board. This is the only evidence that turns a signed-in board green in get_board_health. Stores URLs and a count only, never page text.",
      inputSchema: {
        sourceId: z.string().min(1).optional().describe("The configured source id (from list_sources)."),
        platformId: z.string().min(1).optional().describe("The platform id, when no single source applies (from list_accounts)."),
        tabUrl: z.string().max(MAX_VISIT_URL_LENGTH).optional().describe("URL of the T3 tab the board was worked in."),
        listingsSeen: z.number().int().min(0).optional().describe("How many listings the visit read."),
        lastListingUrl: z.string().max(MAX_VISIT_URL_LENGTH).optional().describe("URL of the last listing read."),
      },
      annotations: WRITE,
    },
    (args) => runTool(() => recordBoardWorked(args)),
  );
}
