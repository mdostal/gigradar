import type { Config, EngagementType, Gig, SourceConfig } from "../types.js";
import { parseLaddersPay } from "./ladders-parse.js";
import type { BoardPreferencesRaw, BoardSettingRow } from "./match-board.js";

/**
 * The per-board setup check for aggregator boards with their own resume
 * matching (PANT-1961, see match-board.ts). Pure: it compares what the
 * board's preferences page shows, and the scores on its matches page, with
 * the user's config, and lists the exact settings to change on the board.
 *
 * Three kinds of finding:
 *
 * - **resume**: no resume stored on the board;
 * - **preferences** that differ from the config: target roles, pay floor,
 *   work mode, seniority, schedule, location;
 * - **scores** that look unconfigured: none shown, all the same, mostly
 *   low, or matches dominated by entry-level titles.
 *
 * What the board should hold is derived from the config (`expectedBoardPreferences`):
 * roles from `profile.roles`; the pay floor from `applicationTerms` (else
 * the lowest engagement-profile `minRate`); work mode from the groups'
 * `remoteOnly`; schedule from the engagement types; seniority from the
 * role titles; location from `profile.homeBase.city` when not remote-only.
 * Any of them can be set outright in the source's `settings.expect`
 * (`{ roles, payFloor: { amount, unit }, workModes, seniority, schedules, locations }`),
 * which wins over the derivation.
 */

export type BoardSettingArea = "resume" | "roles" | "pay" | "work-mode" | "seniority" | "schedule" | "location" | "scores";

export interface BoardSetupFinding {
  area: BoardSettingArea;
  /** The board's own label for the setting when the page showed one, else a generic name. */
  setting: string;
  /** What is wrong, in one line. */
  problem: string;
  /** The exact change to make on the board. */
  change: string;
}

export interface BoardSetupReport {
  sourceId: string;
  label: string;
  /** Where to make the changes. */
  preferencesUrl?: string;
  ok: boolean;
  findings: BoardSetupFinding[];
}

export type WorkMode = "remote" | "hybrid" | "onsite";
export type Seniority = "entry" | "mid" | "senior" | "staff" | "director" | "executive";
export type Schedule = "full-time" | "part-time" | "contract" | "internship" | "temporary";

export interface BoardPreferenceExpectations {
  roles: string[];
  payFloor?: { amount: number; unit: "hour" | "year" };
  workModes: WorkMode[];
  seniority: Seniority[];
  schedules: Schedule[];
  locations: string[];
}

/** The parts of Config the check reads. A raw (unresolved) config document fits: no secret is read. */
export type BoardSetupConfig = Partial<Pick<Config, "profile" | "groups" | "applicationTerms" | "applyProfile">>;

const SENIORITY_ORDER: Seniority[] = ["entry", "mid", "senior", "staff", "director", "executive"];

function seniorityOf(text: string): Seniority | undefined {
  const t = text.toLowerCase();
  if (/\b(?:chief|c[a-z]o|vp|vice president|svp|evp|founder|partner|executive|c-level|c-suite)\b/.test(t)) return "executive";
  if (/\b(?:director|head of|head)\b/.test(t)) return "director";
  if (/\b(?:principal|staff|lead|architect|distinguished|fellow|manager)\b/.test(t)) return "staff";
  if (/\b(?:senior|sr\.?|experienced|expert|advisor|consultant)\b/.test(t)) return "senior";
  if (/\b(?:mid|intermediate|mid-level|associate)\b/.test(t)) return "mid";
  if (/\b(?:entry|junior|jr\.?|graduate|intern|internship|trainee|beginner|student)\b/.test(t)) return "entry";
  return undefined;
}

function workModeOf(text: string): WorkMode | undefined {
  const t = text.toLowerCase();
  if (/\bhybrid\b/.test(t)) return "hybrid";
  if (/\b(?:on-?site|in[- ]office|in[- ]person|office)\b/.test(t)) return "onsite";
  if (/\b(?:remote|anywhere|work from home|wfh|distributed)\b/.test(t)) return "remote";
  return undefined;
}

function scheduleOf(text: string): Schedule | undefined {
  const t = text.toLowerCase();
  if (/\bintern(?:ship)?\b/.test(t)) return "internship";
  if (/\b(?:temporary|temp|seasonal)\b/.test(t)) return "temporary";
  if (/\bpart[- ]?time\b|\bfractional\b/.test(t)) return "part-time";
  if (/\b(?:contract|contractor|freelance|consulting|1099|c2c|contract[- ]to[- ]hire)\b/.test(t)) return "contract";
  if (/\bfull[- ]?time\b|\bpermanent\b|\bemployee\b/.test(t)) return "full-time";
  return undefined;
}

const SCHEDULES_FOR: Record<EngagementType, Schedule[]> = {
  "full-time": ["full-time"],
  contract: ["contract"],
  fractional: ["part-time", "contract"],
  "contract-to-hire": ["contract"],
};

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value as string[] : undefined;
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

/** What the board's preferences should say, from the config and the source's `settings.expect`. */
export function expectedBoardPreferences(config: BoardSetupConfig, sourceCfg?: SourceConfig): BoardPreferenceExpectations {
  const expect = (sourceCfg?.settings?.expect ?? {}) as Record<string, unknown>;
  const roles = stringArray(expect.roles) ?? config.profile?.roles ?? [];
  const groups = config.groups ?? [];
  const profiles = groups.flatMap((group) => group.needs?.engagementProfiles ?? []);

  let payFloor: BoardPreferenceExpectations["payFloor"];
  const explicitFloor = expect.payFloor as { amount?: unknown; unit?: unknown } | undefined;
  if (explicitFloor && typeof explicitFloor.amount === "number" && (explicitFloor.unit === "hour" || explicitFloor.unit === "year")) {
    payFloor = { amount: explicitFloor.amount, unit: explicitFloor.unit };
  } else {
    // Boards filter on one salary floor; a salaried line of work is what they mostly list.
    const annual = config.applicationTerms?.annualFloor
      ?? Math.min(...profiles.filter((p) => p.rateUnit === "year").map((p) => p.minRate));
    const hourly = config.applicationTerms?.hourlyFloor
      ?? Math.min(...profiles.filter((p) => p.rateUnit === "hour").map((p) => p.minRate));
    if (Number.isFinite(annual) && annual > 0) payFloor = { amount: annual, unit: "year" };
    else if (Number.isFinite(hourly) && hourly > 0) payFloor = { amount: hourly, unit: "hour" };
  }

  const workModes = (stringArray(expect.workModes)?.map(workModeOf).filter((m): m is WorkMode => m !== undefined))
    ?? (groups.length > 0 && groups.every((group) => group.needs?.remoteOnly) ? ["remote"] : []);

  const seniority = stringArray(expect.seniority)?.map(seniorityOf).filter((s): s is Seniority => s !== undefined)
    ?? unique(roles.map(seniorityOf).filter((s): s is Seniority => s !== undefined));

  const schedules = stringArray(expect.schedules)?.map(scheduleOf).filter((s): s is Schedule => s !== undefined)
    ?? unique(profiles.flatMap((p) => p.types.flatMap((type) => SCHEDULES_FOR[type] ?? [])));

  const remoteOnly = workModes.length === 1 && workModes[0] === "remote";
  const locations = stringArray(expect.locations)
    ?? (remoteOnly ? [] : config.profile?.homeBase?.city ? [config.profile.homeBase.city] : []);

  return { roles, ...(payFloor && { payFloor }), workModes: unique(workModes), seniority: unique(seniority), schedules: unique(schedules), locations };
}

// ---------------------------------------------------------------------------
// Reading the board's settings

const AREA_OF_FIELD: [BoardSettingArea, RegExp][] = [
  ["pay", /\b(?:salary|pay|compensation|rate|minimum|wage|income)\b/i],
  ["work-mode", /\b(?:remote|work ?mode|workplace|location type|on-?site|work arrangement|work model|work style|work type)\b/i],
  ["seniority", /\b(?:seniority|experience level|career level|level|experience)\b/i],
  ["schedule", /\b(?:schedule|job type|employment type|contract type|commitment|availability|hours)\b/i],
  ["location", /\b(?:location|countr(?:y|ies)|cit(?:y|ies)|region|where|time ?zone)\b/i],
  ["roles", /\b(?:roles?|titles?|positions?|job function|function|occupation|looking for|desired job|target)\b/i],
];

function areaOfField(field: string): BoardSettingArea | undefined {
  return AREA_OF_FIELD.find(([, re]) => re.test(field))?.[0];
}

function rowsFor(prefs: BoardPreferencesRaw, area: BoardSettingArea): BoardSettingRow[] {
  return prefs.settings.filter((row) => areaOfField(row.field) === area);
}

function labelFor(rows: BoardSettingRow[], fallback: string): string {
  return rows[0]?.field ?? fallback;
}

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^a-z0-9+#]+/).filter((w) => w.length > 1 && !["of", "and", "the", "for", "an"].includes(w)));
}

/** Two role titles match when one's words are all in the other ("CTO" vs "Fractional CTO"). */
function sameRole(a: string, b: string): boolean {
  const wa = words(a);
  const wb = words(b);
  if (wa.size === 0 || wb.size === 0) return false;
  const [small, large] = wa.size <= wb.size ? [wa, wb] : [wb, wa];
  return [...small].every((w) => large.has(w));
}

function money(amount: number, unit: "hour" | "year" | "month"): string {
  return unit === "hour" ? `$${amount}/hr` : unit === "month" ? `$${amount.toLocaleString("en-US")}/month` : `$${amount.toLocaleString("en-US")}/year`;
}

function list(items: string[]): string {
  return items.map((item) => `"${item}"`).join(", ");
}

const NO_RESUME = /\b(?:no (?:resume|cv)|(?:upload|add|attach) (?:a |your )?(?:resume|cv)|(?:resume|cv) (?:missing|required|not (?:uploaded|added)))\b/i;

/** Compares the board's preferences page with the config. */
export function checkBoardPreferences(prefs: BoardPreferencesRaw, expected: BoardPreferenceExpectations, resumeHint?: string): BoardSetupFinding[] {
  const findings: BoardSetupFinding[] = [];

  const resumeMissing = !prefs.resumeFile && (prefs.resumeText === null || NO_RESUME.test(prefs.resumeText));
  if (resumeMissing) {
    findings.push({
      area: "resume",
      setting: "Resume",
      problem: "no resume is stored on the board, so its match scores are not based on your experience",
      change: `Upload your resume${resumeHint ? ` (${resumeHint})` : ""} on the board's profile/preferences page.`,
    });
  }

  const roleRows = rowsFor(prefs, "roles");
  const boardRoles = roleRows.map((row) => row.value);
  if (expected.roles.length > 0) {
    const missing = expected.roles.filter((role) => !boardRoles.some((value) => sameRole(role, value)));
    const extra = boardRoles.filter((value) => !expected.roles.some((role) => sameRole(role, value)));
    if (boardRoles.length === 0) {
      findings.push({ area: "roles", setting: "Target roles", problem: "no target roles are set", change: `Add the roles ${list(expected.roles)}.` });
    } else if (missing.length > 0 || extra.length > 0) {
      const parts = [missing.length > 0 && `add ${list(missing)}`, extra.length > 0 && `remove ${list(extra)}`].filter(Boolean);
      findings.push({
        area: "roles",
        setting: labelFor(roleRows, "Target roles"),
        problem: `the board's roles (${list(boardRoles)}) differ from your config's (${list(expected.roles)})`,
        change: `${(parts.join("; ") as string).replace(/^./, (c) => c.toUpperCase())}.`,
      });
    }
  }

  const payRows = rowsFor(prefs, "pay");
  if (expected.payFloor) {
    const want = expected.payFloor;
    const shown = payRows.map((row) => parseLaddersPay(row.value) ?? (/^\$?\s?[\d,.]+\s?[kK]?$/.test(row.value.trim()) ? parseLaddersPay(`$${row.value.replace(/^\$/, "")}${want.unit === "hour" ? "/hr" : ""}`) : undefined))
      .find((rate) => rate !== undefined);
    if (!shown) {
      findings.push({ area: "pay", setting: labelFor(payRows, "Minimum pay"), problem: "no minimum pay is set", change: `Set the minimum pay to ${money(want.amount, want.unit)}.` });
    } else {
      const shownAmount = shown.min ?? 0;
      const comparable = shown.unit === want.unit;
      if (!comparable || Math.abs(shownAmount - want.amount) > want.amount * 0.1) {
        findings.push({
          area: "pay",
          setting: labelFor(payRows, "Minimum pay"),
          problem: `the board's minimum pay is ${money(shownAmount, shown.unit)}, your config's floor is ${money(want.amount, want.unit)}`,
          change: `Set the minimum pay to ${money(want.amount, want.unit)}.`,
        });
      }
    }
  }

  const modeRows = rowsFor(prefs, "work-mode");
  if (expected.workModes.length > 0) {
    const boardModes = unique(modeRows.map((row) => workModeOf(row.value)).filter((m): m is WorkMode => m !== undefined));
    const missing = expected.workModes.filter((mode) => !boardModes.includes(mode));
    const extra = boardModes.filter((mode) => !expected.workModes.includes(mode));
    if (missing.length > 0 || extra.length > 0) {
      findings.push({
        area: "work-mode",
        setting: labelFor(modeRows, "Work mode"),
        problem: boardModes.length === 0 ? "no work mode is set" : `the board allows ${list(boardModes)}, your config wants ${list(expected.workModes)}`,
        change: `Select only ${list(expected.workModes)}${extra.length > 0 ? ` (clear ${list(extra)})` : ""}.`,
      });
    }
  }

  const seniorityRows = rowsFor(prefs, "seniority");
  if (expected.seniority.length > 0) {
    const boardLevels = unique(seniorityRows.map((row) => seniorityOf(row.value)).filter((s): s is Seniority => s !== undefined));
    const lowest = Math.min(...expected.seniority.map((s) => SENIORITY_ORDER.indexOf(s)));
    const missing = expected.seniority.filter((level) => !boardLevels.includes(level));
    const tooLow = boardLevels.filter((level) => SENIORITY_ORDER.indexOf(level) < lowest);
    if (missing.length > 0 || tooLow.length > 0) {
      findings.push({
        area: "seniority",
        setting: labelFor(seniorityRows, "Seniority"),
        problem: boardLevels.length === 0 ? "no seniority level is set" : `the board's levels (${list(boardLevels)}) differ from your roles' (${list(expected.seniority)})`,
        change: [missing.length > 0 && `Select ${list(missing)}`, tooLow.length > 0 && `clear ${list(tooLow)}`].filter(Boolean).join("; ") + ".",
      });
    }
  }

  const scheduleRows = rowsFor(prefs, "schedule");
  if (expected.schedules.length > 0) {
    const boardSchedules = unique(scheduleRows.map((row) => scheduleOf(row.value)).filter((s): s is Schedule => s !== undefined));
    const missing = expected.schedules.filter((s) => !boardSchedules.includes(s));
    const extra = boardSchedules.filter((s) => !expected.schedules.includes(s));
    if (missing.length > 0 || extra.length > 0) {
      findings.push({
        area: "schedule",
        setting: labelFor(scheduleRows, "Schedule / job type"),
        problem: boardSchedules.length === 0 ? "no schedule or job type is set" : `the board's job types (${list(boardSchedules)}) differ from your engagement types (${list(expected.schedules)})`,
        change: [missing.length > 0 && `Select ${list(missing)}`, extra.length > 0 && `clear ${list(extra)}`].filter(Boolean).join("; ") + ".",
      });
    }
  }

  const locationRows = rowsFor(prefs, "location").filter((row) => workModeOf(row.value) === undefined);
  if (expected.locations.length > 0) {
    const boardLocations = locationRows.map((row) => row.value);
    const missing = expected.locations.filter((loc) => !boardLocations.some((value) => value.toLowerCase().includes(loc.toLowerCase())));
    if (missing.length > 0) {
      findings.push({
        area: "location",
        setting: labelFor(locationRows, "Location"),
        problem: boardLocations.length === 0 ? "no location is set" : `the board's locations (${list(boardLocations)}) do not include ${list(missing)}`,
        change: `Add ${list(missing)}.`,
      });
    }
  } else if (expected.workModes.length === 1 && expected.workModes[0] === "remote" && locationRows.length > 0) {
    findings.push({
      area: "location",
      setting: labelFor(locationRows, "Location"),
      problem: `the board limits matches to ${list(locationRows.map((row) => row.value))}, but your config is remote-only`,
      change: "Clear the location filter (or set it to your country / time zone only).",
    });
  }

  return findings;
}

const ENTRY_TITLE = /\b(?:intern|internship|junior|jr\.?|entry[- ]level|graduate|trainee|apprentice)\b/i;

/** Flags match scores that look like the board was never set up. `gigs` are this board's matches. */
export function checkBoardScores(gigs: Pick<Gig, "title" | "boardMatchScore">[]): BoardSetupFinding[] {
  if (gigs.length === 0) return [];
  const findings: BoardSetupFinding[] = [];
  const scores = gigs.map((gig) => gig.boardMatchScore).filter((s): s is number => typeof s === "number");
  if (scores.length === 0) {
    findings.push({
      area: "scores",
      setting: "Match scores",
      problem: `none of the ${gigs.length} matches shows a match score, which usually means the board has no resume or preferences to score against`,
      change: "Upload a resume and fill in the preferences, then reload the matches page.",
    });
  } else if (scores.length >= 3) {
    const sorted = [...scores].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    if (sorted[0] === sorted[sorted.length - 1]) {
      findings.push({
        area: "scores",
        setting: "Match scores",
        problem: `all ${scores.length} matches score ${sorted[0]}, so the board is not ranking them against your profile`,
        change: "Check the resume and preferences on the board; scores that never vary mean they are not being used.",
      });
    } else if (median < 50) {
      findings.push({
        area: "scores",
        setting: "Match scores",
        problem: `the median match score is ${median}, so the board finds few jobs that fit what it knows about you`,
        change: "Fix the resume and preference findings above; if there are none, widen the target roles.",
      });
    }
  }
  const entry = gigs.filter((gig) => ENTRY_TITLE.test(gig.title)).length;
  if (gigs.length >= 5 && entry / gigs.length >= 0.3) {
    findings.push({
      area: "scores",
      setting: "Match scores",
      problem: `${entry} of ${gigs.length} matches are entry-level titles, so the board's seniority or resume is not set`,
      change: "Set the seniority to your level and upload a resume that shows it.",
    });
  }
  return findings;
}

/** The whole check: preferences (when read) and scores (when matches were read). */
export function checkMatchBoardSetup(input: {
  sourceId: string;
  label: string;
  preferencesUrl?: string;
  config: BoardSetupConfig;
  sourceCfg?: SourceConfig;
  preferences?: BoardPreferencesRaw;
  matches?: Pick<Gig, "title" | "boardMatchScore">[];
}): BoardSetupReport {
  const resumeHint = input.config.applyProfile?.resumes?.[0]?.label || undefined;
  const findings = [
    ...(input.preferences ? checkBoardPreferences(input.preferences, expectedBoardPreferences(input.config, input.sourceCfg), resumeHint) : []),
    ...(input.matches ? checkBoardScores(input.matches) : []),
  ];
  return {
    sourceId: input.sourceId,
    label: input.label,
    ...(input.preferencesUrl && { preferencesUrl: input.preferencesUrl }),
    ok: findings.length === 0,
    findings,
  };
}

/** A report as plain lines, for the CLI, an issue message and the MCP tool. */
export function formatBoardSetupReport(report: BoardSetupReport): string {
  if (report.ok) return `${report.label}: setup looks right (resume stored, preferences match your config, scores look configured).`;
  const lines = [`${report.label}: ${report.findings.length} setting(s) to change${report.preferencesUrl ? ` at ${report.preferencesUrl}` : ""}:`];
  for (const finding of report.findings) lines.push(`- ${finding.setting}: ${finding.problem}. Change: ${finding.change}`);
  return lines.join("\n");
}
