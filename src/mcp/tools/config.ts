// Config tools (PANT-1556): read the criteria, edit the criteria and the
// schedule, list the setup catalogs (role templates, source presets, stored
// resumes), and the submit policy.
//
// Every read here is readRawConfig(), never loadConfig(): the raw document
// stores "env:VAR_NAME" references, not values. get_config additionally
// masks any string under a secret-shaped key that isn't an "env:"
// reference, in case a value was pasted into config.json by hand.
//
// Writes go through saveConfig() (shallow top-level merge, validated
// against ConfigSchema, nothing written on failure). save_config_section
// accepts ONLY the criteria and scheduling sections; it can't touch
// sources, the LLM settings or the apply profile.
//
// The submit policy is the owner's setting and is fully editable here:
// set_submit_policy sets the default mode (manual, on-approval, graduated,
// auto), the overrides, caps, dry run, the graduated rules and the kill
// switch (on only; clearing it is owner-only). engage_kill_switch is the one-call stop. Resume rule
// changes use save_resume_rules; source and resume-file edits are deferred
// to story 5 (docs/t3-integration.md).
import { isDeepStrictEqual } from "node:util";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { resolveLlmCredential } from "../../lib/config/env-store.js";
import { HiringPostsSchema } from "../../lib/config/hiring-posts.js";
import { TwoForTodaySchema, type TwoForToday } from "../../lib/config/two-for-today.js";
import { ResumeRulesEditSchema, saveResumeRules } from "../../lib/config/resume-rules.js";
import { ingestResumeFile, removeStoredResume } from "../../lib/documents/resume-ingest.js";
import { ROLE_TEMPLATES } from "../../lib/config/role-templates.js";
import { recomputePriorityLevels } from "../../lib/store/gigs.js";
import { previewConfig, readRawConfig, saveConfig } from "../../lib/config/save.js";
import { isRawSecretValue } from "../../lib/config/secret-fields.js";
import { ApplyConfigSchema, AutoFireRuleConfigSchema, GroupConfigSchema, InPersonConfigSchema, NeedsSchema, PrivateFloorSchema, ProfileSchema, SubmitPolicySchema, engagementProfileSchema, priorityLevelsSchema } from "../../lib/config/schema.js";
import { describeCron } from "../../lib/schedule/describe-cron.js";
import type { Config } from "../../lib/types.js";
import { LEGACY_DEFAULT_SUBMIT_MODE, resolveSubmitDailyCap } from "../../lib/apply/submit-policy.js";
import { AGENT_KILL_SWITCH_CLEAR_ERROR, killSwitchPatch } from "../../lib/apply/kill-switch.js";
import { SOURCE_PRESETS } from "../../lib/sources/source-presets.js";
import { listSubmitAdapters } from "../../lib/submit/adapter.js";
import { READ_ONLY, WRITE, WRITE_IDEMPOTENT, runTool } from "../tool-kit.js";

export const REDACTED = "[redacted]";

/**
 * Settings that are private rather than secret: the pay floors. An agent
 * that reads the config also writes drafts and fills forms, so a floor it
 * can see is a floor that can end up in an application.
 */
const PRIVATE_KEY_PATTERN = /floor$/i;

/**
 * Deep copy of `value` with every non-"env:" string under a secret-shaped
 * key, and every value under a private key (the pay floors), replaced by
 * REDACTED.
 */
export function redactSecrets(value: unknown, keyName = "", parentPath = ""): unknown {
  if (keyName === "atLeast" && parentPath.split(".").includes("priorityLevels")) return REDACTED;
  if (PRIVATE_KEY_PATTERN.test(keyName) && value !== null && value !== undefined) return REDACTED;
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, keyName, parentPath));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactSecrets(v, k, [parentPath, keyName].filter(Boolean).join("."))]));
  }
  const reviewEndpoint = parentPath === "weeklyReview" && keyName === "cdpUrl";
  if (reviewEndpoint && typeof value === "string" && !value.startsWith("env:") && value.length > 0) return REDACTED;
  // The same rule saveConfig()'s raw-secret guard applies (secret-fields.ts).
  if (isRawSecretValue(keyName, value)) return REDACTED;
  return value;
}

export function getConfigView(): Record<string, unknown> {
  return redactSecrets(readRawConfig()) as Record<string, unknown>;
}

export function listResumes(): { id: string; label: string; uploadedAt: string | null }[] {
  const raw = readRawConfig();
  const applyProfile = typeof raw.applyProfile === "object" && raw.applyProfile !== null ? (raw.applyProfile as Record<string, unknown>) : {};
  const resumes = Array.isArray(applyProfile.resumes) ? applyProfile.resumes : [];
  return resumes.flatMap((r) => {
    if (typeof r !== "object" || r === null) return [];
    const rec = r as Record<string, unknown>;
    if (typeof rec.id !== "string") return [];
    return [{ id: rec.id, label: typeof rec.label === "string" ? rec.label : rec.id, uploadedAt: typeof rec.uploadedAt === "string" ? rec.uploadedAt : null }];
  });
}

/**
 * The sections save_config_section may write. `.strict()` makes any other
 * key (autoFire, sources, applyProfile, llm*, …) a validation error before
 * the handler runs.
 */
const McpEngagementProfileSchema = engagementProfileSchema(z.union([PrivateFloorSchema, z.literal(REDACTED)]).optional());
const McpGroupConfigSchema = GroupConfigSchema.extend({
  needs: NeedsSchema.extend({ engagementProfiles: z.array(McpEngagementProfileSchema).min(1) }),
});

export const ConfigSectionEditsSchema = z
  .object({
    profile: ProfileSchema.optional(),
    groups: z.array(McpGroupConfigSchema).min(1).optional(),
    schedule: z.string().optional(),
    apply: ApplyConfigSchema.extend({
      priorityLevels: priorityLevelsSchema(z.union([PrivateFloorSchema, z.literal(REDACTED)])).optional(),
    }).optional(),
    autoDraftOnScan: z.boolean().optional(),
    notifyOnGreenMatch: z.boolean().optional(),
    autoPrepOnApply: z.boolean().optional(),
    hiringPosts: HiringPostsSchema.optional(),
    twoForToday: TwoForTodaySchema.optional(),
    inPerson: InPersonConfigSchema.optional(),
  })
  .strict()
  .refine((edits) => Object.keys(edits).length > 0, { message: "pass at least one section to save" });

export type ConfigSectionEdits = z.infer<typeof ConfigSectionEditsSchema>;

/**
 * Validates `edits` and turns them into the top-level update saveConfig()
 * merges: a masked pay floor ("[redacted]", as get_config shows it) is
 * swapped back for the saved one, so sending the get_config view back
 * never loses a floor. `tool` names the caller in error messages.
 */
function sectionUpdate(edits: ConfigSectionEdits, tool: string): { update: Record<string, unknown>; saved: string[] } {
  const parsed = ConfigSectionEditsSchema.safeParse(edits);
  if (!parsed.success) {
    throw new Error(`${tool}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "edits"}: ${i.message}`).join("; ")}`);
  }
  if (parsed.data.schedule !== undefined && describeCron(parsed.data.schedule) === null) {
    throw new Error(`${tool}: schedule "${parsed.data.schedule}" isn't a cron expression gigradar understands`);
  }
  const { groups, ...sections } = parsed.data;
  if (sections.twoForToday) {
    // Who else may ask for contacts, the week's limit, the paid switch and the DealFrame key and
    // spend limit are the owner's, set on the Two for today page. An agent may
    // send them back as they are, or leave them out: then they stay.
    const stored = TwoForTodaySchema.safeParse(readRawConfig().twoForToday ?? {}).data ?? {};
    const edits = sections.twoForToday;
    const kept: Partial<TwoForToday> = {};
    for (const key of ["agents", "weekly", "paidDirectMessages", "dealframe"] as const) {
      if (edits[key] !== undefined && !isDeepStrictEqual(edits[key], stored[key])) throw new Error(`${tool}: twoForToday.${key} is set by the owner on the Two for today page`);
      if (stored[key] !== undefined) Object.assign(kept, { [key]: stored[key] });
    }
    sections.twoForToday = { ...edits, ...kept };
  }
  const levels = sections.apply?.priorityLevels;
  if (levels?.some((level) => level.rate?.atLeast === REDACTED)) {
    const stored = ApplyConfigSchema.safeParse(readRawConfig().apply).data?.priorityLevels;
    for (const [index, level] of levels.entries()) {
      if (level.rate?.atLeast !== REDACTED) continue;
      const saved = stored?.find((entry) => entry.id === level.id)?.rate;
      if (!saved || saved.unit !== level.rate.unit) {
        throw new Error(`${tool}: apply.priorityLevels.${index}.rate.atLeast requires a threshold for this level and unit`);
      }
      level.rate.atLeast = saved.atLeast;
    }
  }
  const currentGroups = groups ? z.array(GroupConfigSchema).safeParse(readRawConfig().groups).data : undefined;
  const restoredGroups = groups?.map((group) => ({
    ...group,
    needs: {
      ...group.needs,
      engagementProfiles: group.needs.engagementProfiles.map((profile) => {
        const saved = currentGroups?.find((entry) => entry.id === group.id)?.needs.engagementProfiles
          .find((entry) => entry.id === profile.id);
        return {
          ...profile,
          privateFloor: typeof profile.privateFloor === "number"
            ? profile.privateFloor
            : saved?.rateUnit === profile.rateUnit ? saved.privateFloor : undefined,
        };
      }),
    },
  }));
  // A fresh install has no sources[] yet, and ConfigSchema requires one:
  // seed it empty so the first profile + groups save from a thread
  // validates (add_source fills it afterwards).
  const seed = Array.isArray(readRawConfig().sources) ? {} : { sources: [] };
  return { update: { ...seed, ...sections, ...(restoredGroups ? { groups: restoredGroups } : {}) }, saved: Object.keys(parsed.data) };
}

function targetWarnings(config: Config) {
  const target = config.apply?.pacing?.dailyTarget;
  if (!target) return {};
  const policy = config.submitPolicy;
  const modes = new Set<string>();
  if (target > resolveSubmitDailyCap(policy)) modes.add(policy?.default ?? LEGACY_DEFAULT_SUBMIT_MODE);
  for (const override of policy?.overrides ?? []) {
    if (target > resolveSubmitDailyCap(policy, override)) modes.add(override.mode);
  }
  if (config.autoFire?.rules.some(rule => target > rule.dailyCap)) modes.add("graduated");
  return modes.size ? { warnings: [...modes].map(mode =>
    `daily target is above the submit-policy daily cap under ${mode}; the day will stop at the cap`) } : {};
}

export function saveConfigSection(edits: ConfigSectionEdits): { warnings?: string[]; levelsRecomputed?: number; saved: string[]; schedule: string | null; scheduleDescription: string | null } {
  const { update, saved } = sectionUpdate(edits, "save_config_section");
  const result = saveConfig(update);
  if (!result.ok) throw new Error(result.error);
  const schedule = result.data.schedule ?? null;
  const levels = saved.includes("apply") ? recomputePriorityLevels(result.data) : undefined;
  return { ...(levels && targetWarnings(result.data)), ...(levels && { levelsRecomputed: levels.updated }), saved, schedule, scheduleDescription: schedule ? describeCron(schedule) : null };
}

export interface ConfigChange {
  /** Dotted path, e.g. `groups.0.roleArea.keywords.2`. */
  path: string;
  /** The saved value, absent when the change adds it. Pay floors and secrets show as "[redacted]". */
  before?: unknown;
  /** The proposed value, absent when the change removes it. */
  after?: unknown;
}

/** Every leaf that differs between `before` and `after`, values masked the way get_config masks them. */
function diffLeaves(before: unknown, after: unknown, keyName: string, path: string[], parentPath: string): ConfigChange[] {
  const bothObjects = typeof before === "object" && before !== null && typeof after === "object" && after !== null && Array.isArray(before) === Array.isArray(after);
  if (bothObjects) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    const childParent = Array.isArray(before) ? parentPath : [parentPath, keyName].filter(Boolean).join(".");
    return [...keys].flatMap((k) => {
      const childKey = Array.isArray(before) ? keyName : k;
      return diffLeaves((before as Record<string, unknown>)[k], (after as Record<string, unknown>)[k], childKey, [...path, k], childParent);
    });
  }
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  return [{
    path: path.join("."),
    ...(before !== undefined ? { before: redactSecrets(before, keyName, parentPath) } : {}),
    ...(after !== undefined ? { after: redactSecrets(after, keyName, parentPath) } : {}),
  }];
}

export interface ConfigEditProposal {
  /** True when save_config_section with the same arguments would save. */
  valid: boolean;
  /** Why it wouldn't, when `valid` is false. */
  error?: string;
  /** The sections the edit replaces. */
  sections: string[];
  /** What would change, leaf by leaf. Empty when the edit matches what is saved. */
  changes: ConfigChange[];
  scheduleDescription?: string | null;
}

/**
 * The dry run of save_config_section: validates the same edits against
 * the saved config and lists what would change. Writes nothing. The agent
 * shows `changes` to the user and calls save_config_section with the same
 * arguments once they approve.
 */
export function proposeConfigEdit(edits: ConfigSectionEdits): ConfigEditProposal {
  const { update, saved } = sectionUpdate(edits, "propose_config_edit");
  const current = readRawConfig();
  const changes = saved.flatMap((section) => diffLeaves(current[section], update[section], section, [section], ""));
  const preview = previewConfig(update);
  const schedule = typeof update.schedule === "string" ? { scheduleDescription: describeCron(update.schedule) } : {};
  return preview.ok
    ? { valid: true, sections: saved, changes, ...schedule }
    : { valid: false, error: preview.error, sections: saved, changes, ...schedule };
}

function rawAutoFire(): { killSwitch: boolean; rules: unknown[] } {
  const raw = readRawConfig();
  const rest = typeof raw.autoFire === "object" && raw.autoFire !== null ? (raw.autoFire as Record<string, unknown>) : {};
  return { killSwitch: rest.killSwitch === true, rules: Array.isArray(rest.rules) ? rest.rules : [] };
}

/** Stops every automatic submission (killSwitch = true), keeping the policy and rules. Only the owner turns it back off, from the dashboard. */
export function engageKillSwitch(): { killSwitch: true; rulesKept: number } {
  const result = saveConfig({}, { autoFirePatch: { ...killSwitchPatch(true, "agent") } });
  if (!result.ok) throw new Error(result.error);
  return { killSwitch: true, rulesKept: result.data.autoFire?.rules.length ?? 0 };
}

export interface SubmitPolicyView {
  warnings?: string[];
  /** The saved policy, or null when none is set. */
  policy: unknown;
  /** The mode in effect for a gig no override matches. */
  defaultMode: string;
  killSwitch: boolean;
  /** The per source/tier rules "graduated" mode uses. */
  graduatedRules: unknown[];
  /** Sources gigradar can submit to itself. Any other source needs the form filled by the user or an agent. */
  sourcesWithSubmitAdapter: string[];
}

export function getSubmitPolicy(): SubmitPolicyView {
  const raw = readRawConfig();
  const policy = typeof raw.submitPolicy === "object" && raw.submitPolicy !== null ? (raw.submitPolicy as Record<string, unknown>) : null;
  const { killSwitch, rules } = rawAutoFire();
  return {
    policy,
    defaultMode: typeof policy?.default === "string" ? policy.default : LEGACY_DEFAULT_SUBMIT_MODE,
    killSwitch,
    graduatedRules: rules,
    sourcesWithSubmitAdapter: listSubmitAdapters().map((a) => a.id),
  };
}

export const SubmitPolicyEditsSchema = z
  .object({
    policy: SubmitPolicySchema.optional().describe(
      "The whole submit policy; replaces the saved one. `default` is the mode for every gig: manual (never send), on-approval (send when the draft is approved), graduated (the per source/tier rules decide) or auto (send every drafted gig that passes the checks). `overrides` change the mode per sourceId/tier/groupId, first match wins. `dailyCap` caps applications per 24h, counted across every source and channel. `autoTiers` and `requireInBand` tune auto mode. `eligibleLevels.graduated` / `eligibleLevels.auto` list apply.priorityLevels ids whose gigs pass that mode's fit check whatever their tier and band. `dryRun` logs decisions and sends nothing.",
    ),
    graduatedRules: z.array(AutoFireRuleConfigSchema).optional().describe("The per source/tier rules for graduated mode; replaces the saved list."),
    killSwitch: z.boolean().optional().describe("true stops every automatic submission. An agent cannot pass false: only the owner turns the kill switch off, from the dashboard."),
  })
  .strict()
  .refine((edits) => Object.keys(edits).length > 0, { message: "pass policy, graduatedRules and/or killSwitch" });

export type SubmitPolicyEdits = z.infer<typeof SubmitPolicyEditsSchema>;

export function setSubmitPolicy(edits: SubmitPolicyEdits): SubmitPolicyView {
  const parsed = SubmitPolicyEditsSchema.safeParse(edits);
  if (!parsed.success) {
    throw new Error(`set_submit_policy: ${parsed.error.issues.map((i) => `${i.path.join(".") || "edits"}: ${i.message}`).join("; ")}`);
  }
  const { policy, graduatedRules, killSwitch } = parsed.data;
  if (killSwitch === false) throw new Error(`set_submit_policy: ${AGENT_KILL_SWITCH_CLEAR_ERROR}`);
  const update: Record<string, unknown> = {};
  if (policy !== undefined) update.submitPolicy = policy;
  const autoFirePatch = {
    ...(graduatedRules !== undefined && { rules: graduatedRules }),
    ...(killSwitch === true && killSwitchPatch(true, "agent")),
  };
  const result = saveConfig(update, {
    autoFirePatch: Object.keys(autoFirePatch).length > 0 ? autoFirePatch : undefined,
  });
  if (!result.ok) throw new Error(result.error);
  return { ...getSubmitPolicy(), ...targetWarnings(result.data) };
}

export function registerConfigTools(server: McpServer): void {
  server.registerTool(
    "save_resume_rules",
    {
      title: "Save resume rules",
      description: "Replace the ordered role-to-resume rules and default. Read them with get_config and look up resume IDs with list_resumes. Use null to clear the default.",
      inputSchema: ResumeRulesEditSchema,
      annotations: WRITE_IDEMPOTENT,
    },
    (edits) => runTool(() => saveResumeRules(edits)),
  );
  server.registerTool(
    "get_config",
    {
      title: "Get config",
      description:
        "Read the saved configuration: profile, groups (needs, role area, engagement profiles, rate bands, rank buckets), sources, schedule and toggles. Secrets are stored as env: references and any other secret-looking value is masked.",
      annotations: READ_ONLY,
    },
    () => runTool(getConfigView),
  );

  server.registerTool(
    "list_role_templates",
    {
      title: "List role templates",
      description: "The built-in role-area templates (id, label and the role-area config each one fills in) you can base a group's role area on.",
      annotations: READ_ONLY,
    },
    () => runTool(() => ROLE_TEMPLATES),
  );

  server.registerTool(
    "list_source_presets",
    {
      title: "List source presets",
      description: "The built-in source presets (id, label, description and default settings) available when adding a source.",
      annotations: READ_ONLY,
    },
    () => runTool(() => SOURCE_PRESETS),
  );

  server.registerTool(
    "list_resumes",
    {
      title: "List resumes",
      description: "The stored resumes (id, label, upload time). Pass an id as `resumeId` to generate_draft or generate_prep_packet.",
      annotations: READ_ONLY,
    },
    () => runTool(listResumes),
  );

  server.registerTool(
    "ingest_resume",
    {
      title: "Take a resume from an attachment",
      description:
        "Store a resume or LinkedIn PDF the user attached (in T3, a question attachment's local path) and read roles and skills from it. The file is stored encrypted and linked as a resume (needs the email applications go out under: pass `email` the first time); its text and stored path are never returned. `extracted` roles/skills are suggestions: propose them with propose_config_edit and save only after the user approves. Accepts .pdf, .txt and .md up to 10 MB.",
      inputSchema: {
        path: z.string().min(1).describe("Absolute path to the attached file."),
        label: z.string().min(1).max(120).optional().describe("Name shown in list_resumes; defaults to the file name."),
        email: z.string().email().optional().describe("The email applications go out under. Only needed when none is saved yet."),
      },
      annotations: WRITE,
    },
    (args) => runTool(() => ingestResumeFile(args, resolveLlmCredential())),
  );

  server.registerTool(
    "remove_resume",
    {
      title: "Remove a stored resume",
      description:
        "Delete one stored resume (id from list_resumes): its encrypted file and its record. Other resumes are kept. Refused while a resume rule or the default resume names it; re-point those with save_resume_rules first. Confirm with the user first.",
      inputSchema: { resumeId: z.string().min(1).describe("The resume id from list_resumes.") },
      annotations: { ...WRITE_IDEMPOTENT, destructiveHint: true },
    },
    (args) => runTool(() => removeStoredResume(args.resumeId)),
  );

  server.registerTool(
    "save_config_section",
    {
      title: "Edit criteria and schedule",
      description:
        "Replace whole config sections: profile, groups (each group's needs, role area, engagement profiles, rate bands, rank buckets), apply (recomputes rule-based priority levels), schedule (a cron expression), and the autoDraftOnScan / notifyOnGreenMatch / autoPrepOnApply toggles. Read get_config first and send each section complete: a section you pass replaces the saved one. The result is validated before anything is written. Can't change sources, LLM settings or the apply profile; the submit policy has its own tool, set_submit_policy.",
      inputSchema: ConfigSectionEditsSchema,
      annotations: WRITE,
    },
    (args) => runTool(() => saveConfigSection(args)),
  );

  server.registerTool(
    "propose_config_edit",
    {
      title: "Preview a criteria or schedule edit",
      description:
        "Dry run of save_config_section, with the same arguments: validates the edit against the saved config and returns `changes` (path, before, after for every value that would change) without writing anything. Show the user the changes, and call save_config_section with the same arguments only after they approve. Pay floors and secrets show as \"[redacted]\".",
      inputSchema: ConfigSectionEditsSchema,
      annotations: READ_ONLY,
    },
    (args) => runTool(() => proposeConfigEdit(args)),
  );

  server.registerTool(
    "get_submit_policy",
    {
      title: "Get submit policy",
      description:
        "Read the submit policy: the default mode (manual, on-approval, graduated or auto), overrides, caps, dry run, the graduated rules, the kill switch, and which sources gigradar can submit to itself.",
      annotations: READ_ONLY,
    },
    () => runTool(getSubmitPolicy),
  );

  server.registerTool(
    "set_submit_policy",
    {
      title: "Set submit policy",
      description:
        "Set who decides when an application is sent: the default mode (manual, on-approval, graduated or auto), per source/tier/group overrides, daily cap, dry run, the graduated rules, `missingInfo` (block or allow a gig with no tier, no fit score, no draft or unknown pay; defaults: tier block, fitScore allow, draft block, pay allow; graduated always needs a tier; an allowed missing draft applies only to channel agent (an agent filling the form itself, or gigradar's apply loop, which fills the form from answer memory) outside on-approval, never to a submit adapter), and the kill switch (an agent may turn it on, never off: only the owner clears it, from the dashboard). This is the user's setting; set it to what they ask for. Read get_submit_policy first and send `policy` complete.",
      inputSchema: SubmitPolicyEditsSchema,
      annotations: WRITE_IDEMPOTENT,
    },
    (args) => runTool(() => setSubmitPolicy(args)),
  );

  server.registerTool(
    "engage_kill_switch",
    {
      title: "Stop automatic submission (kill switch)",
      description:
        "Stop every automatic submission at once by engaging the kill switch. Keeps the submit policy and rules as they are. Only the owner can turn it back off, from the dashboard.",
      annotations: WRITE_IDEMPOTENT,
    },
    () => runTool(engageKillSwitch),
  );
}
