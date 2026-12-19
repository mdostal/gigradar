import { z } from "zod";
import type { Config, Gig } from "../types.js";

export const coverLetterChoices = ["write", "skip", "short note"] as const;
export const coverLetterForms = ["unknown", "none", "required", "optional upload", "text box"] as const;
export const coverLetterSettingsSchema = z.object({
  override: z.enum(coverLetterChoices).nullable(),
  form: z.enum(coverLetterForms),
  interested: z.boolean(),
  recipient: z.string().trim().max(120),
});
export type CoverLetterSettings = z.infer<typeof coverLetterSettingsSchema>;

export const defaultCoverLetterSettings: CoverLetterSettings = {
  override: null, form: "unknown", interested: false, recipient: "",
};

export function recommendCoverLetter(
  settings: CoverLetterSettings,
  posting: Pick<Gig, "title" | "description" | "rate" | "matchBand">,
  platform: string,
  profile?: Config["profile"],
  terms?: Config["applicationTerms"],
  resumeText?: string,
): { choice: typeof coverLetterChoices[number]; reason: string } {
  if (settings.form === "required" || settings.form === "text box") {
    return {
      choice: "write",
      reason: settings.form === "required" ? "The form requires a cover letter." : "The form has a cover letter text box.",
    };
  }
  if (settings.recipient) return { choice: "short note", reason: "This application goes to a named person." };
  if (settings.interested) return { choice: "write", reason: "You marked this role as a priority." };
  if (settings.form === "optional upload" && platform === "linkedin-easy-apply") {
    return { choice: "skip", reason: "The upload is optional on this high-volume channel." };
  }
  const rate = posting.rate;
  const target = rate?.unit === "year" ? terms?.annualAsk : rate?.unit === "hour" ? terms?.hourlyAsk : undefined;
  if (posting.matchBand === "in-band" || (target !== undefined && (rate?.max ?? rate?.min ?? 0) >= target)) {
    return { choice: "write", reason: "The posted pay meets a target band." };
  }
  if (/\b(?:chief|cto|cio|vp|vice president|head of|director|principal|staff|senior|lead)\b/i.test(posting.title)) {
    return { choice: "write", reason: "The posting is for a senior role." };
  }
  const normalize = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}+#]+/gu, " ").trim();
  const title = normalize(posting.title);
  const roles = profile?.roles.map(normalize).filter(Boolean) ?? [];
  const evidence = ` ${normalize(resumeText ?? [...roles, ...(profile?.skills ?? [])].join(" "))} `;
  if (roles.length && !roles.some((role) => ` ${title} `.includes(` ${role} `)) && !evidence.includes(` ${title} `)) {
    return { choice: "write", reason: "The posting title differs from your recorded roles. Explain the connection." };
  }
  const requirements = posting.description?.match(/(?:^|\n)\s*(?:requirements|qualifications|required skills)\s*:([^]*?)(?:\n\n|$)/i)?.[1];
  const missingSkill = requirements?.split(/[,;\n]/).map(normalize).find((skill) =>
    skill.length > 1 && skill.split(" ").length <= 3 && !evidence.includes(` ${skill} `));
  if (missingSkill && (resumeText || profile?.skills.length)) {
    return { choice: "write", reason: "A listed requirement has no direct match in your recorded skills. Explain any transferable experience." };
  }
  return { choice: "skip", reason: platform === "linkedin-easy-apply"
    ? "Easy Apply defaults to skipping a letter."
    : "No form requirement or priority signal calls for a letter." };
}
