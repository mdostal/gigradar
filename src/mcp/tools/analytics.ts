import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getAnalyticsScoreboard } from "../../lib/analytics/scoreboard.js";
import { READ_ONLY, runTool } from "../tool-kit.js";

export function registerAnalyticsTools(server: McpServer): void {
  server.registerTool(
    "get_analytics_scoreboard",
    {
      title: "Get analytics scoreboard and conversion attribution",
      description:
        "Compute the T3-native long-term analytics scoreboard directly from gigs.db: monthly all-time and rolling daily velocity stacked by platform family, separate estimated cohort overlays from application_cohorts, channel mix shift drift alerts (last 7d vs prior 7-30d and apply_queue), response-lag adjusted (>=10d mature vs <10d in-flight) conversion attribution by resume, tailoring, role track, channel and approach (direct outreach, platform apply, referral, inbound; see backfill_application_approach), plus deterministic diagnostic recommendations.",
      inputSchema: {
        windowDays: z
          .number()
          .int()
          .min(7)
          .max(365)
          .optional()
          .describe("Rolling daily time-series window in days (default 30, range 7..365)."),
        includeEstimatedCohorts: z
          .boolean()
          .optional()
          .describe("Include separate estimated unconfirmed cohorts from application_cohorts (default true)."),
        groupBy: z
          .enum(["all", "platform", "resume", "role_track", "channel", "approach"])
          .optional()
          .describe("Which attribution breakdowns to return (default 'all')."),
      },
      annotations: READ_ONLY,
    },
    ({ windowDays, includeEstimatedCohorts, groupBy }) =>
      runTool(() =>
        getAnalyticsScoreboard({
          windowDays,
          includeEstimatedCohorts,
          groupBy,
        }),
      ),
  );
}
