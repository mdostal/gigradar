// Hiring posts: one row per post, whose reading counts, the list, the order
// and the erasing. All people, companies, links and texts are invented.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Reading } from "../../hiring-posts/reading.js";
import { recordNetworkingOpportunity } from "../networking.js";
import { recordInteraction, upsertPerson, type UpsertPersonInput } from "../people.js";
import { saveResearchDossier } from "../research.js";
import { listHiringPosts, recordHiringPosts, updateHiringPost, type HiringPostInput, type HiringPostsOptions } from "../hiring-posts.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("hiring-posts");
const DAY = 86_400_000;
const START = Date.UTC(2026, 2, 2, 9);
const day = (n: number) => new Date(START + n * DAY).toISOString();
const ROLES = [{ id: "cto", label: "Fractional CTO" }, { id: "architect", label: "Architect" }];
const opts = (n = 0, settings: HiringPostsOptions["settings"] = { roles: ROLES }): HiringPostsOptions => ({ db: temp.db(), now: day(n), settings });

const HIRE = "We need a fractional CTO at our shop. Message me.";
function reading(over: Partial<Reading> = {}): Reading {
  return {
    intent: "hiring", hiresFor: "own-company", roleId: "cto", company: null, contactWish: "unknown", pay: "unknown", country: null,
    quotes: [{ of: "hire", text: "We need a" }, { of: "role", text: "fractional CTO" }], ...over,
  };
}
const other = (intent: Reading["intent"]) => reading({ intent, quotes: [] });
function post(n: number, over: Partial<HiringPostInput> = {}): HiringPostInput {
  return { link: `https://board.example/p/${n}`, platform: "board", author: `Ada Quill ${n}`, text: HIRE, foundBy: "owner", reading: reading(), ...over };
}
const record = (input: HiringPostInput, n = 0, settings?: HiringPostsOptions["settings"]) => recordHiringPosts([input], opts(n, settings))[0]!;
const research = (company: string, n = 0, status: "verified" | "failed" = "verified") => saveResearchDossier(
  { subjectKind: "company", subjectKey: company.toLowerCase(), status, fetchedAt: day(n), expiresAt: day(n + 7) }, { db: temp.db() });
const looked = (id: number, n = 0) => updateHiringPost(id, { research: { result: "nothing-public", pages: ["https://quillfern.example/"] } }, opts(n));
const ids = (posts: { id: number }[]) => posts.map((p) => p.id);
const rows = (sql: string, ...args: (string | number)[]) => temp.db().prepare(sql).all(...args) as Record<string, unknown>[];

describe("recording", () => {
  it("refuses a quote that is not in the post, names it and saves nothing", () => {
    const bad = post(2, { reading: reading({ quotes: [{ of: "hire", text: "We are hiring" }, { of: "role", text: "fractional CTO" }] }) });
    expect(() => recordHiringPosts([post(1), bad], opts())).toThrow(/post 2.*"We are hiring"/);
    expect(rows("SELECT id FROM hiring_posts")).toEqual([]);
  });

  it("refuses hiring without a quote for the hire or the role", () => {
    for (const of of ["hire", "role"] as const) {
      expect(() => record(post(1, { reading: reading({ quotes: reading().quotes.filter((q) => q.of !== of) }) }))).toThrow(of);
    }
  });

  it("keeps one row for the same post with tracking parameters and moves last seen", () => {
    const first = record(post(1, { postedAt: null }));
    const again = record(post(1, { link: "https://www.board.example/p/1/?utm_source=share#top" }), 3);
    expect(again).toMatchObject({ id: first.id, outcome: "known", needsReading: false });
    expect(rows("SELECT first_seen, last_seen, posted_at FROM hiring_posts")).toEqual([{ first_seen: day(0), last_seen: day(3), posted_at: null }]);
    expect(rows("SELECT id FROM hiring_post_readings")).toHaveLength(1);
  });

  it("does not let a later sighting undo a corrected reading", () => {
    const { id } = record(post(1));
    updateHiringPost(id, { reading: { by: "agent", reading: other("recruiter"), reason: "the site is an agency" } }, opts());
    expect(record(post(1), 1).readingTaken).toBe(false);
    expect(ids(listHiringPosts({ view: "aside" }, opts(1)).posts!)).toEqual([id]);
  });

  it("replaces a changed text, also a shorter one, and asks for a new reading", () => {
    const { id } = record(post(1));
    updateHiringPost(id, { gone: true }, opts());
    const changed = record(post(1, { text: "The role is filled. Thanks!", reading: undefined }), 1);
    expect(changed).toMatchObject({ id, outcome: "changed", needsReading: true });
    const list = listHiringPosts({}, opts(1));
    expect([list.toResearch, list.ranked, list.counts!.needsReading]).toEqual([[], [], 1]);
    expect(listHiringPosts({ view: "unclear" }, opts(1)).posts).toMatchObject([{ id, text: "The role is filled. Thanks!", needsReading: true }]);
    expect(record(post(1, { text: "The role is filled. Thanks!", reading: other("other") }), 2)).toMatchObject({ needsReading: false, readingTaken: true });
  });

  it("asks for a new reading of a changed text even after the owner's answer", () => {
    const { id } = record(post(1));
    updateHiringPost(id, { reading: { by: "owner", reading: reading(), reason: "yes" } }, opts());
    expect(record(post(1, { text: "Filled, thank you all.", reading: undefined }), 1).needsReading).toBe(true);
  });

  it("says that the owner answered an earlier text, until the owner answers again", () => {
    const { id } = record(post(1));
    updateHiringPost(id, { reading: { by: "owner", reading: other("offering"), reason: "sells it" } }, opts());
    record(post(1, { text: `${HIRE} Thanks!` }), 1);
    const hint = "you read an earlier text of it as offering";
    expect(listHiringPosts({}, opts(1)).toResearch).toMatchObject([{ id, reasons: expect.arrayContaining([hint]) }]);
    const after = updateHiringPost(id, { reading: { by: "owner", reading: reading(), reason: "it is one" } }, opts(1));
    expect(after).not.toMatchObject({ reasons: expect.arrayContaining([hint]) });
  });

  it.each([HIRE.slice(0, 20), `${HIRE.slice(0, 20)}… see more`, `${HIRE.slice(0, 20)}...more`])("keeps the full text on a cut-off view: %s", (text) => {
    const { id } = record(post(1));
    expect(record(post(1, { text, reading: undefined }), 1)).toMatchObject({ id, outcome: "cut-off", needsReading: false });
    expect(rows("SELECT text, last_seen FROM hiring_posts")).toEqual([{ text: HIRE, last_seen: day(1) }]);
  });

  it("fills in an author, profile, headline and day given later, and replaces none", () => {
    const marked = "https://www.linkedin.com/in/cy-vale";
    recordInteraction({ personId: upsertPerson({ name: "Cy Vale", handles: [{ channel: "linkedin", handle: "linkedin.com/in/cy-vale" }] }, { db: temp.db() }).id, kind: "fact", summary: "scam", source: "owner", occurredAt: day(0) }, { db: temp.db() });
    const { id } = record(post(1, { author: undefined }));
    record(post(1, { author: "Cy Vale", text: HIRE.slice(0, 20), reading: undefined }), 1);
    record(post(1, { author: "Someone Else", profileLink: marked, headline: "Founder", postedAt: "2026-03-01" }), 1);
    record(post(1, { author: undefined }), 1);
    expect(listHiringPosts({ id }, opts(1)).posts).toMatchObject([{ author: "Cy Vale", profileLink: marked, headline: "Founder", postedAt: "2026-03-01", reasons: ["scam mark on the author"] }]);
  });

  it("takes the full text after a cut-off one", () => {
    record(post(1, { text: "We need a fractional CTO… see more" }));
    expect(record(post(1, { reading: undefined }), 1)).toMatchObject({ outcome: "changed", needsReading: true });
  });
});

describe("whose reading counts", () => {
  it("sets a post aside when research shows an agency, and keeps both readings", () => {
    const { id } = record(post(1));
    updateHiringPost(id, { reading: { by: "agent", reading: other("recruiter"), reason: "the site is an agency" } }, opts(1));
    expect(ids(listHiringPosts({ view: "aside" }, opts(1)).posts!)).toEqual([id]);
    expect(listHiringPosts({ id }, opts(1)).posts![0]!.readings).toMatchObject([{ intent: "hiring" }, { intent: "recruiter", by: "agent" }]);
  });

  it("lets the owner's reading win over a later one by the agent", () => {
    const { id } = record(post(1));
    updateHiringPost(id, { reading: { by: "owner", reading: other("offering"), reason: "sells it" } }, opts());
    const after = updateHiringPost(id, { reading: { by: "agent", reading: reading(), reason: "looks real" } }, opts(1));
    expect(after).toMatchObject({ intent: "offering", readBy: "owner", state: "aside" });
  });

  it("keeps one reading when the same update comes twice, and none when the update is refused", () => {
    const { id } = record(post(1));
    const again = { by: "agent" as const, reading: other("offering"), reason: "sells it" };
    expect(() => updateHiringPost(id, { reading: again, sameAs: 999 }, opts())).toThrow(/999/);
    updateHiringPost(id, { reading: again }, opts());
    updateHiringPost(id, { reading: again }, opts());
    expect(listHiringPosts({ id }, opts()).posts![0]!.readings).toHaveLength(2);
  });

  it("stores hiring for others as recruiter and sets it aside", () => {
    const { id } = record(post(1, { reading: reading({ hiresFor: "for-others" }) }));
    expect(listHiringPosts({ view: "aside" }, opts()).posts).toMatchObject([{ id, intent: "recruiter" }]);
  });

  it("refuses a role id that config does not have, and takes any without configured roles", () => {
    expect(() => record(post(1, { reading: reading({ roleId: "cook" }) }))).toThrow(/cook.*cto, architect/);
    expect(record(post(1, { reading: reading({ roleId: "cook" }) }), 0, {}).outcome).toBe("new");
  });
});

describe("the list", () => {
  it("shows unknown facts as unknown and keeps the post", () => {
    const { id } = record(post(1));
    expect(listHiringPosts({}, opts(0, { roles: ROLES, countries: ["Portugal"] })).toResearch).toMatchObject([{ id, pay: "unknown", country: "unknown", company: "unknown", postedAt: null }]);
  });

  it("holds a post without research under toResearch, without a rank", () => {
    const { id } = record(post(1));
    updateHiringPost(id, { company: "Quillfern" }, opts());
    const [waiting] = listHiringPosts({}, opts()).toResearch!;
    expect(waiting).toMatchObject({ id, company: "Quillfern", research: null });
    expect(waiting).not.toHaveProperty("rank");
    research("Quillfern", 0, "failed");
    expect(ids(listHiringPosts({}, opts()).toResearch!)).toEqual([id]);
    research("Quillfern");
    expect(listHiringPosts({}, opts()).ranked).toMatchObject([{ id, rank: 1, research: "company dossier" }]);
    expect(ids(listHiringPosts({}, opts(8)).toResearch!)).toEqual([id]);
  });

  it("counts a post as researched when nothing public was found, with the pages tried", () => {
    const { id } = record(post(1));
    looked(id);
    expect(listHiringPosts({}, opts()).ranked).toMatchObject([{ id, research: "nothing public", pagesTried: ["https://quillfern.example/"] }]);
  });

  it("orders by role, then paid, unknown, equity only, then newest, with reasons", () => {
    const text = `${HIRE} Paid. Equity only. Or an architect.`;
    const pay = (kind: "paid" | "equity-only") => reading({ pay: kind, quotes: [...reading().quotes, { of: "pay", text: kind === "paid" ? "Paid" : "Equity only" }] });
    const inputs = [
      post(1, { text, reading: { ...pay("paid"), roleId: "architect" } }),
      post(2, { text, reading: pay("equity-only") }),
      post(3, { text, postedAt: "2026-02-20" }),
      post(4, { text, postedAt: "2026-02-28" }),
      post(5, { text, reading: pay("paid") }),
    ];
    const made = recordHiringPosts(inputs, opts());
    made.forEach(({ id }) => looked(id));
    const { ranked } = listHiringPosts({}, opts());
    expect(ids(ranked!)).toEqual([5, 4, 3, 2, 1].map((n) => made[n - 1]!.id));
    expect(ranked![0]!.reasons).toEqual(["role 1 of 2: Fractional CTO", "paid", "first seen 2026-03-02, post date not shown"]);
    const aside = listHiringPosts({ view: "aside" }, opts(0, { roles: ROLES, equityOnly: "aside" })).posts!;
    expect(aside).toMatchObject([{ id: made[1]!.id, reasons: ["equity only"] }]);
  });

  it("sets aside a role or country that config does not want", () => {
    record(post(1, { reading: reading({ roleId: null }) }));
    const country = reading({ country: "Portugal", quotes: [...reading().quotes, { of: "country", text: "Portugal" }] });
    record(post(2, { text: `${HIRE} Portugal`, reading: country }));
    expect(listHiringPosts({ view: "aside" }, opts(0, { roles: ROLES, countries: ["Spain"] })).posts!.map((p) => p.reasons))
      .toEqual(expect.arrayContaining([["none of your roles"], ["hires in a country you left out"]]));
    expect(listHiringPosts({}, opts(0, { roles: ROLES, countries: ["portugal"] })).toResearch).toHaveLength(1);
  });

  it("sets aside a post by a marked company or a marked author, not by a namesake", () => {
    const mark = (person: UpsertPersonInput) =>
      recordInteraction({ personId: upsertPerson(person, { db: temp.db() }).id, kind: "fact", summary: "scam", source: "owner", occurredAt: day(0) }, { db: temp.db() });
    mark({ name: "Bo Crane", company: { name: "Quillfern" } });
    mark({ name: "Cy Vale", handles: [{ channel: "linkedin", handle: "linkedin.com/in/cy-vale" }] });
    const company = record(post(1)).id;
    updateHiringPost(company, { company: "Quillfern, Inc." }, opts());
    const author = record(post(2, { author: "C. V.", profileLink: "https://www.linkedin.com/in/Cy-Vale/?trk=x" })).id;
    const namesake = record(post(3, { author: "Cy Vale" })).id;
    const aside = listHiringPosts({ view: "aside" }, opts()).posts!;
    expect(aside.find((p) => p.id === company)?.reasons).toEqual(["scam mark on the company"]);
    expect(aside.find((p) => p.id === author)?.reasons).toEqual(["scam mark on the author"]);
    expect(ids(listHiringPosts({}, opts()).toResearch!)).toEqual([namesake]);
  });

  it("joins two posts for one need and undoes it", () => {
    const [a, b] = recordHiringPosts([post(1), post(2)], opts());
    updateHiringPost(b!.id, { sameAs: a!.id }, opts());
    expect(ids(listHiringPosts({}, opts()).toResearch!)).toEqual([a!.id]);
    expect(listHiringPosts({ view: "aside" }, opts()).posts).toMatchObject([{ id: b!.id, reasons: [`same need as #${a!.id}`] }]);
    expect(() => updateHiringPost(a!.id, { sameAs: b!.id }, opts())).toThrow(/same/);
    expect(() => updateHiringPost(a!.id, { sameAs: 999 }, opts())).toThrow(/999/);
    updateHiringPost(b!.id, { sameAs: null }, opts());
    expect(listHiringPosts({}, opts()).toResearch).toHaveLength(2);
  });

  it.each([{ gone: true }, { erase: true }])("shows a joined post again when the other one is no longer open: %j", (change) => {
    const [a, b] = recordHiringPosts([post(1), post(2)], opts());
    updateHiringPost(b!.id, { sameAs: a!.id }, opts());
    updateHiringPost(a!.id, change, opts());
    expect(ids(listHiringPosts({}, opts()).toResearch!)).toEqual([b!.id]);
  });

  it.each([{ gone: true }, { erase: true }])("follows joined posts past one that is no longer open: %j", (change) => {
    const [a, b, c, d] = recordHiringPosts([post(1), post(2), post(3), post(4)], opts()).map((p) => p.id) as [number, number, number, number];
    updateHiringPost(b, { sameAs: a }, opts());
    updateHiringPost(a, { sameAs: c }, opts());
    updateHiringPost(a, change, opts());
    expect(ids(listHiringPosts({}, opts()).toResearch!)).toEqual([d, c]);
    updateHiringPost(c, change, opts());
    updateHiringPost(d, { sameAs: b }, opts());
    expect(ids(listHiringPosts({}, opts()).toResearch!)).toEqual([b]);
    expect(listHiringPosts({ id: d }, opts()).posts).toMatchObject([{ reasons: [`same need as #${b}`] }]);
    if ("gone" in change) {
      // Joining back must not make a circle in which every post hides behind another.
      updateHiringPost(a, { sameAs: b }, opts());
      updateHiringPost(a, { gone: false }, opts());
      expect(ids(listHiringPosts({}, opts()).toResearch!)).toEqual([b]);
    }
  });

  it("moves a removed post to gone", () => {
    const { id } = record(post(1));
    updateHiringPost(id, { gone: true }, opts());
    expect(listHiringPosts({}, opts()).toResearch).toEqual([]);
    expect(ids(listHiringPosts({ view: "gone" }, opts()).posts!)).toEqual([id]);
  });

  it("counts how many shown posts the owner found right, per platform", () => {
    const answer = (n: number, right: boolean, platform = "board") => {
      const { id } = record(post(n, { platform }));
      updateHiringPost(id, { reading: { by: "owner", reading: right ? reading() : other("offering"), reason: "owner's answer" } }, opts());
      return id;
    };
    // Not shown when answered, so it says nothing about the shown ones.
    const hidden = record(post(50, { reading: other("offering") })).id;
    updateHiringPost(hidden, { reading: { by: "owner", reading: reading(), reason: "it is one" } }, opts());
    for (let n = 1; n <= 19; n++) answer(n, n > 4);
    expect(listHiringPosts({}, opts()).corrected).toEqual({ answered: 19, right: 15, share: "too few to say", platforms: [{ platform: "board", answered: 19, right: 15, share: "too few to say" }] });
    const last = answer(20, true, "forum");
    // A second answer replaces the first in the count; erasing keeps it.
    updateHiringPost(last, { reading: { by: "owner", reading: other("seeking"), reason: "looked again" } }, opts());
    updateHiringPost(last, { erase: true }, opts());
    expect(listHiringPosts({}, opts()).corrected).toMatchObject({ answered: 20, right: 15, share: 0.75, platforms: [{ platform: "board" }, { platform: "forum", answered: 1, right: 0 }] });
  });
});

describe("erasing", () => {
  const words = /Ada|Quill|fern|fractional|board\.example|Founder|agency|shop/i;
  const secret = post(1, { profileLink: "https://board.example/u/ada", headline: "Founder at Quillfern", postedAt: "2026-03-01", foundBy: "Quill search" });
  function seeded(): number {
    const { id } = record(secret);
    updateHiringPost(id, { company: "Quillfern", founder: { note: "Ada Quill is on the team page", link: "https://quillfern.example/team" }, reading: { by: "agent", reading: reading(), reason: "not an agency" } }, opts());
    looked(id);
    return id;
  }
  const everything = () => JSON.stringify([...rows("SELECT * FROM hiring_posts WHERE id = 1"), ...rows("SELECT * FROM hiring_post_readings WHERE post_id = 1")].map(Object.values));

  it("erases an old post in both tables on any write, and does not take its link as new", () => {
    const id = seeded();
    expect(everything()).toMatch(words);
    expect(listHiringPosts({}, opts(91)).ranked).toEqual([]);
    expect(listHiringPosts({ id }, opts(91)).posts).toEqual([]);
    record(post(2), 91);
    expect(everything()).not.toMatch(words);
    expect(rows("SELECT platform, state, first_seen FROM hiring_posts WHERE id = 1")).toEqual([{ platform: "board", state: "erased", first_seen: day(0) }]);
    expect(rows("SELECT intent FROM hiring_post_readings WHERE post_id = 1")).toEqual([{ intent: "hiring" }, { intent: "hiring" }]);
    expect(record(secret, 92)).toMatchObject({ id, outcome: "erased", needsReading: false });
    expect(everything()).not.toMatch(words);
    expect(() => updateHiringPost(id, { company: "Quillfern" }, opts(92))).toThrow(/erased/);
  });

  it("follows keepDays and any write, also an update", () => {
    seeded();
    const { id } = record(post(2), 9);
    updateHiringPost(id, { gone: true }, opts(11, { roles: ROLES, keepDays: 10 }));
    expect(everything()).not.toMatch(words);
  });

  it("keeps an old post while a follow-up is open", () => {
    const id = seeded();
    recordNetworkingOpportunity({ sourceRef: `hiring-post:${id}:message`, kind: "community-post", platform: "board", title: "Message", date: day(1), followUpAt: day(100) }, { db: temp.db() });
    record(post(2), 95);
    expect(everything()).toMatch(words);
  });

  it("leaves nothing of an erased text in the database file", () => {
    const db = temp.db();
    const { id } = record(post(1, { text: `${HIRE} ${"Zebrafinch ".repeat(900)}` }));
    record(post(2));
    const file = () => {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      return readFileSync(String(rows("PRAGMA database_list")[0]!.file), "latin1");
    };
    expect(file()).toContain("Zebrafinch");
    updateHiringPost(id, { erase: true }, opts());
    expect(file()).not.toContain("Zebrafinch");
  });

  it("erases one post at once", () => {
    const id = seeded();
    updateHiringPost(id, { erase: true }, opts());
    expect(everything()).not.toMatch(words);
  });
});

it("changes nothing outside its own two tables", () => {
  listHiringPosts({}, opts());
  const snapshot = () => rows("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'hiring_%' AND name <> 'sqlite_sequence' ORDER BY name")
    .map(({ name }) => [name, rows(`SELECT * FROM "${String(name)}"`)]);
  research("Quillfern");
  const before = snapshot();
  expect(before.map(([name]) => name)).toEqual(expect.arrayContaining(["gigs", "people", "applications", "networking_opportunities"]));
  const { id } = record(post(1));
  updateHiringPost(id, { company: "Quillfern", reading: { by: "owner", reading: reading(), reason: "yes" } }, opts());
  expect(listHiringPosts({}, opts()).ranked).toHaveLength(1);
  updateHiringPost(id, { erase: true }, opts());
  expect(snapshot()).toEqual(before);
});
