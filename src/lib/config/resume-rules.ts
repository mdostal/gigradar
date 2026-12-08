import { z } from "zod";
import { migrateApplyProfileResumes } from "./load.js";
import { ApplyProfileConfigSchema, ResumeRuleSchema } from "./schema.js";
import { readRawConfig, saveConfig } from "./save.js";

export const ResumeRulesEditSchema = z.object({
  resumeRules: z.array(ResumeRuleSchema),
  defaultResumeId: z.string().min(1).nullable(),
}).strict();

export function readResumeProfile(raw = readRawConfig()) {
  const migrated = migrateApplyProfileResumes(raw) as Record<string, unknown>;
  const result = ApplyProfileConfigSchema.safeParse(migrated.applyProfile);
  return result.success ? result.data : undefined;
}

export function saveResumeRules(edits: z.infer<typeof ResumeRulesEditSchema>) {
  const parsed = ResumeRulesEditSchema.parse(edits);
  const raw = readRawConfig();
  const profile = readResumeProfile(raw);
  if (!profile) throw new Error("Set up the apply profile in Settings before editing resume rules.");
  const ids = new Set(profile.resumes?.map((record) => record.id));
  for (const id of [...parsed.resumeRules.map((rule) => rule.resumeId), parsed.defaultResumeId]) {
    if (id !== null && !ids.has(id)) throw new Error(`Unknown stored resume "${id}".`);
  }
  const result = saveConfig({
    applyProfile: { ...profile, ...parsed, defaultResumeId: parsed.defaultResumeId ?? undefined },
  });
  if (!result.ok) throw new Error(result.error);
  return parsed;
}
