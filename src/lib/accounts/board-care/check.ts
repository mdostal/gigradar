// Board care check (#661): one pass over one site. Pure: the caller passes
// what was read (the editor, the public page as a client sees it, the
// session, the inbox) and the facts the owner confirmed in config; the
// check returns a status per area, the fixes with their exact text and
// mode, the owner-only tasks, and the differences from similar members.
// An area nothing was read for is "unknown", never "ok".
import type { ProfileFinding } from "../profile-audit-rules.js";
import type { ProfileFields } from "../profile-snapshot.js";
import { planFixes, type FixPolicy, type PlannedFix, type ProposedFix } from "./fixes.js";
import { ownerTask, ownerTaskKind, type OwnerTask, type OwnerTaskKind } from "./owner-queue.js";
import { comparePeers, peerMetrics, type PeerDifference, type PeerMetrics } from "./peers.js";

export const CARE_AREAS = [
  "signed-in", "published", "location", "resume", "availability", "roles", "setup", "images", "features", "inbox",
] as const;
export type CareArea = typeof CARE_AREAS[number];

export interface SiteObservations {
  /** null or missing: the session was not checked. */
  signedIn?: boolean | null;
  /** The saved profile as the editor shows it. */
  editor?: ProfileFields;
  /** The public page read as a client sees it: not reachable means clients cannot see the profile. */
  public?: { reachable: boolean; fields?: ProfileFields; url?: string };
  /** The resume file on the board; null when the board has none on file. */
  resume?: { title: string; uploadedAt?: string } | null;
  inbox?: { unread: number; url?: string };
  matches?: { open: number; url?: string };
  /** Features or programs the board added that the profile does not use yet. */
  newFeatures?: { title: string; url?: string; paid?: boolean }[];
  /** Profile audit findings for this account (roles, dates). */
  auditFindings?: ProfileFinding[];
  /** Similar members the board itself shows, reduced to numbers. */
  peers?: PeerMetrics[];
  /** Owner-only work the reader found, beyond what setup steps imply. */
  ownerTasks?: { kind: OwnerTaskKind; title: string; minutes?: number; why?: string; url?: string }[];
}

export interface CurrentResume {
  label: string;
  /** The file name as uploaded. */
  file?: string;
  uploadedAt?: string;
}

export interface OwnerFacts {
  location?: string;
  availability?: string;
  /** The owner's current resumes. */
  currentResumes: CurrentResume[];
  /** Titles of resume versions the owner retired. */
  retiredResumes: string[];
}

export interface AreaResult {
  area: CareArea;
  status: "ok" | "finding" | "unknown";
  notes: string[];
}

export interface SiteCheck {
  accountId: string;
  checkedAt: string;
  areas: AreaResult[];
  fixes: PlannedFix[];
  ownerTasks: OwnerTask[];
  peerDifferences: PeerDifference[];
  /** How many fixes were left out because they need a paid plan and the owner said free only (never named). */
  suppressed: number;
}

const key = (text: string) => text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? "";
const sameText = (a: string, b: string) => {
  const [x, y] = [key(a), key(b)];
  return x === y || ` ${x} `.includes(` ${y} `) || ` ${y} `.includes(` ${x} `);
};
const fileKey = (title: string) => key(title.replace(/\.(pdf|docx?|rtf|txt)$/i, ""));

/** Editor fields that must also be on the public page once saved. */
const PUBLISHED_FIELDS = ["headline", "summary", "location", "availability", "rate", "titles", "skills", "employment", "imageCount", "offer"] as const;

function shown(value: unknown): boolean {
  return value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0);
}

/** Order and spacing do not make two values differ. */
function comparable(value: unknown): string {
  if (typeof value === "string") return key(value);
  if (Array.isArray(value)) return JSON.stringify(value.map(comparable).sort());
  if (typeof value === "object" && value !== null) {
    return JSON.stringify(Object.entries(value).filter(([, v]) => shown(v)).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, comparable(v)]));
  }
  return JSON.stringify(value);
}

export function checkSite(input: {
  accountId: string;
  checkedAt: string;
  observed: SiteObservations;
  facts: OwnerFacts;
  policy: FixPolicy;
  editUrl?: string;
}): SiteCheck {
  const { accountId, observed: o, facts, editUrl } = input;
  const areas = new Map<CareArea, AreaResult>(CARE_AREAS.map((area) => [area, { area, status: "unknown", notes: [] }]));
  const fixes: ProposedFix[] = [];
  const tasks: OwnerTask[] = [];
  const ok = (area: CareArea) => { const a = areas.get(area)!; if (a.status === "unknown") a.status = "ok"; };
  const find = (area: CareArea, note: string) => { const a = areas.get(area)!; a.status = "finding"; a.notes.push(note); };
  const editor = o.editor;

  // Signed in.
  if (o.signedIn === true) ok("signed-in");
  else if (o.signedIn === false) {
    find("signed-in", "Signed out.");
    tasks.push(ownerTask(accountId, "sign-in", "Sign in again", { url: editUrl }));
  }

  // Published and visible to clients, read from the public page.
  if (o.public) {
    const pub = o.public.fields;
    const url = o.public.url;
    if (!o.public.reachable) find("published", "The public page did not load for a client: the profile is not visible.");
    if (editor?.published === false || pub?.published === false) find("published", "The profile is not published.");
    const visibility = pub?.visibility ?? editor?.visibility;
    if (visibility === "hidden" || visibility === "private") find("published", `The profile is set to ${visibility}.`);
    if (o.public.reachable && pub && editor) {
      // A field the public page does not show at all is not compared: many boards never show rate or images.
      for (const field of PUBLISHED_FIELDS) {
        if (!shown(editor[field]) || !shown(pub[field])) continue;
        if (comparable(editor[field]) !== comparable(pub[field])) {
          find("published", `A saved edit to ${field} is not on the public page.`);
        }
      }
    }
    if (areas.get("published")!.status === "finding") {
      fixes.push({ area: "published", kind: "publish", text: "Publish the profile so the saved version is the one clients see.",
        why: "Clients see the public page, not the editor.", url: editUrl ?? url, confirmed: false });
    } else if (o.public.reachable) ok("published");
  }

  // Location and availability against what the owner confirmed.
  for (const [area, field, fact] of [["location", "location", facts.location], ["availability", "availability", facts.availability]] as const) {
    if (!editor || !fact) continue;
    const value = editor[field];
    if (value && sameText(value, fact)) { ok(area); continue; }
    find(area, value ? `Shows "${value}"; confirmed: "${fact}".` : `Not set; confirmed: "${fact}".`);
    fixes.push({ area, kind: "fact", field, text: fact, why: `Matches the ${field} in your settings.`, url: editUrl, confirmed: true });
  }

  // Resume on file: a retired or unknown version is a fix-now item.
  if (o.resume === null) {
    find("resume", "No resume on file.");
    const current = facts.currentResumes[0];
    if (current) fixes.push({ area: "resume", kind: "fact", field: "resume", text: `Upload "${current.label}".`,
      why: "Boards rank profiles with a resume higher.", url: editUrl, confirmed: facts.currentResumes.length === 1 });
  } else if (o.resume) {
    // Boards show the title (often the file name) and sometimes the upload date: match the label or the file name.
    const title = fileKey(o.resume.title);
    const isCurrent = facts.currentResumes.some((r) => fileKey(r.label) === title || (r.file !== undefined && fileKey(r.file) === title));
    const isRetired = facts.retiredResumes.some((r) => fileKey(r) === title);
    if (isCurrent && !isRetired) ok("resume");
    else {
      const suggested = facts.currentResumes.length ? ` with ${facts.currentResumes.map((r) => `"${r.label}"`).join(" or ")}` : "";
      const newest = facts.currentResumes.map((r) => r.uploadedAt?.slice(0, 10)).filter((d): d is string => Boolean(d)).sort().at(-1);
      const older = o.resume.uploadedAt && newest && o.resume.uploadedAt.slice(0, 10) < newest ? " (before your current resume)" : "";
      find("resume", `${isRetired ? "A retired" : "An unknown"} resume is on file: "${o.resume.title}"${o.resume.uploadedAt ? `, uploaded ${o.resume.uploadedAt}${older}` : ""}.`);
      fixes.push({ area: "resume", kind: "deletion", field: "resume", text: `Replace "${o.resume.title}"${suggested}.`,
        why: "The board sends clients the file on record.", url: editUrl, confirmed: false });
    }
  }

  // Current and ended roles: the profile audit compares them with the career tree.
  if (o.auditFindings) {
    const roles = o.auditFindings.filter((f) => f.field === "employment");
    if (!roles.length && editor?.employment) ok("roles");
    for (const f of roles) {
      const entry = f.observed.value as { employer?: string; title?: string };
      const name = [entry.title, entry.employer].filter(Boolean).join(" at ");
      if (f.kind === "stale") {
        const end = (f.expected?.value as { end: string | null }[] | undefined)?.find((d) => d.end)?.end;
        find("roles", `${name} is shown as current but has ended.`);
        if (end) fixes.push({ area: "roles", kind: "fact", field: "employment", text: `Set the end date of ${name} to ${end}.`,
          why: "Your career record has this role ending.", url: editUrl, confirmed: true });
      } else {
        find("roles", `${name}: ${f.kind} against your career record.`);
        fixes.push({ area: "roles", kind: "claim", field: "employment", text: f.guidance ?? `Review ${name} against your career record.`,
          why: "The role differs from your career record.", url: editUrl, confirmed: false });
      }
    }
  }

  // Setup steps the board still lists; owner-only ones go to the owner queue.
  if (editor) {
    const steps = editor.completenessHints ?? [];
    if (!steps.length) ok("setup");
    for (const step of steps) {
      find("setup", `Setup step open: ${step}.`);
      const kind = ownerTaskKind(step);
      if (kind) tasks.push(ownerTask(accountId, kind, step, { url: editUrl, source: "setup" }));
    }
  }

  // Images.
  if (editor && (editor.imageCount !== undefined || editor.coverImage !== undefined)) {
    if (editor.imageCount === 0) find("images", "No images on the profile.");
    if (editor.coverImage === false) find("images", "No cover image.");
    ok("images");
  }

  // New board features the profile does not use yet.
  if (o.newFeatures) {
    ok("features");
    for (const feature of o.newFeatures) {
      find("features", `New on the board: ${feature.title}${feature.paid ? " (paid)" : ""}.`);
      fixes.push({ area: "features", kind: "join", text: `Start using ${feature.title}.`, why: "The board added it and clients may see it.",
        url: feature.url, confirmed: false, paid: feature.paid });
    }
  }

  // Inbox and matches: read, never answered here.
  if (o.inbox || o.matches) {
    ok("inbox");
    if (o.inbox && o.inbox.unread > 0) find("inbox", `${o.inbox.unread} unread message${o.inbox.unread === 1 ? "" : "s"}.`);
    if (o.matches && o.matches.open > 0) find("inbox", `${o.matches.open} open match${o.matches.open === 1 ? "" : "es"}.`);
  }

  for (const t of o.ownerTasks ?? []) tasks.push(ownerTask(accountId, t.kind, t.title, { minutes: t.minutes, why: t.why, url: t.url }));

  const { planned, suppressed } = planFixes(accountId, fixes, input.policy);
  // A paid feature under free only is not an action; drop its note too.
  if (suppressed) {
    const features = areas.get("features")!;
    features.notes = features.notes.filter((n) => !n.endsWith("(paid)."));
    if (!features.notes.length) features.status = "ok";
  }
  return {
    accountId,
    checkedAt: input.checkedAt,
    areas: [...areas.values()],
    fixes: planned,
    ownerTasks: [...new Map(tasks.map((t) => [t.id, t])).values()],
    peerDifferences: editor && o.peers ? comparePeers(peerMetrics(editor), o.peers) : [],
    suppressed,
  };
}
