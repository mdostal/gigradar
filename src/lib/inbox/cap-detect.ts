import { canonicalCompanyKey } from "../apply/dedupe.js";
import { currentMessageText, type InboxMessage } from "./classify.js";
import { namedRoles, senderDomain } from "./outcomes.js";

const numbers = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

export function detectApplicationCapEmail(message: InboxMessage) {
  if (message.sent) return;
  const text = currentMessageText(message).toLowerCase()
    .replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten)\b/g, word => String(numbers.indexOf(word)));
  const limit = text.match(/\b(?:maximum (?:number )?of|reached (?:the )?limit of|cannot submit more than) (\d+) applications?\b(?: allowed)?(?: (?:within|in|per) (?:a )?(\d+)[- ]days?\b)?/);
  const wait = text.match(/\bwait (\d+) (days?|months?) before (?:re-?)?applying\b/);
  if (!limit && !wait) return;
  const maxApplications = Number(limit?.[1]) || undefined;
  const windowDays = Number(limit?.[2]) || undefined;
  const cooldownDays = wait ? Number(wait[1]) * (wait[2]!.startsWith("month") ? 30 : 1) : undefined;
  if ((windowDays ?? 0) > 3650 || (cooldownDays ?? 0) > 3650 || (maxApplications ?? 0) > 10000) return;
  return { maxApplications, windowDays, cooldownDays };
}

export function capEmployer(message: InboxMessage) {
  const companies = new Set(namedRoles(message).map(r => r.company).filter(Boolean));
  if (companies.size) return companies.size === 1 ? [...companies][0] : undefined;
  const domain = senderDomain(message.sender);
  if (!domain) return;
  const display = message.sender.match(/^\s*"?([^"<]+?)"?\s*</)?.[1]
    ?.replace(/\s+via\s+.+$/i, "").replace(/\s+(?:recruiting|careers|talent acquisition|hiring|recruitment)(?: team)?$/i, "").trim();
  const shared = /(?:^|\.)(?:ashbyhq|greenhouse|greenhouse-mail|lever|workday|myworkday|smartrecruiters|gmail|outlook|yahoo)\./i.test(domain);
  if (display && shared && !/^(?:no.?reply|ashby|greenhouse|lever|workday|recruiting|careers|hiring|talent acquisition|recruitment)(?: team)?$/i.test(display)
      && canonicalCompanyKey(display)) return display;
  if (!shared) return domain.replace(/\.(?:co|com)\.[a-z]{2}$/, ".tld").split(".").at(-2);
}
