export type OutboundProfile = "ascii-strict" | "utf8-clean";
export interface Destination {
  recipient?: string;
  platform?: string;
  asciiOnlyDomains?: readonly string[];
}
export interface Replacement { from: string; to: string; count: number }

const strictDomains = ["wellfound.com", "remail.wellfound.com"];
const strictPlatforms = new Set(["wellfound", "legacy-ats", "legacy-ats-form", "legacy-ats-relay", "ascii-strict"]);

export function outboundProfile({ recipient = "", platform = "", asciiOnlyDomains = [] }: Destination): OutboundProfile {
  const host = recipient.trim().toLowerCase().split("@").pop()!.replace(/>$/, "").replace(/\.$/, "");
  const channel = platform.toLowerCase();
  if (strictPlatforms.has(channel)) return "ascii-strict";
  for (const domain of [...strictDomains, ...asciiOnlyDomains]) {
    const name = domain.trim().toLowerCase();
    if ([host, channel].some(value => value === name || value.endsWith("." + name))) return "ascii-strict";
  }
  return "utf8-clean";
}

export function formProfile(platform: string | undefined, urls: (string | undefined)[], asciiOnlyDomains?: string[]): OutboundProfile {
  const strict = urls.some(url => {
    const recipient = url && URL.canParse(url) ? new URL(url).hostname : "";
    return outboundProfile({ recipient, platform, asciiOnlyDomains }) === "ascii-strict";
  });
  return strict ? "ascii-strict" : "utf8-clean";
}

const punctuation: Record<string, string> = {
  "—": "--", "–": "-", "‘": "'", "’": "'", "“": '"', "”": '"', "…": "...", "•": "-",
};
const hidden = /[\p{Cf}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;

function violations(text: string): string[] {
  const issues: string[] = [];
  if (/[\ufffd\p{Cs}]/u.test(text)) issues.push("replacement character or invalid Unicode");
  if (/â[€\x80]|Ã[\x80-\xbf]|Â[\x80-\xbf]|ðŸ|ï»¿|\?{3}/u.test(text)) issues.push("possible mojibake");
  if (/\{\{[^}]*\}\}|\[\[|\[(?:insert\b|recipient name\]|company name\]|add a verified detail\.?\])|\bTBD\b/i.test(text)) issues.push("unfilled placeholder");
  // Inputs are plain text. Only the transport may construct encoded words or transfer headers.
  if (/=\?[^?\s]+\?[bq]\?|^[ \t]*content-transfer-encoding\s*:|=(?:E[0-9A-F]|C[2-9A-F]|F[0-4])=[0-9a-f]{2}=/im.test(text)) issues.push("unexpected MIME encoding");
  return issues;
}

export function sanitizeOutboundText(text: string, profile: OutboundProfile) {
  const changes = new Map<string, Replacement>();
  let sanitized = "";
  for (const from of text) {
    const to = hidden.test(from) ? "" : /[\u00a0\u202f]/.test(from) ? " "
      : profile === "ascii-strict" ? punctuation[from] ?? from : from;
    sanitized += to;
    if (from !== to) {
      const change = changes.get(from) ?? { from, to, count: 0 };
      change.count++;
      changes.set(from, change);
    }
  }
  // Check both sides: conversions can obscure mojibake or expose a split placeholder.
  const remainingViolations = [...new Set([...violations(text), ...violations(sanitized)])];
  if (profile === "ascii-strict" && /[^\t\r\n -~]/.test(sanitized)) remainingViolations.push("non-ASCII text");
  return { sanitized, changed: changes.size > 0, replacements: [...changes.values()], remainingViolations };
}

export function verifyOutboundDraft(input: Destination & { subject?: string; body: string }) {
  const profile = outboundProfile(input);
  const subject = sanitizeOutboundText(input.subject ?? "", profile);
  const body = sanitizeOutboundText(input.body, profile);
  const sanitizedChanges = [...subject.replacements, ...body.replacements];
  const warnings = [...new Set([...subject.remainingViolations, ...body.remainingViolations])];
  if (sanitizedChanges.some(change => change.to === "")) warnings.push("hidden control or zero-width character");
  if (/[\r\n]/.test(subject.sanitized)) warnings.push("newline in subject");
  const strict = profile === "ascii-strict";
  return {
    profile, body: body.sanitized, subject: subject.sanitized, warnings, sanitizedChanges,
    charset: strict ? "us-ascii" : "UTF-8", transferEncoding: strict ? "7bit" : "base64",
  };
}

export function requireSafeOutbound(warnings: string[]) {
  if (warnings.length) throw new Error("Outbound verification failed: " + warnings.join(", "));
}
