// adjacent-role-fit (PANT-4309): the read queue, the previewed reassessment of
// title-only refusals, and the career-graph experience lookup. Every gig,
// title, skill and employer here is invented.
import { expect, it } from "vitest";
import { experienceLookup } from "../../career-graph/duty-experience.js";
import { importProfileTree } from "../../career-graph/ingest.js";
import type { ProfileNode } from "../../profile-ingestion/tree.js";
import type { Config, Gig } from "../../types.js";
import { listListingsToRead, reassessTitleRefusals } from "../duty-fit-reassess.js";
import { getGig, recordScan, setStatus, updateGigPosting } from "../gigs.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const t = useTempDb("duty-fit-reassess");

const roleArea = { coreTitles: ["Platform Lead"], keywords: [], redKeywords: ["sales"] };
const needs = { freshStageOnly: false, remoteOnly: false, engagementProfiles: [
  { id: "hourly", label: "Hourly", types: ["contract", "fractional", "full-time"], minRate: 0, highRate: 999, rateUnit: "hour" },
] };
const configWith = (dutyFit?: object) => ({
  profile: { name: "Test", roles: [], skills: [], timezone: "UTC" },
  sources: [{ id: "src", enabled: true, groupIds: ["g"] }],
  groups: [{ id: "g", label: "g", needs, roleArea, ...(dutyFit && { dutyFit }) }],
}) as unknown as Config;
const KEYWORDS = configWith();
const DUTIES = configWith({ enabled: true });

const FILLER =
  " The team ships a shared developer platform used by every product group in the company." +
  " You will work closely with product and security partners, write design notes, and help plan the roadmap for the next year." +
  " The team ships a shared developer platform used by every product group in the company.";
const ON_RECORD = "5+ years of experience with Kubernetes, Terraform and Postgres. Experience with Go." + FILLER;
const NOT_ON_RECORD = "8+ years of experience with Scala, Spark and Hadoop. Experience with Airflow." + FILLER;

/** Stores gigs judged by keyword tiering, as before duty fit was turned on. */
function addGig(id: string, gig: Partial<Gig> = {}) {
  recordScan([{ sourceId: "src", isFullScan: false, gigs: [{
    sourceId: "src", externalId: id, title: `Sales Engineer ${id}`, url: `https://example.test/${id}`, rate: { unit: "hour", min: 120 }, ...gig,
  }] }], { db: t.db(), now: at(0), config: KEYWORDS } as never);
  return `src:${id}`;
}
const g = (key: string) => getGig(key, { db: t.db() })!;

const record = {
  check: (requirement: string) => ["kubernetes", "terraform", "postgres", "go"].includes(requirement.toLowerCase())
    ? { requirement, status: "on-record" as const }
    : { requirement, status: "not-on-record" as const },
};

function storeRed(key: string) {
  t.db().prepare("UPDATE gigs SET tier='red', matched_group_tiers=? WHERE key=?").run(JSON.stringify({ g: "red" }), key);
}

it("previews, then applies, the reassessment of title-only refusals; nothing is written by the preview (AC7)", () => {
  const misleading = addGig("misleading", { description: ON_RECORD });
  const attractive = addGig("attractive", { description: NOT_ON_RECORD });
  const unread = addGig("unread");
  const applied = addGig("applied", { description: ON_RECORD });
  for (const key of [misleading, attractive, unread, applied]) storeRed(key);
  setStatus(applied, "applied", { db: t.db() });
  const snapshot = () => t.db().prepare("SELECT * FROM gigs ORDER BY key").all();
  const before = snapshot();

  const preview = reassessTitleRefusals(DUTIES, { db: t.db(), experience: record });
  expect(snapshot()).toEqual(before);
  expect(preview).toMatchObject({ applied: false, candidates: 3 });
  const byKey = Object.fromEntries(preview.changed.map((c) => [c.key, c]));
  expect(byKey[misleading]).toMatchObject({ tiers: { g: { before: "red", after: "green" } } });
  expect(byKey[misleading]!.reason).toMatch(/^Duties match your record/);
  expect(byKey[unread]).toMatchObject({ tiers: { g: { before: "red", after: "yellow" } } });
  expect(byKey[unread]!.reason).toMatch(/^Not read yet/);
  expect(byKey[attractive]?.tiers ?? {}).toEqual({}); // still red, now on its duties
  expect(byKey[applied]).toBeUndefined();

  const done = reassessTitleRefusals(DUTIES, { db: t.db(), experience: record, confirm: true });
  expect(done.applied).toBe(true);
  expect(done.changed).toEqual(preview.changed);
  expect(g(misleading)).toMatchObject({ tier: "green", matchedGroupTiers: { g: "green" } });
  expect(g(unread)).toMatchObject({ tier: "yellow", matchedGroupIds: ["g"] });
  expect(g(attractive).tier).toBe("red");
  expect(g(applied)).toMatchObject({ status: "applied", tier: "red" });

  // A second pass finds nothing left to change.
  expect(reassessTitleRefusals(DUTIES, { db: t.db(), experience: record }).changed).toEqual([]);
});

it("touches nothing for a group that does not judge on duties", () => {
  const key = addGig("kw", { description: ON_RECORD });
  storeRed(key);
  expect(reassessTitleRefusals(KEYWORDS, { db: t.db(), experience: record })).toEqual({ applied: false, candidates: 0, changed: [], unchanged: 0 });
});

it("queues listings too short to judge, and saving the text judges them on their duties (AC3)", () => {
  const short = addGig("short", { description: "Sales role, great pay." });
  const none = addGig("none");
  addGig("long", { description: ON_RECORD });
  const gone = addGig("gone");
  t.db().prepare("UPDATE gigs SET unavailable_since=? WHERE key=?").run(at(1), gone);
  for (const key of [short, none]) t.db().prepare("UPDATE gigs SET matched_group_ids=? WHERE key=?").run(JSON.stringify(["g"]), key);

  expect(listListingsToRead(KEYWORDS, { db: t.db() }).total).toBe(0);
  const queue = listListingsToRead(DUTIES, { db: t.db() });
  expect(queue.listings.map((l) => l.key).sort()).toEqual([none, short]);
  expect(queue.listings.find((l) => l.key === short)).toMatchObject({ descriptionChars: 22, groupIds: ["g"] });

  updateGigPosting(none, { description: ON_RECORD }, { db: t.db(), config: DUTIES });
  expect(listListingsToRead(DUTIES, { db: t.db() }).listings.map((l) => l.key)).toEqual([short]);
});

const skill = (name: string): ProfileNode => ({ kind: "skill", name, evidence: [{ source: "/docs/resume.md", passage: `${name} line`, offset: 0 }], children: [], dates: [] });

it("answers requirements from the career graph: on record, and not on record", () => {
  importProfileTree({ tree: { people: [], employers: [{ ...skill("Invented Employer"), kind: "employer", children: [skill("Kubernetes"), skill("Terraform")] }], other: [] } }, { db: t.db() });
  const lookup = experienceLookup({ db: t.db() });
  expect(lookup.check("Kubernetes")).toMatchObject({ status: "on-record", source: "Kubernetes" });
  expect(lookup.check("production Kubernetes clusters")).toMatchObject({ status: "on-record" });
  expect(lookup.check("Scala")).toMatchObject({ status: "not-on-record" });
});
