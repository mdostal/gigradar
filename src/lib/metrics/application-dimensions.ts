import { platformForUrl } from "../apply/queue.js";
import { effectiveEngagementType } from "../matching/gate.js";
import type { ApplicationLedgerEntry, StoredGig } from "../store/index.js";
import { DEFAULT_MIN_APPLICATIONS, type AnalyticsApplication } from "./application-analytics.js";

const ATS = new Set(["greenhouse", "lever", "ashby", "workable", "smartrecruiters", "workday", "icims", "jobvite", "bamboohr"]);
const PLATFORM_LABELS: Record<string, string> = {
  "linkedin-easy-apply": "LinkedIn Easy Apply",
  ashby: "Ashby",
  lever: "Lever",
  greenhouse: "Greenhouse",
  ladders: "Ladders",
  indeed: "Indeed",
  ziprecruiter: "ZipRecruiter",
  dice: "Dice",
  glassdoor: "Glassdoor",
  builtin: "Built In",
  "builtin-signed-in": "Built In",
  wellfound: "Wellfound",
  mail: "Mail leads",
  email: "Mail leads",
  "gmail-digest": "Mail leads",
  direct: "Direct",
};
const GENERIC_CHANNELS = new Set(["", "manual", "browser", "unknown"]);

export function platformLabel(id: string): string {
  return Object.hasOwn(PLATFORM_LABELS, id) ? PLATFORM_LABELS[id]! : id;
}

function applicationPlatform(channel: string, source: string, platform?: string): string {
  if (!GENERIC_CHANNELS.has(channel)) return platformLabel(channel);
  if (platform && ATS.has(platform)) return platformLabel(platform);
  if (platform && /(^|\.)indeed\.[a-z.]+$/.test(platform)) return platformLabel("indeed");
  if (source && source !== "import" && source !== "unknown") return platformLabel(source);
  return "Unknown";
}

const SENIORITY: [label: string, pattern: RegExp][] = [
  ["Executive", /\b(?:chief|cto|ceo|cio|cpo|cfo|coo|vp|vice president)\b/i],
  ["Management", /\b(?:director|head of|manager)\b/i],
  ["Staff / Principal", /\b(?:staff|principal|distinguished|fellow)\b/i],
  ["Senior / Lead", /\b(?:senior|sr|lead)\b/i],
  ["Mid-level", /\b(?:mid[- ]level|intermediate)\b/i],
  ["Entry-level", /\b(?:junior|jr|entry[- ]level|associate|intern|graduate)\b/i],
];

const ROLE_FAMILIES: [label: string, pattern: RegExp][] = [
  ["Executive leadership", /\b(?:chief|ceo|cto|cio|cpo|cfo|cmo|coo|vp|vice[ -]president)\b/i],
  ["Architecture", /\barchitect(?:ure)?\b/i],
  ["Engineering management", /\b(?:(?:engineering|development) (?:manager|director)|(?:head|director|manager) of (?:software |platform )?engineering)\b/i],
  ["Staff / principal IC", /\b(?:staff|principal|distinguished)\b.*\b(?:engineer|developer|scientist|designer)\b/i],
  ["Consulting / fractional / contract", /\b(?:consultant|fractional|advisor|adviser|contractor|contract)\b/i],
  ["Engineering", /\b(?:engineer|developer|programmer)\b/i],
  ["Product / design", /\b(?:product manager|product owner|designer|ux|ui)\b/i],
  ["Data / analytics", /\b(?:data scientist|analyst|analytics)\b/i],
  ["Operations", /\boperations\b/i],
];

function payBand(rate: StoredGig["rate"]): string | undefined {
  const amount = rate?.max ?? rate?.min;
  if (!rate || amount === undefined || !Number.isFinite(amount) || amount <= 0) return undefined;
  const step = { hour: 50, month: 5_000, year: 50_000 }[rate.unit];
  const lower = Math.floor(amount / step) * step;
  const format = (value: number) => value >= 1000 ? `$${value / 1000}k` : `$${value}`;
  return `${format(lower)} to under ${format(lower + step)}/${rate.unit}`;
}

export function analyticsMinimum(config: Record<string, unknown>): number {
  const options = config.applicationAnalytics as { minimumApplications?: unknown } | undefined;
  const value = options?.minimumApplications;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MIN_APPLICATIONS;
}

export function withApplicationDimensions(
  applications: readonly ApplicationLedgerEntry[],
  gigs: readonly StoredGig[],
): (AnalyticsApplication & { levelId?: string | null; unleveledCause?: StoredGig["unleveledCause"] })[] {
  const gigsByKey = new Map(gigs.map((gig) => [gig.key, gig]));
  const bucket = (value?: string | null) => [value?.trim() || "Unknown"];
  return applications.map((app) => {
    const gig = gigsByKey.get(app.gigKey);
    const channel = app.channel.trim().toLowerCase();
    const platform = gig ? platformForUrl(gig.url) : undefined;
    const ats = [channel, platform].find((candidate) => candidate !== undefined && ATS.has(candidate));
    const engagement = gig && effectiveEngagementType(gig);
    const family = ROLE_FAMILIES.find(([, pattern]) => gig && pattern.test(gig.title))?.[0];
    const groups = [...new Set(gig?.matchedGroupIds ?? [])];
    return { ...app, levelId: gig?.priorityLevel, unleveledCause: gig?.unleveledCause, dimensions: {
      platform: bucket(applicationPlatform(channel, app.sourceId.trim().toLowerCase(), platform)),
      channel: bucket(channel),
      source: bucket(app.sourceId),
      ats: bucket(ats),
      resume: bucket(app.resumeUsed),
      coverLetter: bucket(app.coverLetterUsed === false ? "Without cover letter" : app.coverLetterUsed ? "With cover letter" : undefined),
      answerSet: bucket(app.answerSetUsed),
      roleGroup: groups.length ? groups : bucket(),
      roleFamily: bucket(family ?? (engagement === "fractional" || engagement === "contract" ? "Consulting / fractional / contract" : undefined)),
      seniority: bucket(SENIORITY.find(([, pattern]) => gig && pattern.test(gig.title))?.[0]),
      payBand: bucket(payBand(gig?.rate)),
      engagement: bucket(engagement),
    } };
  });
}
