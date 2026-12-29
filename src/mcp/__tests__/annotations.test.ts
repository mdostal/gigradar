// T3 Code (and other MCP clients) decide whether to prompt before a tool
// call from its annotations. Every tool is pinned to its profile here, so a
// write tool can't ship marked read-only by accident (docs/t3-integration.md).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { READ_ONLY, WRITE, WRITE_IDEMPOTENT, WRITE_OPEN_WORLD } from "../tool-kit.js";
import { connectedClient, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const EXPECTED = {
  list_gigs: READ_ONLY,
  get_gig: READ_ONLY,
  explain_gate: READ_ONLY,
  get_daily_brief: READ_ONLY,
  get_status_summary: READ_ONLY,
  get_metrics: READ_ONLY,
  list_inbox_mail: READ_ONLY,
  list_drafts: READ_ONLY,
  list_content: READ_ONLY,
  list_avenues: READ_ONLY,
  save_avenue: WRITE,
  search_content: READ_ONLY,
  add_content: WRITE_IDEMPOTENT,
  get_draft: READ_ONLY,
  get_prep_packet: READ_ONLY,
  get_profile_tree: READ_ONLY,
  search_profile: READ_ONLY,
  list_issues: READ_ONLY,
  list_sources: READ_ONLY,
  list_trackers: READ_ONLY,
  get_source_health: READ_ONLY,
  get_board_health: READ_ONLY,
  record_board_worked: WRITE,
  get_config: READ_ONLY,
  list_accounts: READ_ONLY,
  get_platform_watch_plan: READ_ONLY,
  list_platform_captures: READ_ONLY,
  import_platform_capture: WRITE_OPEN_WORLD,
  list_role_templates: READ_ONLY,
  list_source_presets: READ_ONLY,
  list_resumes: READ_ONLY,
  get_submit_policy: READ_ONLY,
  list_answers: READ_ONLY,
  open_shortlist: READ_ONLY,
  open_gig: READ_ONLY,
  open_draft: READ_ONLY,
  open_today: READ_ONLY,
  open_engagements: READ_ONLY,
  open_board_health: READ_ONLY,
  get_daily_report: READ_ONLY,
  open_daily_report: READ_ONLY,
  update_gig_status: WRITE_IDEMPOTENT,
  bulk_update_gig_status: WRITE_IDEMPOTENT,
  resolve_comp_anomaly: WRITE_IDEMPOTENT,
  set_priority_level: WRITE_IDEMPOTENT,
  confirm_rank_bucket: WRITE_IDEMPOTENT,
  resolve_issue: WRITE_IDEMPOTENT,
  engage_kill_switch: WRITE_IDEMPOTENT,
  set_submit_policy: WRITE_IDEMPOTENT,
  remember_answer: WRITE_IDEMPOTENT,
  get_answer_confirmation: READ_ONLY,
  get_memory_status: READ_ONLY,
  sync_memory: { ...WRITE_OPEN_WORLD, idempotentHint: true },
  save_profile_rule: WRITE_IDEMPOTENT,
  get_career_graph: READ_ONLY,
  search_career_graph: READ_ONLY,
  get_knowledge_assessment: READ_ONLY,
  propose_cross_knowledge: READ_ONLY,
  get_deep_dive_questions: READ_ONLY,
  ingest_career_graph: { ...WRITE_OPEN_WORLD, idempotentHint: true },
  get_corpus_status: READ_ONLY,
  get_knowledge_gaps: READ_ONLY,
  upsert_career_node: WRITE_IDEMPOTENT,
  link_career_nodes: WRITE_IDEMPOTENT,
  suggest_interview_topics: READ_ONLY,
  list_career_interviews: READ_ONLY,
  start_career_interview: WRITE,
  continue_career_interview: WRITE,
  switch_career_interview_topic: WRITE,
  complete_career_interview: WRITE,
  confirm_interview_proposals: WRITE,
  record_deep_dive_answer: WRITE_IDEMPOTENT,
  sync_episodes: { ...WRITE_OPEN_WORLD, idempotentHint: true },
  ingest_episode: WRITE_IDEMPOTENT,
  list_episodes: READ_ONLY,
  get_episode: READ_ONLY,
  run_consolidation: WRITE_IDEMPOTENT,
  stage_episode_extraction: WRITE_IDEMPOTENT,
  list_consolidation_proposals: READ_ONLY,
  decide_consolidation_proposals: WRITE_IDEMPOTENT,
  get_skill_bridge: READ_ONLY,
  tailor_resume: WRITE,
  get_tailored_resume: READ_ONLY,
  get_tailored_resume_check: READ_ONLY,
  attach_tailored_resume: WRITE_IDEMPOTENT,
  remember_person: WRITE_IDEMPOTENT,
  get_person: READ_ONLY,
  search_people: READ_ONLY,
  list_networking_opportunities: READ_ONLY,
  record_networking_opportunity: WRITE_IDEMPOTENT,
  update_networking_opportunity: WRITE_IDEMPOTENT,
  reserve_networking_suggestions: WRITE_IDEMPOTENT,
  list_in_person_events: READ_ONLY,
  add_in_person_event: WRITE_IDEMPOTENT,
  update_in_person_event: WRITE_IDEMPOTENT,
  set_in_person_stage: WRITE_IDEMPOTENT,
  record_people_met: WRITE_IDEMPOTENT,
  remove_person_from_event: { ...WRITE_IDEMPOTENT, destructiveHint: true },
  list_networking_groups: READ_ONLY,
  save_networking_group: WRITE_IDEMPOTENT,
  delete_networking_group: { ...WRITE_IDEMPOTENT, destructiveHint: true },
  get_in_person_results: READ_ONLY,
  import_events: WRITE_IDEMPOTENT,
  list_unified_inbox: READ_ONLY,
  get_inbox_thread: READ_ONLY,
  triage_inbox_item: WRITE_IDEMPOTENT,
  draft_inbox_reply: WRITE_IDEMPOTENT,
  detect_warm_leads: WRITE_IDEMPOTENT,
  record_network_connection: WRITE_IDEMPOTENT,
  set_relationship_context: WRITE_IDEMPOTENT,
  list_warm_leads: READ_ONLY,
  suggest_warm_outreach: READ_ONLY,
  update_warm_lead: WRITE_IDEMPOTENT,
  approve_warm_outreach: WRITE_IDEMPOTENT,
  record_warm_outreach_sent: WRITE_IDEMPOTENT,
  run_scan: WRITE_OPEN_WORLD,
  reconcile_statuses: WRITE_OPEN_WORLD,
  merge_gigs: { ...WRITE_IDEMPOTENT, destructiveHint: true },
  undo_gig_merge: WRITE_IDEMPOTENT,
  retry_source: WRITE_OPEN_WORLD,
  test_custom_source: WRITE_OPEN_WORLD,
  submit_application: WRITE_OPEN_WORLD,
  generate_draft: WRITE,
  update_draft_content: WRITE,
  set_draft_status: WRITE_OPEN_WORLD,
  mark_draft_submitted: WRITE,
  check_submit: WRITE,
  get_apply_tally: READ_ONLY,
  list_application_due: READ_ONLY,
  list_company_caps: READ_ONLY,
  set_company_cap: WRITE_IDEMPOTENT,
  clear_company_hold: WRITE_IDEMPOTENT,
  get_company_slot_plan: READ_ONLY,
  lock_company_roles: WRITE_IDEMPOTENT,
  get_apply_overview: READ_ONLY,
  list_apply_batch: READ_ONLY,
  get_level_readiness: READ_ONLY,
  fill_apply_queue: WRITE_IDEMPOTENT,
  list_apply_queue: READ_ONLY,
  list_needs_answer: READ_ONLY,
  list_apply_attempts: READ_ONLY,
  list_consents: READ_ONLY,
  enqueue_application: WRITE_OPEN_WORLD,
  research_public_info: WRITE_OPEN_WORLD,
  record_hiring_posts: WRITE_IDEMPOTENT,
  update_hiring_post: { ...WRITE_IDEMPOTENT, destructiveHint: true },
  list_hiring_posts: READ_ONLY,
  get_research_dossier: READ_ONLY,
  bypass_research_gate: WRITE_IDEMPOTENT,
  report_browser_apply: WRITE_IDEMPOTENT,
  reserve_apply_slots: WRITE,
  record_employer_limit: WRITE,
  list_employer_limits: READ_ONLY,
  clear_employer_limit: WRITE,
  record_platform_limit: WRITE,
  clear_platform_limit: WRITE,
  t3_apply_start: WRITE_OPEN_WORLD,
  t3_apply_step: WRITE_OPEN_WORLD,
  answer_needed: WRITE_IDEMPOTENT,
  resume_stuck_application: WRITE,
  set_stuck_application_state: WRITE,
  start_guided_session: WRITE,
  get_guided_session: READ_ONLY,
  mark_guided_step: WRITE,
  set_guided_highlight: WRITE,
  report_guided_submit: WRITE,
  finish_guided_application: WRITE,
  audit_guided_form: READ_ONLY,
  guided_voice_turn: WRITE,
  backfill_application_tags: WRITE_IDEMPOTENT,
  backfill_application_approach: WRITE_IDEMPOTENT,
  set_application_approach: WRITE_IDEMPOTENT,
  record_application: WRITE_IDEMPOTENT,
  unlink_job_urls: WRITE_IDEMPOTENT,
  import_applications: WRITE_IDEMPOTENT,
  import_application_history: { ...WRITE_OPEN_WORLD, idempotentHint: true },
  list_application_cohorts: READ_ONLY,
  set_application_stage: WRITE_IDEMPOTENT,
  import_tracker_rows: WRITE_IDEMPOTENT,
  import_profile_snapshot: WRITE_OPEN_WORLD,
  audit_profiles: READ_ONLY,
  get_weekly_review: READ_ONLY,
  set_weekly_review_action_status: WRITE_IDEMPOTENT,
  get_board_care: READ_ONLY,
  record_board_care_check: WRITE,
  set_board_care_item_status: WRITE_IDEMPOTENT,
  import_source_snapshot: WRITE_IDEMPOTENT,
  check_board_setup: WRITE_OPEN_WORLD,
  generate_prep_packet: WRITE,
  list_pipeline: READ_ONLY,
  list_interview_rounds: READ_ONLY,
  save_interview_round: WRITE,
  ingest_interview_invite: WRITE_IDEMPOTENT,
  record_interview_debrief: WRITE_IDEMPOTENT,
  generate_round_prep: WRITE,
  judge_interview: WRITE,
  get_interview_evaluation: READ_ONLY,
  list_interview_improvements: READ_ONLY,
  list_learning_signals: READ_ONLY,
  accept_learning_event: WRITE_IDEMPOTENT,
  update_interview_improvement: WRITE_IDEMPOTENT,
  get_call_cheatsheet: READ_ONLY,
  email_call_cheatsheet: WRITE,
  save_config_section: WRITE,
  propose_config_edit: READ_ONLY,
  ingest_resume: WRITE,
  remove_resume: { ...WRITE_IDEMPOTENT, destructiveHint: true },
  add_source: WRITE,
  set_source_enabled: WRITE_IDEMPOTENT,
  update_account: WRITE_IDEMPOTENT,
  save_resume_rules: WRITE_IDEMPOTENT,
  list_scheduling_requests: READ_ONLY,
  list_scheduling_send_log: READ_ONLY,
  review_scheduling_requests: WRITE_OPEN_WORLD,
  approve_scheduling_reply: WRITE_OPEN_WORLD,
  mark_scheduling_answered: WRITE_IDEMPOTENT,
  triage_scheduling_requests: WRITE_IDEMPOTENT,
  set_scheduling_policy: WRITE_IDEMPOTENT,
  confirm_scheduling_booking: WRITE_IDEMPOTENT,
  file_outreach: WRITE_OPEN_WORLD,
  check_outreach: WRITE_IDEMPOTENT,
  release_outreach: WRITE_OPEN_WORLD,
  record_outreach_result: WRITE_IDEMPOTENT,
  list_calendar_placeholders: READ_ONLY,
  get_calendar_placeholder_audit_log: READ_ONLY,
  detect_unscheduled_call_placeholder: WRITE_IDEMPOTENT,
  reconcile_calendar_placeholder: WRITE_IDEMPOTENT,
  act_on_calendar_placeholder: WRITE_IDEMPOTENT,
  dismiss_stale_calendar_placeholders: WRITE_IDEMPOTENT,
  list_engagements: READ_ONLY,
  get_engagement: READ_ONLY,
  draft_contract: WRITE,
  render_contract_pdf: WRITE,
  send_contract_for_signature: WRITE_OPEN_WORLD,
  log_engagement_time: WRITE,
  list_invoices: READ_ONLY,
  sync_invoices: { ...WRITE_OPEN_WORLD, idempotentHint: true },
  check_retainer_burn: READ_ONLY,
  get_market_forensics: READ_ONLY,
  sync_repost_chains: WRITE_IDEMPOTENT,
  list_scam_incidents: READ_ONLY,
  record_scam_incident: WRITE_IDEMPOTENT,
  verify_counterparty: WRITE_OPEN_WORLD,
  set_scam_alert_disposition: WRITE_IDEMPOTENT,
  get_analytics_scoreboard: READ_ONLY,
  list_offers: READ_ONLY,
  save_offer: { ...WRITE, destructiveHint: true },
  read_offer_letter: WRITE,
  confirm_offer: { ...WRITE_IDEMPOTENT, destructiveHint: true },
  get_offer_comparison: READ_ONLY,
  get_offer_look_back: READ_ONLY,
  delete_offer: { ...WRITE_IDEMPOTENT, destructiveHint: true },
  list_refer_out: READ_ONLY,
  suggest_refer_out: READ_ONLY,
  get_shared_refer_out_list: READ_ONLY,
  mark_refer_out: WRITE_IDEMPOTENT,
  unmark_refer_out: WRITE_IDEMPOTENT,
  list_referral_people: READ_ONLY,
  save_referral_person: { ...WRITE, destructiveHint: true },
  remove_referral_person: { ...WRITE_IDEMPOTENT, destructiveHint: true },
  set_employer_referral_policy: WRITE_IDEMPOTENT,
  draft_referral_inquiry: WRITE,
  approve_referral_inquiry: WRITE_IDEMPOTENT,
  record_referral_inquiry_sent: WRITE_IDEMPOTENT,
  record_referral_reply: WRITE,
  record_referral_role_consent: WRITE_IDEMPOTENT,
  get_introduction_packet: READ_ONLY,
  record_referral_introduction: WRITE_IDEMPOTENT,
  update_referral_outcome: WRITE_IDEMPOTENT,
} as const;

/** Tools that discard or overwrite data: the gig merge, deleting a stored resume (PANT-1558), removing In person links and groups (#727), and replacing or deleting a saved offer (#725) or a referral person (#659). */
const DESTRUCTIVE = new Set([
  "merge_gigs",
  "remove_resume",
  "update_hiring_post",
  "remove_person_from_event",
  "delete_networking_group",
  "save_offer",
  "confirm_offer",
  "delete_offer",
  "save_referral_person",
  "remove_referral_person",
]);

describe("tool annotations", () => {
  it("every tool carries its expected annotations, title and description", async () => {
    const { client, close } = await connectedClient();
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(EXPECTED).sort());
      for (const tool of tools) {
        const expected = EXPECTED[tool.name as keyof typeof EXPECTED];
        expect({ name: tool.name, annotations: tool.annotations }).toEqual({ name: tool.name, annotations: expected });
        expect(tool.title, tool.name).toEqual(expect.any(String));
        expect(tool.description?.length ?? 0, tool.name).toBeGreaterThan(20);
      }
    } finally {
      await close();
    }
  });

  it("documents each registered tool once with the matching read-only label", async () => {
    const doc = readFileSync(new URL("../../../docs/mcp-setup.md", import.meta.url), "utf8");
    const table = doc.match(/^\| Tool \| Annotations \| What it does \|\r?\n[^\r\n]+\r?\n((?:^\|[^\r\n]+\r?\n?)+)/m);
    const body = table?.[1];
    if (!body) throw new Error("Missing MCP tools table in docs/mcp-setup.md");
    const rows = body.trimEnd().split(/\r?\n/).map((line) => {
      const [, name = "", label = ""] = line.split("|").map((cell) => cell.trim());
      expect(line.split("|").slice(3, -1).join("|").trim(), name).not.toBe("");
      expect(name, line).toMatch(/^`[a-z_][a-z_0-9]*`$/);
      expect(label, name).toMatch(/^(read-only|write(?:, (?:idempotent|open-world))?(?:, destructive)?)$/);
      return { name: name.slice(1, -1), readOnly: label === "read-only", destructive: label.endsWith(", destructive") };
    });

    const { client, close } = await connectedClient();
    try {
      const { tools } = await client.listTools();
      expect(rows.map((row) => row.name).sort()).toEqual(tools.map((tool) => tool.name).sort());
      const readOnlyByName = new Map(rows.map((row) => [row.name, row.readOnly]));
      const destructiveByName = new Map(rows.map((row) => [row.name, row.destructive]));
      for (const tool of tools) {
        expect(readOnlyByName.get(tool.name), tool.name).toBe(tool.annotations?.readOnlyHint);
        expect(destructiveByName.get(tool.name), tool.name).toBe(tool.annotations?.destructiveHint === true);
      }
    } finally {
      await close();
    }
  });

  it("marks only reads (and dry runs) as read-only and identifies the deleting tools as destructive", () => {
    for (const [name, a] of Object.entries(EXPECTED)) {
      const reads = /^(list_|get_|explain_|open_|search_|audit_|propose_|suggest_|check_retainer_)/.test(name);
      expect({ name, readOnly: a.readOnlyHint }).toEqual({ name, readOnly: reads });
      expect(a.destructiveHint, name).toBe(DESTRUCTIVE.has(name));
    }
  });
});
