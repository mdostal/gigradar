import { describe, expect, it } from "vitest";
import { getPerson, recordInteraction, setRelationshipContext, upsertPerson } from "../../store/people.js";
import { addHold, EVENT_KINDS, getEvent, listRequests, listRunnersUp } from "../../store/two-today.js";
import { contactCheck } from "../check.js";
import { keepPerson } from "../keep-person.js";
import { connectionNote, VARIANTS } from "../draft.js";
import { addForApplication, approveRequest, pickToday, recordNo, recordSent, setChannel, skipRequest, useSecondPerson, withdrawApproval } from "../flow.js";
import { bestOffer, mentions } from "../rank.js";
import { context, DAY, event, person, SETTINGS } from "./fixture.js";

describe("the daily two", () => {
  it("picks two of 30 events, each with a dated source, a person with a reason, and a draft that names the event", () => {
    const ctx = context();
    for (let i = 0; i < 30; i += 1) {
      const company = `Company${i} Ltd`;
      // Ten do not fit, five have no date, five nobody to write to.
      event(ctx, company, {
        kind: EVENT_KINDS[i % 6]!,
        ...(i < 10 ? { headline: `${company} paints its office`, quote: `${company} paints its office.` } : {}),
        ...(i >= 10 && i < 15 ? { occurredOn: null } : { occurredOn: `2026-01-0${1 + (i % 7)}` }),
      });
      if (i < 15 || i >= 20) person(ctx, `Pat Number${i}`, "CTO", company);
    }
    const day = pickToday(ctx);
    expect(day.picked).toHaveLength(2);
    expect(day.note).toBeNull();
    for (const request of day.picked) {
      const source = getEvent(request.eventId!, ctx)!;
      expect(source.sourceUrl).toMatch(/^https:/);
      expect(source.occurredOn).toMatch(/^2026-01-0\d$/);
      expect(request.personWhy).toContain("CTO, who usually owns payment systems");
      expect(request.note).toContain(source.company);
      expect(request.note).toContain("checkout");
      expect(request.note.length).toBeLessThanOrEqual(200);
      expect(request.status).toBe("suggested");
    }
    const why = listRunnersUp(DAY, ctx);
    expect(why).toHaveLength(23); // 25 dated events, less the two
    expect(why.map((row) => row.whyNot)).toEqual(expect.arrayContaining(["Good, but today's two are stronger.", "Nobody there is known yet who owns payment systems.", "Nothing you offer fits its words."]));
    // Again, or after a restart: still the same two.
    expect(pickToday(ctx).picked).toHaveLength(0);
    expect(listRequests({ day: DAY }, ctx)).toHaveLength(2);
  });

  it("never fills up: one good one is one, none is none", () => {
    const ctx = context();
    expect(pickToday(ctx)).toMatchObject({ picked: [], note: expect.stringContaining("No event with a link and a date") });
    person(ctx, "Ana One", "CTO", "Acme");
    event(ctx, "Acme");
    event(ctx, "Old Co", { occurredOn: "2025-06-01" });
    event(ctx, "Future Co", { occurredOn: "2026-02-01" });
    expect(pickToday(ctx)).toMatchObject({ picked: [{ status: "suggested" }], note: "Only one was good enough today." });
    expect(pickToday(context({ offers: [] })).note).toContain("Say what you can help with");
  });

  it("does not pick below the owner's line", () => {
    const ctx = context({ minimumScore: 100 });
    person(ctx, "Ana One", "CTO", "Acme");
    event(ctx, "Acme");
    expect(pickToday(ctx).picked).toHaveLength(0);
    expect(listRunnersUp(DAY, ctx)[0]!.whyNot).toBe("Below your line of 100.");
  });

  it("picks one person per company, and shows a second option that can be used instead", () => {
    const ctx = context();
    const first = person(ctx, "Ana One", "CTO", "Acme");
    const second = person(ctx, "Ben Two", "VP Engineering", "Acme");
    event(ctx, "Acme", { people: [{ personId: second, why: "", sharedConnection: "Chris Example" }] });
    event(ctx, "Acme", { kind: "funding", sourceUrl: "https://news.example/2" });
    const { picked } = pickToday(ctx);
    expect(picked).toHaveLength(1);
    const names = [picked[0]!.personId, picked[0]!.secondPersonId].sort();
    expect(names).toEqual([first, second].sort());
    const swapped = useSecondPerson(picked[0]!.id, ctx);
    expect(swapped.personId).toBe(picked[0]!.secondPersonId);
    expect(swapped.note).toMatch(swapped.personId === second ? /^Hi Ben/ : /^Hi Ana/);
  });

  it("shows a shared connection by full name", () => {
    const ctx = context();
    const id = person(ctx, "Ana One", "CTO", "Acme");
    event(ctx, "Acme", { people: [{ personId: id, why: "", sharedConnection: "Chris Example" }] });
    expect(pickToday(ctx).picked[0]).toMatchObject({ sharedConnection: "Chris Example", personWhy: expect.stringContaining("you both know Chris Example") });
  });

  it("drops yesterday's untouched suggestions, and does not offer a skipped event again", () => {
    const ctx = context();
    person(ctx, "Ana One", "CTO", "Acme");
    event(ctx, "Acme");
    skipRequest(pickToday(ctx).picked[0]!.id, ctx);
    expect(pickToday(ctx).picked).toHaveLength(0);
    person(ctx, "Ben Two", "CTO", "Beta");
    event(ctx, "Beta");
    expect(pickToday(ctx).picked).toHaveLength(1);
    const friday = { ...ctx, now: "2026-01-09T15:00:00.000Z" };
    expect(pickToday(friday).picked.map((request) => request.day)).toEqual(["2026-01-09"]);
    expect(listRequests({ statuses: ["suggested"] }, ctx)).toHaveLength(1);
  });
});

describe("who never appears", () => {
  const block: Record<string, (ctx: ReturnType<typeof context>, id: number) => void> = {
    "said no": (ctx, id) => { addHold({ personId: id, kind: "no", holder: "owner" }, ctx); },
    "asked to wait": (ctx, id) => { addHold({ personId: id, kind: "wait", holder: "owner", until: "2026-03-01T14:00:00.000Z" }, ctx); },
    "another sender writes to them": (ctx, id) => { addHold({ personId: id, kind: "taken", holder: "dev-tool" }, ctx); },
    "reserved by another agent": (ctx, id) => { addHold({ personId: id, kind: "reserved", holder: "dev-tool", until: "2026-01-20T14:00:00.000Z" }, ctx); },
    "a conversation": (ctx, id) => { recordInteraction({ personId: id, kind: "inbound-message", occurredAt: "2025-12-20T10:00:00.000Z", summary: "Hello", source: "test", externalRef: "1" }, ctx); },
    "already connected": (ctx, id) => { setRelationshipContext(id, { connectionDegree: 1, degreeSource: "test" }, ctx); },
    "on another sender's list": (ctx) => {
      ctx.db.prepare("INSERT INTO outreach_messages (draft_key, attempt, source, source_ref, mode, opening, state, created_at, updated_at) VALUES ('k', 1, 'draft', '1', 'on-approval', ?, 'waiting', ?, ?)")
        .run(JSON.stringify({ message: { to: ["ana@acme.example"], body: "Hi" } }), ctx.now!, ctx.now!);
    },
  };
  for (const [name, act] of Object.entries(block)) {
    it(name, () => {
      const ctx = context();
      const id = person(ctx, "Ana One", "CTO", "Acme", [{ channel: "email", handle: "ana@acme.example" }]);
      event(ctx, "Acme");
      expect(contactCheck(id, ctx).state).toBe("free");
      act(ctx, id);
      expect(contactCheck(id, ctx).state).not.toBe("free");
      expect(pickToday(ctx).picked).toHaveLength(0);
      expect(listRunnersUp(DAY, ctx)[0]!.whyNot).not.toBe("");
    });
  }

  it("finds the same person under a second record", () => {
    const ctx = context();
    const id = person(ctx, "Ana One", "CTO", "Acme");
    const again = Number(ctx.db.prepare("INSERT INTO people (name, name_key, created_at, updated_at) SELECT name, name_key, created_at, updated_at FROM people WHERE id = ?").run(id).lastInsertRowid);
    addHold({ personId: again, kind: "no", holder: "owner" }, ctx);
    expect(contactCheck(id, ctx)).toMatchObject({ state: "taken", reasons: [{ code: "said-no" }] });
  });

  it("knows one LinkedIn profile however the link is written, under any name", () => {
    const ctx = context();
    const first = person(ctx, "Uma Vale", "CTO", "Aco", [{ channel: "linkedin", handle: "https://www.linkedin.com/in/uma-v/?trk=x" }]);
    const second = person(ctx, "U. Vale", "CTO", "Bco", [{ channel: "linkedin", handle: "linkedin.com/in/uma-v" }]);
    const namesake = person(ctx, "Una Vale", "CTO", "Cco", [{ channel: "linkedin", handle: "linkedin.com/in/uma-v2" }]);
    addHold({ personId: first, kind: "no", holder: "owner" }, ctx);
    expect(contactCheck(second, ctx).state).toBe("taken");
    expect(contactCheck(namesake, ctx).state).toBe("free");
    expect(keepPerson({ name: "Uma Vale", profileUrl: "https://linkedin.com/in/UMA-V" }, "Aco", ctx)).toBe(first);
  });

  it("a date that has passed frees them; a no does not pass", () => {
    const ctx = context();
    const id = person(ctx, "Ana One", "CTO", "Acme");
    addHold({ personId: id, kind: "wait", holder: "owner", until: "2026-01-20T14:00:00.000Z" }, ctx);
    expect(contactCheck(id, ctx).state).toBe("hold");
    expect(contactCheck(id, { ...ctx, now: "2026-01-21T14:00:00.000Z" }).state).toBe("free");
    addHold({ personId: id, kind: "no", holder: "owner" }, ctx);
    expect(contactCheck(id, { ...ctx, now: "2030-01-01T00:00:00.000Z" }).state).toBe("taken");
  });

  it("holds a no that was given to a suggestion", () => {
    const ctx = context();
    const id = person(ctx, "Ana One", "CTO", "Acme");
    event(ctx, "Acme");
    recordNo(pickToday(ctx).picked[0]!.id, ctx);
    expect(contactCheck(id, ctx).reasons.map((reason) => reason.code)).toContain("said-no");
  });
});

describe("a request for an application, and the paid form", () => {
  it("needs a real application and a person", () => {
    const ctx = context();
    const id = person(ctx, "Ana One", "CTO", "Acme");
    expect(() => addForApplication({ personId: id, gigKey: "none" }, ctx)).toThrow("not in GigRadar");
    expect(() => addForApplication({ personId: 99, gigKey: "none" }, ctx)).toThrow("No person");
  });

  it("keeps direct messages off until the owner turns them on, with the same approval", () => {
    const ctx = context();
    person(ctx, "Ana One", "CTO", "Acme");
    event(ctx, "Acme");
    const { id } = pickToday(ctx).picked[0]!;
    expect(() => setChannel(id, "direct-message", ctx)).toThrow("switched off");
    const paid = context({ paidDirectMessages: true }, ctx.db);
    const direct = setChannel(id, "direct-message", paid);
    expect(direct).toMatchObject({ channel: "direct-message", status: "suggested", approvedText: null });
    expect(direct.note).toContain("Acme launches a new checkout");
    expect(() => approveRequest(id, direct.note, ctx)).toThrow("switched off");
    expect(approveRequest(id, direct.note, paid).status).toBe("approved");
  });
});

describe("words", () => {
  const offers = context().settings.offers;
  it("finds whole words only", () => {
    expect(mentions("we paid them", "ai")).toBe(false);
    expect(mentions("AI, now", "ai")).toBe(true);
    expect(bestOffer("Our search is slow", offers)?.offer.id).toBe("search");
    expect(bestOffer("research", offers)).toBeNull();
  });
  it("fits every length and never drops the event or repeats a contact detail", () => {
    for (const variant of VARIANTS) for (const maxLength of [50, 120, 200, 300]) {
      const note = connectionNote({ name: "Ana One", company: "Acme", kind: "post", headline: `Call me on ana@acme.example about payments ${"and more ".repeat(40)}`, offer: SETTINGS.offers![0]! }, variant, maxLength);
      expect(note.length).toBeLessThanOrEqual(maxLength);
      expect(note).not.toContain("ana@acme");
    }
  });
});

describe("the shared check knows them by everything we know", () => {
  it("another name for the same person still finds the earlier conversation", () => {
    const ctx = context();
    const old = person(ctx, "Robert Seven", "CTO", "Acme");
    recordInteraction({ personId: old, kind: "outbound-message", occurredAt: "2026-01-02T10:00:00.000Z", summary: "Hi", source: "test", externalRef: "1" }, ctx);
    keepPerson({ name: "Bob Seven", role: "Chief Technology Officer", profileUrl: "https://www.linkedin.com/in/robert-seven" }, "Other Co", ctx);
    expect(getPerson(old, ctx)).toMatchObject({ name: "Robert Seven", role: "CTO", company: { name: "Acme" } });
    const again = upsertPerson({ name: "Bob Seven", company: { name: "Acme" } }, ctx).id;
    expect(again).not.toBe(old);
    expect(contactCheck(again, ctx).state).not.toBe("free");
  });

  it("a renamed person is still found under the name an earlier message carries", () => {
    const ctx = context();
    const id = person(ctx, "Robert Seven", "CTO", "Acme");
    keepPerson({ name: "Bob Seven", role: null, profileUrl: "https://www.linkedin.com/in/robert-seven" }, "Acme", ctx);
    expect(contactCheck(id, ctx).state).toBe("free");
    ctx.db.prepare(`INSERT INTO board_message_threads (tracker_id, thread_id, counterpart, url, last_message_at, direction, excerpt, observed_at)
      VALUES ('board', '1', 'Bob Seven', 'https://board.example/1', '2026-01-05T10:00:00.000Z', 'inbound', 'Hello', '2026-01-05T10:00:00.000Z')`).run();
    expect(contactCheck(id, ctx).state).not.toBe("free");
  });

  it("a company we already write to about its event is not free under another of its people", () => {
    const ctx = context();
    const first = person(ctx, "Ana One", "CTO", "Acme");
    event(ctx, "Acme");
    const request = pickToday(ctx).picked[0]!;
    approveRequest(request.id, request.note, ctx);
    const outside = person(ctx, "Cy Eight", "CTO", "Holding Group");
    expect(contactCheck(outside, ctx).state).toBe("free");
    event(ctx, "Acme", { kind: "funding", headline: "Acme raised money", sourceUrl: "https://news.example/3", people: [{ personId: outside, why: "", sharedConnection: null }] });
    expect(first).not.toBe(outside);
    expect(contactCheck(outside, ctx).state).not.toBe("free");
  });
});

describe("two a day, also after a day off", () => {
  it("an approved one from yesterday takes a place, and a new draft gets a real wording again", () => {
    const ctx = context();
    for (const [name, company] of [["Ana One", "Acme"], ["Ben Two", "Beta"], ["Cas Three", "Gamma"], ["Dee Four", "Delta"]] as const) { person(ctx, name, "CTO", company); event(ctx, company); }
    const [one, two] = pickToday(ctx).picked;
    for (const request of [one!, two!]) approveRequest(request.id, request.note, ctx);
    const next = pickToday({ ...ctx, now: "2026-01-09T15:00:00.000Z" });
    expect(next.picked).toHaveLength(0);
    expect(next.note).toContain("earlier day");
    withdrawApproval(one!.id, ctx);
    approveRequest(one!.id, "", ctx);
    withdrawApproval(one!.id, ctx);
    const paid = { ...ctx, settings: { ...ctx.settings, paidDirectMessages: true } };
    setChannel(one!.id, "direct-message", paid);
    expect(VARIANTS as readonly string[]).toContain(setChannel(one!.id, "connection", paid).variant);
  });

  it("one from an earlier day that went out today keeps its place, and gives it back the day after", () => {
    const ctx = context();
    for (const [name, company] of [["Ana One", "Acme"], ["Ben Two", "Beta"], ["Cas Three", "Gamma"], ["Dee Four", "Delta"]] as const) { person(ctx, name, "CTO", company); event(ctx, company); }
    for (const request of pickToday(ctx).picked) approveRequest(request.id, request.note, ctx);
    const friday = { ...ctx, now: "2026-01-09T15:00:00.000Z" };
    for (const request of listRequests({ statuses: ["approved"] }, ctx)) recordSent(request.id, { text: request.note }, friday);
    const next = pickToday(friday);
    expect(next.picked).toHaveLength(0);
    expect(next.note).toContain("went out today");
    expect(pickToday({ ...ctx, now: "2026-01-12T15:00:00.000Z" }).picked).toHaveLength(2);
  });
});

describe("the same news twice", () => {
  it("is one event, but a second piece of news behind the same link is not", () => {
    const ctx = context();
    const id = event(ctx, "Acme");
    expect(event(ctx, "Acme")).toBe(id);
    expect(event(ctx, "Acme", { headline: "Acme launches search", quote: "Acme launches search.", occurredOn: "2026-01-05" })).not.toBe(id);
  });
});
