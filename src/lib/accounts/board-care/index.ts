// Board care (#661): a staggered weekly check of every account, on by
// default. The rota gives each account in the registry a weekday; each
// care day a few sites are checked (`checkSite()`), the plain facts the
// owner confirmed are fixed under the owner's policy, and the rest waits
// for the owner. Like the rest of `src/lib/accounts/`, nothing here signs
// in, edits a profile or sends a message: whoever reads the site (an agent
// in a signed-in browser, or the stored snapshots) records the check, and
// whoever applies a fix marks it applied.
//
// Nothing here serializes the config it is given; the MCP tools pass the
// raw config (never a resolved secret). `readBoardCare()` writes nothing; `refreshBoardCareRota()` stores new accounts' days and
// `recordBoardCareCheck()` stores a check.
import { localDayStartMs, previousDay } from "../../daily/settings.js";
import {
  latestCareChecks, lastCareChecks, listCareItems, readRotaAssignments, recordCareCheck, saveRotaAssignments, type CareItem,
} from "../../store/board-care.js";
import type { DbOption } from "../../store/gigs.js";
import { listWatchCaptures } from "../../store/platform-watch.js";
import { latestProfileViews } from "../../store/profile-snapshots.js";
import { auditProfiles } from "../profile-audit.js";
import { parseAccounts } from "../registry.js";
import { boardCareBrief, type BoardCareBrief } from "./brief.js";
import { checkSite, type OwnerFacts, type SiteCheck, type SiteObservations } from "./check.js";
import { careFixPolicy, fixMode, type FixPolicy } from "./fixes.js";
import { careSettings, dueToday, localDate, planRota, type CareSettings, type DueToday, type Rota } from "./rota.js";

export * from "./rota.js";
export type { BoardCareBrief } from "./brief.js";
export type { SiteCheck, SiteObservations, OwnerFacts } from "./check.js";

export interface BoardCareOptions extends DbOption {
  now?: Date;
}

function timeZoneOf(raw: Record<string, unknown>): string {
  const profile = typeof raw.profile === "object" && raw.profile !== null ? raw.profile as Record<string, unknown> : {};
  const zone = typeof profile.timezone === "string" ? profile.timezone : "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

function plan(raw: Record<string, unknown>, opts: BoardCareOptions) {
  const now = opts.now ?? new Date();
  const settings = careSettings(raw.boardCare);
  const accountIds = parseAccounts(raw).accounts.map((a) => a.id);
  const rota = planRota({ accountIds, settings, stored: readRotaAssignments(opts), now });
  const lastChecked = lastCareChecks(opts);
  const timeZone = timeZoneOf(raw);
  return { now, settings, rota, lastChecked, timeZone, due: dueToday({ now, timeZone, settings, assignments: rota.assignments, lastChecked }) };
}

/**
 * Items read under the current settings: a stored mode follows a policy
 * change, paid fixes vanish under free only, and an open or approved
 * fact fix whose fact the owner has since changed is dropped (the next
 * check raises the new one).
 */
function currentItems(items: CareItem[], policy: FixPolicy, facts: OwnerFacts): CareItem[] {
  return items.flatMap((i): CareItem[] => {
    if (i.kind !== "fix") return [i];
    if (i.item.paid && policy.freeOnly) return [];
    const field = i.item.field;
    if ((i.status === "open" || i.status === "approved") && i.item.kind === "fact" && (field === "location" || field === "availability") && i.item.text !== facts[field]) return [];
    return [{ ...i, item: { ...i.item, mode: fixMode(i.item, policy) } }];
  });
}

export interface BoardCareView {
  settings: CareSettings;
  rota: Rota;
  today: DueToday;
  brief: BoardCareBrief;
  latest: SiteCheck[];
}

/** The rota, today's sites and the brief section. Writes nothing; undefined when board care is off. */
export function readBoardCare(raw: Record<string, unknown>, opts: BoardCareOptions = {}): BoardCareView | undefined {
  const p = plan(raw, opts);
  if (!p.settings.enabled) return undefined;
  const policy = careFixPolicy(raw.boardCare);
  const since = new Date(localDayStartMs(previousDay(localDate(p.now, p.timeZone)), p.timeZone)).toISOString();
  return {
    settings: p.settings,
    rota: p.rota,
    today: p.due,
    brief: boardCareBrief({ now: p.now, since, rota: p.rota, due: p.due, lastChecked: p.lastChecked, items: currentItems(listCareItems({}, opts), policy, ownerFacts(raw)) }),
    latest: latestCareChecks(opts),
  };
}

/** Stores the day of every account the rota placed for the first time (or moved). Returns the ids stored. */
export function refreshBoardCareRota(raw: Record<string, unknown>, opts: BoardCareOptions = {}): string[] {
  const p = plan(raw, opts);
  if (!p.settings.enabled) return [];
  const stored = readRotaAssignments(opts);
  const changed = p.rota.assignments.filter((a) => stored.get(a.accountId)?.day !== a.day);
  saveRotaAssignments(changed, opts);
  return changed.map((a) => a.accountId);
}

/** Words that mark a board feature as paid, for a feature the reader did not flag either way. */
export const PAID = /\b(premium|pro plan|plus plan|pro membership|upgrade|paid|subscription|subscribe|membership|members[- ]only|boost(?:s|ed)?|promoted (?:listing|profile)|featured (?:listing|profile)|sponsored|connects|bid credits)\b/i;
const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The facts the owner confirmed: `boardCare.facts` first, then the home base city and the stored resumes. */
export function ownerFacts(raw: Record<string, unknown>): OwnerFacts {
  const care = typeof raw.boardCare === "object" && raw.boardCare !== null ? raw.boardCare as Record<string, unknown> : {};
  const facts = typeof care.facts === "object" && care.facts !== null ? care.facts as Record<string, unknown> : {};
  const profile = typeof raw.profile === "object" && raw.profile !== null ? raw.profile as { homeBase?: { city?: unknown } } : {};
  const apply = typeof raw.applyProfile === "object" && raw.applyProfile !== null ? raw.applyProfile as { resumes?: unknown } : {};
  const strings = (v: unknown) => Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
  const city = typeof profile.homeBase?.city === "string" ? profile.homeBase.city : undefined;
  return {
    location: typeof facts.location === "string" ? facts.location : city,
    ...(typeof facts.availability === "string" ? { availability: facts.availability } : {}),
    // Only the file's base name is kept, for matching the title a board shows; never the path.
    currentResumes: Array.isArray(apply.resumes)
      ? apply.resumes.flatMap((r) => {
        if (typeof r !== "object" || r === null) return [];
        const { label, path, uploadedAt } = r as { label?: unknown; path?: unknown; uploadedAt?: unknown };
        if (typeof label !== "string") return [];
        const file = typeof path === "string" ? path.split(/[\\/]/).at(-1) : undefined;
        return [{ label, ...(file ? { file } : {}), ...(typeof uploadedAt === "string" ? { uploadedAt } : {}) }];
      })
      : [],
    retiredResumes: strings(care.retiredResumes),
  };
}

/**
 * What the store already knows about a site: the latest editor and public
 * (or client) snapshots, its profile audit findings, and what the platform
 * watch saw added since the last check.
 */
export async function storedObservations(raw: Record<string, unknown>, accountId: string, opts: BoardCareOptions = {}): Promise<SiteObservations> {
  const account = parseAccounts(raw).accounts.find((a) => a.id === accountId);
  if (!account) throw new Error(`no account with id "${accountId}"`);
  const views = latestProfileViews(account.id, account.platform, opts);
  const editor = views.find((v) => v.view === "editor") ?? views.find((v) => v.view === "preview");
  const pub = views.find((v) => v.view === "public") ?? views.find((v) => v.view === "client");
  const since = lastCareChecks(opts).get(accountId) ?? "";
  const added = listWatchCaptures(account, -1, opts)
    .filter((c) => c.takenAt > since)
    .flatMap((c) => c.changes.filter((ch) => !ch.previous && ch.item.kind !== "notification").map((ch) => ({ item: ch.item, url: ch.item.url ?? c.url })));
  const joined = new Set((account.programs ?? []).map((p) => normalize(p.name)));
  // Only the findings are used: no model call for wording nobody reads (#751).
  const audit = await auditProfiles({ ...opts, raw, wording: false });
  const observed: SiteObservations = {
    auditFindings: audit.findings.filter(({ observed }) => "accountId" in observed.source && observed.source.accountId === accountId),
  };
  if (editor) {
    observed.editor = editor.fields;
    if (editor.fields.resumeFile) observed.resume = editor.fields.resumeFile;
  }
  if (pub) observed.public = { reachable: true, fields: pub.fields, ...(pub.url ? { url: pub.url } : {}) };
  const features = [...new Map(added
    .filter(({ item }) => !joined.has(normalize(item.title)))
    .map(({ item, url }) => [normalize(item.title), {
      title: item.title, url,
      paid: PAID.test([item.title, item.terms ?? ""].join(" ")),
    }])).values()];
  if (features.length) observed.newFeatures = features;
  return observed;
}

/**
 * Checks one site and stores the result. `observed` (what the caller read
 * just now) wins over what the store knows, area by area.
 */
export async function recordBoardCareCheck(raw: Record<string, unknown>, accountId: string, observed: SiteObservations = {}, opts: BoardCareOptions = {}): Promise<SiteCheck> {
  const now = opts.now ?? new Date();
  const account = parseAccounts(raw).accounts.find((a) => a.id === accountId);
  if (!account) throw new Error(`no account with id "${accountId}"`);
  const stored = await storedObservations(raw, accountId, opts);
  const merged: SiteObservations = { ...stored, ...observed };
  // A feature the reader did not flag counts as paid when it is named like a paid one.
  if (merged.newFeatures) merged.newFeatures = merged.newFeatures.map((f) => ({ ...f, paid: f.paid ?? PAID.test(f.title) }));
  const check = checkSite({
    accountId,
    checkedAt: now.toISOString(),
    observed: merged,
    facts: ownerFacts(raw),
    policy: careFixPolicy(raw.boardCare),
    editUrl: account.editUrl ?? account.profileUrl,
  });
  recordCareCheck(check, opts);
  return check;
}
