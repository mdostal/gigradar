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
// switch (on or off). engage_kill_switch is the one-call stop. Resume rule
// changes use save_resume_rules; source and resume-file edits are deferred
// to story 5 (docs/t3-integration.md).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { ResumeRulesEditSchema, saveResumeRules } from "../../lib/config/resume-rules.js";
import { ROLE_TEMPLATES } from "../../lib/config/role-templates.js";
import { readRawConfig, saveConfig } from "../../lib/config/save.js";
import { AutoFireRuleConfigSchema, GroupConfigSchema, NeedsSchema, PrivateFloorSchema, ProfileSchema, SubmitPolicySchema, engagementProfileSchema } from "../../lib/config/schema.js";
import { describeCron } from "../../lib/schedule/describe-cron.js";
import { LEGACY_DEFAULT_SUBMIT_MODE } from "../../lib/apply/submit-policy.js";
import { SOURCE_PRESETS } from "../../lib/sources/source-presets.js";
import { listSubmitAdapters } from "../../lib/submit/adapter.js";
import { READ_ONLY, WRITE, WRITE_IDEMPOTENT, runTool } from "../tool-kit.js";

const SECRET_KEY_PATTERN = /key|token|secret|password|passwd|cookie|credential|auth/i;
export const REDACTED = "[redacted]";
const NON_SECRET_ENUMS: Record<string, readonly string[]> = {
  llmCredentialKind: ["api-key", "claude-code-harness"],
  customAuth: ["browser-session"],
};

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
  if (PRIVATE_KEY_PATTERN.test(keyName) && value !== null && value !== undefined) return REDACTED;
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, keyName, parentPath));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactSecrets(v, k, [parentPath, keyName].filter(Boolean).join("."))]));
  }
  if (parentPath === "applyProfile.resumeRules" && keyName === "keywords") return value;
  const reviewEndpoint = parentPath === "weeklyReview" && keyName === "cdpUrl";
  if (typeof value === "string" && (reviewEndpoint || SECRET_KEY_PATTERN.test(keyName)) && !value.startsWith("env:") && value.length > 0) {
    // Known enum-valued settings whose names merely look secret-shaped.
    // An explicit list, not a "looks like an enum" heuristic: a pasted
    // value like "sk-live-..." would pass any such heuristic.
    if (NON_SECRET_ENUMS[keyName]?.includes(value)) return value;
    return REDACTED;
  }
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
    autoDraftOnScan: z.boolean().optional(),
    notifyOnGreenMatch: z.boolean().optional(),
    autoPrepOnApply: z.boolean().optional(),
  })
  .strict()
  .refine((edits) => Object.keys(edits).length > 0, { message: "pass at least one section to save" });

export type ConfigSectionEdits = z.infer<typeof ConfigSectionEditsSchema>;

export function saveConfigSection(edits: ConfigSectionEdits): { saved: string[]; schedule: string | null; scheduleDescription: string | null } {
  const parsed = ConfigSectionEditsSchema.safeParse(edits);
  if (!parsed.success) {
    throw new Error(`save_config_section: ${parsed.error.issues.map((i) => `${i.path.join(".") || "edits"}: ${i.message}`).join("; ")}`);
  }
  if (parsed.data.schedule !== undefined && describeCron(parsed.data.schedule) === null) {
    throw new Error(`save_config_section: schedule "${parsed.data.schedule}" isn't a cron expression gigradar understands`);
  }
  const { groups, ...sections } = parsed.data;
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
  const result = saveConfig({ ...sections, ...(restoredGroups ? { groups: restoredGroups } : {}) });
  if (!result.ok) throw new Error(result.error);
  const schedule = result.data.schedule ?? null;
  return { saved: Object.keys(parsed.data), schedule, scheduleDescription: schedule ? describeCron(schedule) : null };
}

function rawAutoFire(): { killSwitch: boolean; rules: unknown[]; rest: Record<string, unknown> } {
  const raw = readRawConfig();
  const rest = typeof raw.autoFire === "object" && raw.autoFire !== null ? (raw.autoFire as Record<string, unknown>) : {};
  return { killSwitch: rest.killSwitch === true, rules: Array.isArray(rest.rules) ? rest.rules : [], rest };
}

/** Stops every automatic submission (killSwitch = true), keeping the policy and rules. set_submit_policy turns it back off. */
export function engageKillSwitch(): { killSwitch: true; rulesKept: number } {
  const { rules, rest } = rawAutoFire();
  const result = saveConfig({ autoFire: { ...rest, rules, killSwitch: true } });
  if (!result.ok) throw new Error(result.error);
  return { killSwitch: true, rulesKept: rules.length };
}

export interface SubmitPolicyView {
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
      "The whole submit policy; replaces the saved one. `default` is the mode for every gig: manual (never send), on-approval (send when the draft is approved), graduated (the per source/tier rules decide) or auto (send every drafted gig that passes the checks). `overrides` change the mode per sourceId/tier/groupId, first match wins. `dailyCap` caps applications per 24h, counted across every source and channel. `autoTiers` and `requireInBand` tune auto mode. `dryRun` logs decisions and sends nothing.",
    ),
    graduatedRules: z.array(AutoFireRuleConfigSchema).optional().describe("The per source/tier rules for graduated mode; replaces the saved list."),
    killSwitch: z.boolean().optional().describe("true stops every automatic submission; false lets the policy run again."),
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
  const update: Record<string, unknown> = {};
  if (policy !== undefined) update.submitPolicy = policy;
  if (graduatedRules !== undefined || killSwitch !== undefined) {
    const current = rawAutoFire();
    update.autoFire = { ...current.rest, rules: graduatedRules ?? current.rules, killSwitch: killSwitch ?? current.killSwitch };
  }
  const result = saveConfig(update);
  if (!result.ok) throw new Error(result.error);
  return getSubmitPolicy();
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
    "save_config_section",
    {
      title: "Edit criteria and schedule",
      description:
        "Replace whole config sections: profile, groups (each group's needs, role area, engagement profiles, rate bands, rank buckets), schedule (a cron expression), and the autoDraftOnScan / notifyOnGreenMatch / autoPrepOnApply toggles. Read get_config first and send each section complete: a section you pass replaces the saved one. The result is validated before anything is written. Can't change sources, LLM settings or the apply profile; the submit policy has its own tool, set_submit_policy.",
      inputSchema: ConfigSectionEditsSchema,
      annotations: WRITE,
    },
    (args) => runTool(() => saveConfigSection(args)),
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
        "Set who decides when an application is sent: the default mode (manual, on-approval, graduated or auto), per source/tier/group overrides, daily cap, dry run, the graduated rules, and the kill switch (on or off). This is the user's setting; set it to what they ask for. Read get_submit_policy first and send `policy` complete.",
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
        "Stop every automatic submission at once by engaging the kill switch. Keeps the submit policy and rules as they are. set_submit_policy with killSwitch: false turns it back off.",
      annotations: WRITE_IDEMPOTENT,
    },
    () => runTool(engageKillSwitch),
  );
}
