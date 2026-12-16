import type { Config, DraftContent, Gig } from "../types.js";
import { outboundProfile, verifyOutboundDraft, type Replacement } from "./sanitize.js";

export function checkApplication(content: DraftContent, gig?: Gig, outbound?: Config["outbound"]) {
  const hosts = [gig?.url, gig?.applyUrl].map(url => {
    try { return url ? new URL(url).hostname : ""; } catch { return ""; }
  });
  const strict = hosts.some(recipient => outboundProfile({ recipient, platform: gig?.sourceId, ...outbound }) === "ascii-strict");
  const warnings = new Set<string>();
  const sanitizedChanges: Replacement[] = [];
  function check(body: string) {
    const result = verifyOutboundDraft({ body, platform: strict ? "ascii-strict" : undefined });
    result.warnings.forEach(issue => warnings.add(issue));
    sanitizedChanges.push(...result.sanitizedChanges);
    return result.body;
  }
  const coverText = check(content.coverText);
  const answers = Object.fromEntries(Object.entries(content.answers).map(([key, value]) => [key, check(value)]));
  const draft = { ...content, coverText, answers };
  delete draft.warnings;
  delete draft.sanitizedChanges;
  if (warnings.size) draft.warnings = [...warnings];
  if (sanitizedChanges.length) draft.sanitizedChanges = sanitizedChanges;
  return draft;
}

/** Never silently change already reviewed text. Recompute for older drafts and changed settings. */
export function applicationProblems(content: DraftContent, gig?: Gig, outbound?: Config["outbound"]) {
  const checked = checkApplication(content, gig, outbound);
  const issues = new Set([...content.warnings ?? [], ...checked.warnings ?? []]);
  if (checked.sanitizedChanges) issues.add("save and review normalized text before approval");
  return [...issues];
}
