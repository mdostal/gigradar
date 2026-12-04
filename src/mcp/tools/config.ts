// Config tools (PANT-1556): read the criteria, edit the criteria and the
// schedule, list the setup catalogs (role templates, source presets, stored
// resumes), and the auto-fire kill switch.
//
// Every read here is readRawConfig(), never loadConfig(): the raw document
// stores "env:VAR_NAME" references, not values. get_config additionally
// masks any string under a secret-shaped key that isn't an "env:"
// reference, in case a value was pasted into config.json by hand.
//
// Writes go through saveConfig() (shallow top-level merge, validated
// against ConfigSchema, nothing written on failure). save_config_section
// accepts ONLY the criteria and scheduling sections; it can't touch
// autoFire (arming or rules), sources, the LLM settings or the apply
// profile. engage_kill_switch can only turn auto-fire OFF: it sets
// autoFire.killSwitch = true and keeps the rules as they are. No tool here
// can clear the kill switch. Resume rule changes use save_resume_rules.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { ResumeRulesEditSchema, saveResumeRules } from "../../lib/config/resume-rules.js";
import { ROLE_TEMPLATES } from "../../lib/config/role-templates.js";
import { readRawConfig, saveConfig } from "../../lib/config/save.js";
import { GroupConfigSchema, ProfileSchema } from "../../lib/config/schema.js";
import { describeCron } from "../../lib/schedule/describe-cron.js";
import { SOURCE_PRESETS } from "../../lib/sources/source-presets.js";
import { READ_ONLY, WRITE, WRITE_IDEMPOTENT, runTool } from "../tool-kit.js";

const SECRET_KEY_PATTERN = /key|token|secret|password|passwd|cookie|credential|auth/i;
export const REDACTED = "[redacted]";
const NON_SECRET_ENUMS: Record<string, readonly string[]> = {
  llmCredentialKind: ["api-key", "claude-code-harness"],
  customAuth: ["browser-session"],
};

/** Deep copy of `value` with every non-"env:" string under a secret-shaped key replaced by REDACTED. */
export function redactSecrets(value: unknown, keyName = "", parentPath = ""): unknown {
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, keyName, parentPath));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactSecrets(v, k, [parentPath, keyName].filter(Boolean).join("."))]));
  }
  if (parentPath === "applyProfile.resumeRules" && keyName === "keywords") return value;
  if (typeof value === "string" && SECRET_KEY_PATTERN.test(keyName) && !value.startsWith("env:") && value.length > 0) {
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
export const ConfigSectionEditsSchema = z
  .object({
    profile: ProfileSchema.optional(),
    groups: z.array(GroupConfigSchema).min(1).optional(),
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
  const result = saveConfig(parsed.data);
  if (!result.ok) throw new Error(result.error);
  const schedule = result.data.schedule ?? null;
  return { saved: Object.keys(parsed.data), schedule, scheduleDescription: schedule ? describeCron(schedule) : null };
}

/** Turns auto-fire OFF (killSwitch = true), keeping its rules. There is deliberately no tool that turns it back on. */
export function engageKillSwitch(): { killSwitch: true; rulesKept: number } {
  const raw = readRawConfig();
  const autoFire = typeof raw.autoFire === "object" && raw.autoFire !== null ? (raw.autoFire as Record<string, unknown>) : {};
  const rules = Array.isArray(autoFire.rules) ? autoFire.rules : [];
  const result = saveConfig({ autoFire: { ...autoFire, rules, killSwitch: true } });
  if (!result.ok) throw new Error(result.error);
  return { killSwitch: true, rulesKept: rules.length };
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
        "Replace whole config sections: profile, groups (each group's needs, role area, engagement profiles, rate bands, rank buckets), schedule (a cron expression), and the autoDraftOnScan / notifyOnGreenMatch / autoPrepOnApply toggles. Read get_config first and send each section complete: a section you pass replaces the saved one. The result is validated before anything is written. Can't change sources, auto-fire, LLM settings or the apply profile.",
      inputSchema: ConfigSectionEditsSchema,
      annotations: WRITE,
    },
    (args) => runTool(() => saveConfigSection(args)),
  );

  server.registerTool(
    "engage_kill_switch",
    {
      title: "Stop auto-fire (kill switch)",
      description:
        "Turn automatic submission OFF by engaging the auto-fire kill switch. Keeps the auto-fire rules as they are. This can only stop auto-fire: no tool can turn it back on; the user does that in /config.",
      annotations: WRITE_IDEMPOTENT,
    },
    () => runTool(engageKillSwitch),
  );
}
