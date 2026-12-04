import type { Gig } from "../types.js";
import { currentMessageBody, type InboxMessage } from "./classify.js";

/** Recruiter leads with an explicit role identity and a labeled posting link. */
export function extractInboxLead(message: InboxMessage, sourceId: string): Gig | undefined {
  const body = currentMessageBody(message);
  const identity = message.subject.match(/^(?:new (?:job|role)|job opportunity|opportunity|role):\s*(.{1,120}?)\s+(?:at|@)\s+(.{1,120})$/i);
  const link = body.match(/^\s*(?:job (?:posting|link)|apply(?: here)?|view (?:job|role))\s*:\s*(https:\/\/[^\s<>"']+)\s*$/im);
  if (!identity || !link) return undefined;

  const url = URL.parse(link[1]);
  if (!url || url.protocol !== "https:" || url.username || url.password || !url.hostname.includes(".")) return undefined;
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (/^utm_/i.test(key)) url.searchParams.delete(key);
  }

  const title = identity[1].trim();
  const company = identity[2].trim();
  if (!title || !company) return undefined;
  const remote = body.match(/^\s*(?:location|work arrangement):\s*(remote|hybrid|on[- ]?site)\s*$/im);
  return {
    sourceId,
    externalId: url.href,
    url: url.href,
    title,
    company,
    ...(remote && { remote: remote[1].toLowerCase() === "remote" }),
  };
}
