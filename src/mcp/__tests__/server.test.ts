import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveConfig } from "../../lib/config/save.js";
import { closeDb, finishApplyAttempt, getDb, getGig, listGigs, recordScan, startApplyAttempt } from "../../lib/store/index.js";
import { recordApplication } from "../../lib/store/applications.js";
import { saveApplicationDeadline } from "../../lib/store/application-due.js";
import type { Gig } from "../../lib/types.js";
import { GIG_STATUS_VALUES, createServer } from "../server.js";

// Same XDG_DATA_HOME/XDG_CONFIG_HOME test-isolation pattern this project
// already uses everywhere (src/lib/config/__tests__/load.test.ts,
// save.test.ts) — this suite never touches a real user's actual config.json,
// gigs.db, or vault key. GIG_STATUS_VALUES exported from server.ts so this
// suite exercises the exact real enum, never a hand-copied duplicate.
let tmpDataDir: string;
let tmpConfigDir: string;
let originalXdgDataHome: string | undefined;
let originalXdgConfigHome: string | undefined;
const envVarsTouchedByTests = new Set<string>();

beforeEach(() => {
  tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-mcp-test-data-"));
  tmpConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-mcp-test-config-"));
  originalXdgDataHome = process.env.XDG_DATA_HOME;
  originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_DATA_HOME = tmpDataDir;
  process.env.XDG_CONFIG_HOME = tmpConfigDir;
});

afterEach(() => {
  closeDb();
  if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalXdgDataHome;
  if (originalXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
  fs.rmSync(tmpConfigDir, { recursive: true, force: true });
  for (const varName of envVarsTouchedByTests) delete process.env[varName];
  envVarsTouchedByTests.clear();
  vi.restoreAllMocks();
});

/** A minimal, ConfigSchema-valid config document (see src/lib/config/schema.ts). */
function validConfigDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    profile: { name: "Ada", roles: ["Fractional CTO"], skills: ["TypeScript"], timezone: "America/Chicago" },
    groups: [
      {
        id: "g1",
        label: "Group 1",
        needs: {
          engagementProfiles: [
            {
              id: "fractional-contract",
              label: "Fractional/contract",
              types: ["contract", "fractional"],
              minRate: 100,
              highRate: 250,
              maxHours: 20,
              maxHoursAtHighRate: 40,
              rateUnit: "hour",
            },
          ],
          freshStageOnly: false,
          remoteOnly: false,
        },
      },
    ],
    sources: [],
    ...overrides,
  };
}

function makeGig(overrides: Partial<Gig> & { sourceId: string; externalId: string; title: string }): Gig {
  return {
    url: `https://example.com/${overrides.sourceId}/${overrides.externalId}`,
    ...overrides,
  };
}

/** Connects a fresh createServer() to a real Client over InMemoryTransport — the real tool-registration + input-validation path, not a direct handleXxx() call. */
async function connectedClient(): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createServer();
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "gigradar-test-client", version: "0.0.1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** Parses a tool result's single text content block back into JSON (every non-error tool result here is JSON). */
function parseJsonResult(result: Awaited<ReturnType<Client["callTool"]>>): unknown {
  const content = result.content as { type: string; text: string }[];
  expect(content).toHaveLength(1);
  expect(content[0]?.type).toBe("text");
  return JSON.parse(content[0]?.text ?? "null");
}

describe("createServer: tool registration", () => {
  it("exposes exactly the documented tools (docs/mcp-setup.md)", async () => {
    const { client, close } = await connectedClient();
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "accept_learning_event",
        "act_on_calendar_placeholder",
        "add_content",
        "add_in_person_event",
        "add_search_profile",
        "add_source",
        "answer_cardea_question",
        "answer_needed",
        "approve_referral_inquiry",
        "approve_scheduling_reply",
        "approve_warm_outreach",
        "attach_tailored_resume",
        "audit_guided_form",
        "audit_profiles",
        "backfill_application_approach",
        "backfill_application_tags",
        "bulk_update_gig_status",
        "bypass_research_gate",
        "check_board_setup",
        "check_contact",
        "check_outreach",
        "check_retainer_burn",
        "check_submit",
        "check_two_today_send",
        "clear_blocked_run",
        "clear_company_hold",
        "clear_employer_limit",
        "clear_platform_limit",
        "complete_career_interview",
        "confirm_interview_proposals",
        "confirm_offer",
        "confirm_rank_bucket",
        "confirm_scheduling_booking",
        "continue_career_interview",
        "decide_consolidation_proposals",
        "delete_networking_group",
        "delete_offer",
        "detect_unscheduled_call_placeholder",
        "detect_warm_leads",
        "dismiss_local_lead",
        "dismiss_stale_calendar_placeholders",
        "draft_contract",
        "draft_inbox_reply",
        "draft_referral_inquiry",
        "email_call_cheatsheet",
        "engage_kill_switch",
        "enqueue_application",
        "explain_gate",
        "file_outreach",
        "fill_apply_queue",
        "finish_guided_application",
        "generate_draft",
        "generate_prep_packet",
        "generate_round_prep",
        "get_analytics_scoreboard",
        "get_answer_confirmation",
        "get_apply_overview",
        "get_apply_tally",
        "get_board_care",
        "get_board_health",
        "get_calendar_placeholder_audit_log",
        "get_call_cheatsheet",
        "get_cardea_context",
        "get_career_graph",
        "get_company_slot_plan",
        "get_config",
        "get_corpus_status",
        "get_daily_brief",
        "get_daily_report",
        "get_deep_dive_questions",
        "get_draft",
        "get_engagement",
        "get_episode",
        "get_gig",
        "get_guided_session",
        "get_in_person_results",
        "get_inbox_thread",
        "get_interview_evaluation",
        "get_introduction_packet",
        "get_knowledge_assessment",
        "get_knowledge_gaps",
        "get_level_readiness",
        "get_market_forensics",
        "get_memory_status",
        "get_metrics",
        "get_offer_comparison",
        "get_offer_look_back",
        "get_person",
        "get_platform_watch_plan",
        "get_prep_packet",
        "get_profile_tree",
        "get_research_dossier",
        "get_shared_refer_out_list",
        "get_skill_bridge",
        "get_source_health",
        "get_status_summary",
        "get_submit_policy",
        "get_tailored_resume",
        "get_tailored_resume_check",
        "get_two_today",
        "get_weekly_review",
        "give_contacts",
        "guided_voice_turn",
        "hold_contact",
        "import_application_history",
        "import_applications",
        "import_events",
        "import_platform_capture",
        "import_profile_snapshot",
        "import_source_snapshot",
        "import_tracker_rows",
        "ingest_career_graph",
        "ingest_episode",
        "ingest_interview_invite",
        "ingest_resume",
        "judge_interview",
        "link_career_nodes",
        "list_accounts",
        "list_answers",
        "list_application_cohorts",
        "list_application_due",
        "list_apply_attempts",
        "list_apply_batch",
        "list_apply_queue",
        "list_avenues",
        "list_calendar_placeholders",
        "list_cardea_questions",
        "list_career_interviews",
        "list_company_caps",
        "list_consents",
        "list_consolidation_proposals",
        "list_content",
        "list_drafts",
        "list_employer_limits",
        "list_engagements",
        "list_episodes",
        "list_gigs",
        "list_hiring_posts",
        "list_in_person_events",
        "list_inbox_mail",
        "list_interview_improvements",
        "list_interview_rounds",
        "list_invoices",
        "list_issues",
        "list_learning_signals",
        "list_listings_to_read",
        "list_local_leads",
        "list_needs_answer",
        "list_networking_groups",
        "list_networking_opportunities",
        "list_offers",
        "list_pipeline",
        "list_platform_captures",
        "list_refer_out",
        "list_referral_people",
        "list_resumes",
        "list_role_templates",
        "list_scam_incidents",
        "list_scheduling_requests",
        "list_scheduling_send_log",
        "list_search_profiles",
        "list_source_presets",
        "list_sources",
        "list_trackers",
        "list_unified_inbox",
        "list_urgent_alerts",
        "list_warm_leads",
        "lock_company_roles",
        "log_engagement_time",
        "mark_draft_submitted",
        "mark_guided_step",
        "mark_refer_out",
        "mark_scheduling_answered",
        "merge_gigs",
        "open_board_health",
        "open_daily_report",
        "open_draft",
        "open_engagements",
        "open_gig",
        "open_shortlist",
        "open_today",
        "pause_search_profile",
        "pick_two_today",
        "propose_config_edit",
        "propose_cross_knowledge",
        "read_local_openings_page",
        "read_offer_letter",
        "reassess_title_refusals",
        "reconcile_calendar_placeholder",
        "reconcile_statuses",
        "record_application",
        "record_board_care_check",
        "record_board_worked",
        "record_company_map",
        "record_deep_dive_answer",
        "record_employer_limit",
        "record_events",
        "record_hiring_posts",
        "record_interview_debrief",
        "record_network_connection",
        "record_networking_opportunity",
        "record_other_requests",
        "record_outreach_result",
        "record_people_met",
        "record_platform_limit",
        "record_referral_inquiry_sent",
        "record_referral_introduction",
        "record_referral_reply",
        "record_referral_role_consent",
        "record_scam_incident",
        "record_two_today_step",
        "record_warm_outreach_sent",
        "release_outreach",
        "remember_answer",
        "remember_person",
        "remove_person_from_event",
        "remove_referral_person",
        "remove_resume",
        "remove_search_profile",
        "render_contract_pdf",
        "report_account_problem",
        "report_blocked_run",
        "report_browser_apply",
        "report_guided_submit",
        "request_connection_for_application",
        "research_public_info",
        "reserve_apply_slots",
        "reserve_networking_suggestions",
        "resolve_comp_anomaly",
        "resolve_issue",
        "resume_search_profile",
        "resume_stuck_application",
        "retry_source",
        "review_scheduling_requests",
        "run_consolidation",
        "run_scan",
        "save_avenue",
        "save_config_section",
        "save_interview_round",
        "save_listing_text",
        "save_networking_group",
        "save_offer",
        "save_profile_rule",
        "save_referral_person",
        "save_resume_rules",
        "search_career_graph",
        "search_content",
        "search_people",
        "search_profile",
        "send_contract_for_signature",
        "send_urgent_alerts",
        "set_application_approach",
        "set_application_stage",
        "set_board_care_item_status",
        "set_company_cap",
        "set_draft_status",
        "set_employer_referral_policy",
        "set_guided_highlight",
        "set_in_person_stage",
        "set_priority_level",
        "set_relationship_context",
        "set_scam_alert_disposition",
        "set_scheduling_policy",
        "set_source_enabled",
        "set_stuck_application_state",
        "set_submit_policy",
        "set_weekly_review_action_status",
        "stage_episode_extraction",
        "start_career_interview",
        "start_guided_session",
        "submit_application",
        "suggest_interview_topics",
        "suggest_profile_matches",
        "suggest_refer_out",
        "suggest_warm_outreach",
        "switch_career_interview_topic",
        "sync_episodes",
        "sync_invoices",
        "sync_memory",
        "sync_repost_chains",
        "t3_apply_start",
        "t3_apply_step",
        "tailor_resume",
        "test_custom_source",
        "triage_inbox_item",
        "triage_scheduling_requests",
        "undo_gig_merge",
        "unlink_job_urls",
        "unmark_refer_out",
        "update_account",
        "update_draft_content",
        "update_gig_status",
        "update_hiring_post",
        "update_in_person_event",
        "update_interview_improvement",
        "update_networking_opportunity",
        "update_referral_outcome",
        "update_warm_lead",
        "upsert_career_node",
        "verify_counterparty",
      ]);
    } finally {
      await close();
    }
  });

  it("get_gig's and update_gig_status's `key` schema description documents it as opaque/from list_gigs, never agent-constructed", async () => {
    const { client, close } = await connectedClient();
    try {
      const { tools } = await client.listTools();
      for (const name of ["get_gig", "update_gig_status"]) {
        const tool = tools.find((t) => t.name === name);
        const keyDescription = (tool?.inputSchema.properties as Record<string, { description?: string }>)?.key
          ?.description;
        expect(keyDescription, `${name}'s key description`).toBeDefined();
        expect(keyDescription).toMatch(/opaque/i);
        expect(keyDescription).toMatch(/list_gigs/);
      }
    } finally {
      await close();
    }
  });

  it("update_gig_status's status schema restricts to exactly the real GigStatus enum values", async () => {
    const { client, close } = await connectedClient();
    try {
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === "update_gig_status");
      const statusSchema = (tool?.inputSchema.properties as Record<string, { enum?: string[] }>)?.status;
      expect(statusSchema?.enum?.slice().sort()).toEqual([...GIG_STATUS_VALUES].sort());
    } finally {
      await close();
    }
  });
});

describe("list_application_due", () => {
  it("returns persisted due items in time order over MCP", async () => {
    const gigs = ["later", "sooner"].map((externalId) => ({
      externalId, sourceId: "test", title: externalId, url: `https://example.test/jobs/${externalId}`,
    }));
    recordScan([{ sourceId: "test", gigs, isFullScan: false }]);
    for (const gig of gigs) {
      const gigKey = `test:${gig.externalId}`;
      recordApplication({ gigKey, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null });
      saveApplicationDeadline(gigKey, {
        kind: "assessment", dueAt: gig.externalId === "sooner" ? "2027-01-01T15:00Z" : "2027-01-01T16:00Z",
        source: "tracker", evidence: gig.url, observedAt: "2026-12-05T00:00Z",
      });
    }
    const { client, close } = await connectedClient();
    try {
      expect(parseJsonResult(await client.callTool({ name: "list_application_due", arguments: {} }))).toMatchObject({
        items: [
          { gigKey: "test:sooner", at: "2027-01-01T15:00:00.000Z" },
          { gigKey: "test:later", at: "2027-01-01T16:00:00.000Z" },
        ],
        nextCursor: null, total: 2, omitted: { waiting: 0, expired: 0 },
      });
      const first = parseJsonResult(await client.callTool({ name: "list_application_due", arguments: { limit: 1 } })) as { items: unknown[]; nextCursor: string };
      expect(first.items).toMatchObject([{ gigKey: "test:sooner" }]);
      expect(parseJsonResult(await client.callTool({ name: "list_application_due", arguments: { limit: 1, cursor: first.nextCursor } })))
        .toMatchObject({ items: [{ gigKey: "test:later" }], nextCursor: null });
    } finally {
      await close();
    }
  });
});

describe("set_application_stage", () => {
  it("records a withdrawal after the fact for an application import_applications would leave unchanged", async () => {
    recordScan([{ sourceId: "test", isFullScan: false, gigs: [{ sourceId: "test", externalId: "w", title: "Manager", url: "https://example.test/jobs/w" }] }]);
    recordApplication({ gigKey: "test:w", channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null });
    const { client, close } = await connectedClient();
    try {
      const args = { gigKey: "test:w", stage: "withdrawn", at: "2026-12-04T10:00:00Z", note: "Withdrew by mail" };
      expect(parseJsonResult(await client.callTool({ name: "set_application_stage", arguments: args })))
        .toMatchObject({ gigKey: "test:w", stage: "withdrawn", changed: true, from: "applied" });
      expect(parseJsonResult(await client.callTool({ name: "set_application_stage", arguments: args })))
        .toMatchObject({ changed: false });
      const missing = await client.callTool({ name: "set_application_stage", arguments: { gigKey: "test:none", stage: "withdrawn" } });
      expect(missing.isError).toBe(true);
    } finally {
      await close();
    }
  });
});

describe("get_apply_tally", () => {
  it("returns daily counts from the persisted attempt log", async () => {
    const id = startApplyAttempt({ gigKey: "test:1", platform: "lever" }, { now: "2026-12-03T23:59:00Z" });
    finishApplyAttempt(id, { status: "submitted", confirmation: "Received" }, { now: "2026-12-04T00:01:00Z" });

    const { client, close } = await connectedClient();
    try {
      expect(parseJsonResult(await client.callTool({
        name: "get_apply_tally", arguments: { sinceIso: "2026-12-04T00:00:00Z" },
      }))).toEqual([{ day: "2026-12-04", platform: "lever", status: "submitted", count: 1 }]);
    } finally {
      await close();
    }
  });

  it("counts applications recorded without an attempt, and agrees with the overview's count for today (#463)", async () => {
    recordScan([{ sourceId: "test", gigs: ["a", "b", "c"].map((externalId) => makeGig({ sourceId: "test", externalId, title: `Role ${externalId}` })) }]);
    const now = new Date().toISOString();
    for (const id of ["a", "b"]) {
      recordApplication({ gigKey: `test:${id}`, channel: "linkedin-easy-apply", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: now });
    }
    recordApplication({ gigKey: "test:c", channel: "tracker:linkedin", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: now, dateKnown: false });

    const { client, close } = await connectedClient();
    try {
      expect(parseJsonResult(await client.callTool({ name: "get_apply_tally", arguments: {} })))
        .toEqual([{ day: now.slice(0, 10), platform: "linkedin-easy-apply", status: "submitted", count: 2 }]);
      expect(parseJsonResult(await client.callTool({ name: "get_apply_overview", arguments: {} }))).toMatchObject({ submittedToday: 2 });
    } finally {
      await close();
    }
  });
});

describe("record_application", () => {
  it("records a browser submission without a draft and returns the original record on retry", async () => {
    recordScan([{ sourceId: "test-source", gigs: [
      makeGig({ sourceId: "test-source", externalId: "sent", title: "Platform engineer" }),
    ] }]);
    const { client, close } = await connectedClient();
    const details = {
      gigKey: "test-source:sent",
      channel: "browser",
      resumeUsed: "platform.pdf",
      answersUsed: { "Availability?": "Immediate" },
      confirmation: "Application received",
      submittedAt: "2026-12-03T22:00:00-02:00",
    };
    try {
      const first = parseJsonResult(await client.callTool({ name: "record_application", arguments: details }));
      expect(first).toMatchObject({ ...details, submittedAt: "2026-12-04T00:00:00.000Z" });
      const retry = parseJsonResult(await client.callTool({
        name: "record_application", arguments: { ...details, confirmation: "retry" },
      }));
      expect(retry).toEqual(first);
      const gig = parseJsonResult(await client.callTool({ name: "get_gig", arguments: { key: details.gigKey } }));
      expect(gig).toMatchObject({ status: "applied" });
    } finally {
      await close();
    }
  });
});

describe("list_gigs", () => {
  it("given a tier filter, returns exactly the gigs listGigs() itself would return for that filter", async () => {
    recordScan([
      {
        sourceId: "braintrust",
        gigs: [
          { ...makeGig({ sourceId: "braintrust", externalId: "1", title: "Green Gig" }), tier: "green" },
          { ...makeGig({ sourceId: "braintrust", externalId: "2", title: "Yellow Gig" }), tier: "yellow" },
          { ...makeGig({ sourceId: "braintrust", externalId: "3", title: "Red Gig" }), tier: "red" },
        ],
      },
    ]);

    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({ name: "list_gigs", arguments: { tier: "green" } });
      const { gigs } = parseJsonResult(result) as { gigs: { key: string }[] };

      const expected = listGigs().filter((g) => g.tier === "green");
      expect(gigs.map((g) => g.key).sort()).toEqual(expected.map((g) => g.key).sort());
      expect(gigs).toHaveLength(1);
      expect(gigs[0]?.key).toBe("braintrust:1");
    } finally {
      await close();
    }
  });

  it("filters by status, passed straight through to listGigs()'s own GigFilter", async () => {
    recordScan([
      { sourceId: "braintrust", gigs: [makeGig({ sourceId: "braintrust", externalId: "1", title: "A" })] },
    ]);
    // Second gig, then mark it applied so the two rows differ by status.
    recordScan([
      { sourceId: "braintrust", gigs: [makeGig({ sourceId: "braintrust", externalId: "2", title: "B" })] },
    ]);
    const { setStatus } = await import("../../lib/store/gigs.js");
    setStatus("braintrust:2", "applied");

    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({ name: "list_gigs", arguments: { status: "applied" } });
      const { gigs } = parseJsonResult(result) as { gigs: { key: string }[] };
      expect(gigs.map((g) => g.key)).toEqual(["braintrust:2"]);
    } finally {
      await close();
    }
  });

  it("filters by a case-insensitive search over title+company", async () => {
    recordScan([
      {
        sourceId: "braintrust",
        gigs: [
          makeGig({ sourceId: "braintrust", externalId: "1", title: "Staff Backend Engineer", company: "Acme" }),
          makeGig({ sourceId: "braintrust", externalId: "2", title: "Marketing Lead", company: "Other" }),
        ],
      },
    ]);

    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({ name: "list_gigs", arguments: { search: "acme" } });
      const { gigs } = parseJsonResult(result) as { gigs: { key: string }[] };
      expect(gigs.map((g) => g.key)).toEqual(["braintrust:1"]);
    } finally {
      await close();
    }
  });

  it("filters by groupId, passed straight through to listGigs()'s own real JSON-containment GigFilter (multi-group-architecture epic, Slice 4)", async () => {
    recordScan([
      {
        sourceId: "braintrust",
        gigs: [
          { ...makeGig({ sourceId: "braintrust", externalId: "1", title: "A" }), matchedGroupIds: ["cto-search"] },
          { ...makeGig({ sourceId: "braintrust", externalId: "2", title: "B" }), matchedGroupIds: ["drone-search"] },
          { ...makeGig({ sourceId: "braintrust", externalId: "3", title: "C" }), matchedGroupIds: ["cto-search", "drone-search"] },
        ],
      },
    ]);

    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({ name: "list_gigs", arguments: { groupId: "cto-search" } });
      const { gigs } = parseJsonResult(result) as { gigs: { key: string }[] };
      expect(gigs.map((g) => g.key).sort()).toEqual(["braintrust:1", "braintrust:3"]);
    } finally {
      await close();
    }
  });

  it("remaining-cross-group-tier-leaks story: given BOTH groupId and tier, filters against THAT group's own tier (matchedGroupTiers), not the flat/primary-group tier -- the real leak this closes", async () => {
    recordScan([
      {
        sourceId: "braintrust",
        gigs: [
          // Flat tier ("green", group A's own verdict) says green, but this
          // gig is red for group B -- list_gigs({ groupId: "B", tier: "green" })
          // must NOT return it.
          {
            ...makeGig({ sourceId: "braintrust", externalId: "1", title: "Leaky Gig" }),
            tier: "green",
            matchedGroupIds: ["A", "B"],
            matchedGroupTiers: { A: "green", B: "red" },
          },
          // Flat tier says red (group A's own verdict), but this gig is
          // genuinely green for group B -- it MUST be returned.
          {
            ...makeGig({ sourceId: "braintrust", externalId: "2", title: "Genuine Gig" }),
            tier: "red",
            matchedGroupIds: ["A", "B"],
            matchedGroupTiers: { A: "red", B: "green" },
          },
        ],
      },
    ]);

    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({ name: "list_gigs", arguments: { groupId: "B", tier: "green" } });
      const { gigs } = parseJsonResult(result) as { gigs: { key: string }[] };
      expect(gigs.map((g) => g.key)).toEqual(["braintrust:2"]);
    } finally {
      await close();
    }
  });

  it("a tier filter with NO groupId still filters against the flat/primary-group tier -- legacy, byte-identical behavior", async () => {
    recordScan([
      {
        sourceId: "braintrust",
        gigs: [
          { ...makeGig({ sourceId: "braintrust", externalId: "1", title: "Green Gig" }), tier: "green", matchedGroupTiers: { A: "red" } },
          { ...makeGig({ sourceId: "braintrust", externalId: "2", title: "Red Gig" }), tier: "red", matchedGroupTiers: { A: "green" } },
        ],
      },
    ]);

    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({ name: "list_gigs", arguments: { tier: "green" } });
      const { gigs } = parseJsonResult(result) as { gigs: { key: string }[] };
      expect(gigs.map((g) => g.key)).toEqual(["braintrust:1"]);
    } finally {
      await close();
    }
  });
});

describe("get_gig", () => {
  it("given a key exactly matching one returned by a prior list_gigs call, resolves to that same gig", async () => {
    recordScan([
      {
        sourceId: "braintrust",
        gigs: [makeGig({ sourceId: "braintrust", externalId: "42", title: "Fractional CTO", company: "Acme" })],
      },
    ]);

    const { client, close } = await connectedClient();
    try {
      const listResult = await client.callTool({ name: "list_gigs", arguments: {} });
      const { gigs } = parseJsonResult(listResult) as { gigs: { key: string }[] };
      expect(gigs).toHaveLength(1);
      const key = gigs[0]?.key as string;

      const getResult = await client.callTool({ name: "get_gig", arguments: { key } });
      const gig = parseJsonResult(getResult) as { key: string; title: string };
      expect(gig.key).toBe(key);
      expect(gig.title).toBe("Fractional CTO");
    } finally {
      await close();
    }
  });

  it("an unknown key is a clean tool error, not a thrown exception", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({ name: "get_gig", arguments: { key: "does-not-exist:1" } });
      expect(result.isError).toBe(true);
    } finally {
      await close();
    }
  });
});

describe("update_gig_status", () => {
  it("a status value NOT in the real GigStatus enum is rejected at the tool's own input-schema validation, before setStatus() is ever called", async () => {
    recordScan([
      { sourceId: "braintrust", gigs: [makeGig({ sourceId: "braintrust", externalId: "1", title: "A" })] },
    ]);

    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({
        name: "update_gig_status",
        arguments: { key: "braintrust:1", status: "not-a-real-status" },
      });
      expect(result.isError).toBe(true);

      // The real proof it never reached setStatus(): the gig's status in
      // the store is untouched (still the store's own "new" default).
      expect(getGig("braintrust:1")?.status).toBe("new");
    } finally {
      await close();
    }
  });

  it("a valid status updates the gig via setStatus() and the change is visible via getGig()", async () => {
    recordScan([
      { sourceId: "braintrust", gigs: [makeGig({ sourceId: "braintrust", externalId: "1", title: "A" })] },
    ]);

    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({
        name: "update_gig_status",
        arguments: { key: "braintrust:1", status: "applied" },
      });
      expect(result.isError).toBeUndefined();
      expect(getGig("braintrust:1")?.status).toBe("applied");
    } finally {
      await close();
    }
  });

  it("an unknown key is a clean tool error (setStatus() throws, caught by the error boundary)", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({
        name: "update_gig_status",
        arguments: { key: "does-not-exist:1", status: "applied" },
      });
      expect(result.isError).toBe(true);
    } finally {
      await close();
    }
  });
});

describe("get_level_readiness", () => {
  it("names the failing settings from the saved config and changes nothing in the store", async () => {
    // Packaged: versions alone decide current-build, whatever the checkout.
    vi.stubEnv("GIGRADAR_PACKAGED", "1");
    const doc = validConfigDoc({ apply: { priorityLevels: [{ id: "lead", label: "Lead", rate: { atLeast: 271, unit: "hour" } }] } });
    expect(saveConfig(doc as never)).toMatchObject({ ok: true });
    const { client, close } = await connectedClient();
    try {
      const changes = () => getDb().prepare("SELECT total_changes() AS n").get();
      const before = changes();
      const result = await client.callTool({ name: "get_level_readiness", arguments: {} });
      expect(result.isError).toBeUndefined();
      const readiness = parseJsonResult(result) as { ready: boolean; checks: { id: string; ok: boolean }[] };
      expect(readiness).toMatchObject({ ready: false, counts: [{ levelId: "lead", openGigs: 0, queued: 0 }, { levelId: null, openGigs: 0, queued: 0 }] });
      expect(readiness.checks.find((check) => check.id === "levels-configured")?.ok).toBe(true);
      expect(readiness.checks.find((check) => check.id === "daily-target")?.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("271");
      expect(changes()).toEqual(before);
    } finally {
      await close();
      vi.unstubAllEnvs();
    }
  });
});

describe("get_status_summary: secret-leak regression", () => {
  const SECRET_ENV_VAR = "GIGRADAR_TEST_MCP_SECRET";

  it("never includes a resolved env:-referenced secret value anywhere in its output", async () => {
    process.env[SECRET_ENV_VAR] = "sk-super-secret-do-not-leak-12345";
    envVarsTouchedByTests.add(SECRET_ENV_VAR);

    const saveResult = saveConfig(
      validConfigDoc({
        sources: [{ id: "braintrust", enabled: true, settings: { apiKey: `env:${SECRET_ENV_VAR}` } }],
      }),
    );
    expect(saveResult.ok).toBe(true);

    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({ name: "get_status_summary", arguments: {} });
      expect(result.isError).toBeUndefined();
      const raw = JSON.stringify(result);
      expect(raw).not.toContain("sk-super-secret-do-not-leak-12345");

      const summary = parseJsonResult(result) as { sourcesLabel: string; profileLabel: string; lastScanLabel: string };
      // Presence/shape/count information only — this IS expected to appear.
      expect(summary.sourcesLabel).toBe("1 source configured");
      expect(summary.profileLabel).toBe("Profile: complete");
    } finally {
      await close();
    }
  });

  it("renders the first-run state (no config.json yet) without throwing", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({ name: "get_status_summary", arguments: {} });
      expect(result.isError).toBeUndefined();
      const summary = parseJsonResult(result) as { sourcesLabel: string };
      expect(summary.sourcesLabel).toBe("0 sources configured");
    } finally {
      await close();
    }
  });
});

describe("get_status_summary: groupId scoping (multi-group-architecture epic, Slice 4)", () => {
  it("scopes 'last scan' to only gigs matching groupId -- source counts/profile-complete stay global", async () => {
    const saveResult = saveConfig(validConfigDoc());
    expect(saveResult.ok).toBe(true);

    // An OLDER gig for group A, then a NEWER gig for group B in a
    // separate scan -- the unscoped summary reflects the newer scan, the
    // groupId:"A"-scoped one reflects only the older one.
    recordScan(
      [{ sourceId: "braintrust", gigs: [{ ...makeGig({ sourceId: "braintrust", externalId: "1", title: "A" }), matchedGroupIds: ["A"] }] }],
      { now: "2026-01-01T00:00:00.000Z" },
    );
    recordScan(
      [{ sourceId: "braintrust", gigs: [{ ...makeGig({ sourceId: "braintrust", externalId: "2", title: "B" }), matchedGroupIds: ["B"] }] }],
      { now: "2026-06-01T00:00:00.000Z" },
    );

    const { client, close } = await connectedClient();
    try {
      const unscoped = await client.callTool({ name: "get_status_summary", arguments: {} });
      const scopedA = await client.callTool({ name: "get_status_summary", arguments: { groupId: "A" } });

      const unscopedSummary = parseJsonResult(unscoped) as { lastScanLabel: string; sourcesLabel: string };
      const scopedASummary = parseJsonResult(scopedA) as { lastScanLabel: string; sourcesLabel: string };

      expect(unscopedSummary.lastScanLabel).not.toBe(scopedASummary.lastScanLabel);
      // Source counts are global, unaffected by groupId scoping.
      expect(scopedASummary.sourcesLabel).toBe(unscopedSummary.sourcesLabel);
    } finally {
      await close();
    }
  });
});

describe("run_scan", () => {
  it("against a config with only auth:\"none\" sources, the real source adapters were registered and actually ran (not 'no such registered source'), verified without a live network dependency", async () => {
    const saveResult = saveConfig(
      validConfigDoc({
        sources: [
          { id: "braintrust", enabled: true },
          { id: "builtin", enabled: true },
        ],
      }),
    );
    expect(saveResult.ok).toBe(true);

    // Network-free test doubles for fetch, dispatched by URL — these are
    // the REAL registered braintrust/builtin adapters (imported for their
    // registerSource() side effect at the top of src/mcp/server.ts), just
    // never actually hitting the network. Matches the fixture-based
    // mocking convention this repo's own adapter tests use (see
    // src/lib/sources/__tests__/braintrust.test.ts / builtin.test.ts).
    const fetchMock = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.startsWith("https://app.usebraintrust.com/")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({ count: 0, next: null, previous: null, results: [] }),
        } as unknown as Response;
      }
      if (u.startsWith("https://builtin.com/")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () => '<div id="jobs-list"></div>',
        } as unknown as Response;
      }
      throw new Error(`unexpected fetch in run_scan test: ${u}`);
    });
    const originalFetch = global.fetch;
    global.fetch = fetchMock as unknown as typeof fetch;

    try {
      const { client, close } = await connectedClient();
      try {
        const result = await client.callTool({ name: "run_scan", arguments: {} });
        expect(result.isError).toBeUndefined();
        const summary = parseJsonResult(result) as {
          passedCount: number;
          errors: { sourceId: string; message: string }[];
        };
        expect(summary.errors).toEqual([]);
        expect(summary.errors.some((e) => e.message === "no such registered source")).toBe(false);
        expect(fetchMock).toHaveBeenCalled();
      } finally {
        await close();
      }
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("loadConfig() throwing (no config.json present) surfaces as a clean tool-error response, and the server stays alive for a subsequent call", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({ name: "run_scan", arguments: {} });
      expect(result.isError).toBe(true);

      // Server process (and this same client/server connection) still works.
      const followUp = await client.callTool({ name: "get_status_summary", arguments: {} });
      expect(followUp.isError).toBeUndefined();
    } finally {
      await close();
    }
  });
});
