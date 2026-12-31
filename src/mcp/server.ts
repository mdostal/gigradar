import { registerAvenueTools } from "./tools/avenues.js";
import { registerContentTools } from "./tools/content.js";
// gigradar's MCP server: `npm run mcp` runs this file over stdio, so any
// MCP client (T3 Code, Claude Code, Claude Desktop, another agent) can do
// what the dashboard does: sweep, list and filter gigs, explain a gate
// rejection, edit the criteria and schedule, stage/edit/approve a draft,
// and record a submission the user made themselves (PANT-1556; the tool
// table is in docs/t3-integration.md and docs/mcp-setup.md).
//
// The tools live in src/mcp/tools/{gigs,drafts,ops,config}.ts. Each one is
// a thin client of the src/lib functions the dashboard and CLI use; no
// parallel logic lives here, and nothing under src/mcp imports src/app.
//
// Every tool carries MCP annotations from src/mcp/tool-kit.ts. T3 Code
// asks the user before running any tool that isn't read-only, so
// `readOnlyHint` must be accurate (src/mcp/__tests__/annotations.test.ts).
//
// Submitting follows the owner's submit policy (Config.submitPolicy):
// get_submit_policy / set_submit_policy read and set it, and
// submit_application, check_submit and set_draft_status act under it. All
// of them go through src/lib/apply/autofire.ts's evaluateAutoFire(), so the
// kill switch, caps, dry run and audit log apply (src/mcp/__tests__/
// submit-policy.test.ts).
//
// Secret boundary: only the pipeline tools (run_scan, reconcile_statuses,
// retry_source) call loadConfig(), the resolving reader; every other tool
// reads readRawConfig(). No tool returns a resolved secret, and errors
// carry only `e.message`.
//
// SDK note: @modelcontextprotocol/sdk 1.30.0's McpServer.registerTool()
// takes { title, description, inputSchema, outputSchema, annotations,
// _meta } (checked against the installed package's .d.ts) and validates
// every tools/call against inputSchema before a handler runs.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { registerApps } from "./apps/register.js";
import { registerAccountTools } from "./tools/accounts.js";
import { registerApplicationTools } from "./tools/applications.js";
import { registerApplyTools } from "./tools/apply.js";
import { registerPacingTools } from "./tools/pacing.js";
import { registerDutyFitTools } from "./tools/duty-fit.js";
import { registerConfigTools } from "./tools/config.js";
import { registerStuckTools } from "./tools/stuck.js";
import { registerGuidedTools } from "./tools/guided.js";
import { registerDraftTools } from "./tools/drafts.js";
import { registerGigTools } from "./tools/gigs.js";
import { registerInterviewTools } from "./tools/interviews.js";
import { registerSchedulingTools } from "./tools/scheduling.js";
import { registerOutreachTools } from "./tools/outreach.js";
import { registerCalendarPlaceholderTools } from "./tools/calendar-placeholders.js";
import { registerCardeaEventTools } from "./tools/cardea-events.js";
import { registerUrgentAlertTools } from "./tools/urgent-alerts.js";
import { registerMemoryTools } from "./tools/memory.js";
import { registerOpsTools } from "./tools/ops.js";
import { registerBoardHealthTools } from "./tools/board-health.js";
import { registerBoardCareTools } from "./tools/board-care.js";
import { registerPeopleTools } from "./tools/people.js";
import { registerNetworkingTools } from "./tools/networking.js";
import { registerResearchTools } from "./tools/research.js";
import { registerHiringPostTools } from "./tools/hiring-posts.js";
import { registerTwoTodayTools } from "./tools/two-today.js";
import { registerInboxTools } from "./tools/inbox.js";
import { registerWarmLeadTools } from "./tools/warm-leads.js";
import { registerProfileTools } from "./tools/profile.js";
import { registerCareerGraphTools } from "./tools/career-graph.js";
import { registerCareerInterviewTools } from "./tools/career-interview.js";
import { registerEngagementTools } from "./tools/engagements.js";
import { registerEpisodeTools } from "./tools/episodes.js";
import { registerT3ApplyTools } from "./tools/t3-apply.js";
import { registerTailoredResumeTools } from "./tools/tailored-resumes.js";
import { registerForensicsTools } from "./tools/forensics.js";
import { registerAnalyticsTools } from "./tools/analytics.js";
import { registerOfferTools } from "./tools/offers.js";
import { registerSearchProfileTools } from "./tools/search-profiles.js";
import { scopeToolsToSearchProfile } from "./profile-scope.js";
import { registerReferralTools } from "./tools/referrals.js";
import { registerLocalOpeningsTools } from "./tools/local-openings.js";
import { setCurrentClientName, startProcessHeartbeat } from "../lib/status/code-freshness.js";

// Registers every built-in source's side-effecting registerSource() call —
// runRadar() only ever looks sources up by id (getSource()), so without
// this run_scan would report "no such registered source" for every
// configured source no matter what's in config.json. Mirrors the exact
// registration step src/lib/apply/runner.ts's CLI entrypoint added (see
// that file's `main()` for the same imports, kept in sync by hand) — but
// UNLIKE that file,
// these are plain top-level imports here, at true module/startup scope, not
// deferred inside a function: runner.ts defers them into main() specifically
// because runner.test.ts imports runRadar() directly and registers its own
// network-free test doubles under the SAME source ids (e.g. "braintrust")
// in that same test process — a top-level import there would collide with
// "duplicate source id". This file has no such collision risk: it's a
// separate, standalone long-lived server process (or, in this file's own
// tests, imported on its own with no competing test-double registrations
// under these ids), and source registration only ever needs to happen ONCE
// per process regardless — startup-once, not per-call, is strictly correct
// here (see this story's design_decisions).
import "../lib/sources/ateam.js";
import "../lib/sources/braintrust.js";
import "../lib/sources/builtin.js";
import "../lib/sources/gofractional.js";
import "../lib/sources/ladders.js";
import "../lib/sources/job-board-sources.js";
import "../lib/sources/free-board-sources.js";
import "../lib/sources/fractionaljobs.js";
import "../lib/sources/fractionus.js";
import "../lib/sources/fractionalfinders.js";
import "../lib/sources/wellfound.js";
import "../lib/sources/linkedin.js";
import "../lib/sources/axialsearch.js";
import "../lib/sources/local-openings.js";

export { GIG_STATUS_VALUES, GIG_TIER_VALUES } from "./tool-kit.js";

const SERVER_NAME = "gigradar";
const SERVER_VERSION = "1.0.0";

/**
 * Builds the MCP server with every tool registered. Exported so tests can
 * connect it to an InMemoryTransport-backed Client and exercise the real
 * registration and input-validation path without spawning a subprocess.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  // Before any tool registers: every tool takes an optional searchProfile (#660).
  scopeToolsToSearchProfile(server);
  registerGigTools(server);
  registerDraftTools(server);
  registerStuckTools(server);
  registerGuidedTools(server);
  registerContentTools(server);
  registerAvenueTools(server);
  registerApplicationTools(server);
  registerApplyTools(server);
  registerPacingTools(server);
  registerDutyFitTools(server);
  registerResearchTools(server);
  registerHiringPostTools(server);
  registerTwoTodayTools(server);
  registerT3ApplyTools(server);
  registerInterviewTools(server);
  registerSchedulingTools(server);
  registerOutreachTools(server);
  registerCalendarPlaceholderTools(server);
  registerCardeaEventTools(server);
  registerUrgentAlertTools(server);
  registerOpsTools(server);
  registerBoardHealthTools(server);
  registerBoardCareTools(server);
  registerConfigTools(server);
  registerAccountTools(server);
  registerMemoryTools(server);
  registerPeopleTools(server);
  registerNetworkingTools(server);
  registerInboxTools(server);
  registerWarmLeadTools(server);
  registerProfileTools(server);
  registerCareerGraphTools(server);
  registerCareerInterviewTools(server);
  registerEpisodeTools(server);
  registerEngagementTools(server);
  registerTailoredResumeTools(server);
  registerForensicsTools(server);
  registerAnalyticsTools(server);
  registerOfferTools(server);
  registerSearchProfileTools(server);
  registerReferralTools(server);
  registerLocalOpeningsTools(server);
  registerApps(server);
  return server;
}

async function main(): Promise<void> {
  startProcessHeartbeat("mcp");
  const server = createServer();
  server.server.oninitialized = () => setCurrentClientName(server.server.getClientVersion()?.name);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (process.argv[1] && process.argv[1].endsWith("server.ts")) {
  main().catch((e) => {
    console.error("gigradar mcp: fatal error starting server:", e instanceof Error ? e.message : e);
    process.exitCode = 1;
  });
}
