import { describe, expect, it } from "vitest";
import { recordInteraction, setRelationshipContext, upsertPerson } from "../../store/people.js";
import { addHold } from "../../store/two-today.js";
import { contactCheck } from "../check.js";
import { askDoor, giveContacts, givenContacts, MAX_GIVEN_A_DAY, nextContacts, release, report, reserve, takeBack } from "../door.js";
import { pickToday } from "../flow.js";
import { context, event, person } from "./fixture.js";

const PHONE = "+1 555 010 9999";
function people() {
  const ctx = context();
  const ana = person(ctx, "Ana One", "CTO", "Acme", [{ channel: "email", handle: "ana@acme.example" }, { channel: "phone", handle: PHONE }]);
  const ben = person(ctx, "Ben Two", "Senior Developer", "Beta", [{ channel: "email", handle: "ben@beta.example" }]);
  person(ctx, "Cas Three", "Florist", "Gamma");
  setRelationshipContext(ana, { connectionDegree: 1, degreeSource: "test", howKnown: `Worked together, reach them at ana@acme.example`, warmthTier: "close", relationshipNotes: "PRIVATE NOTE" }, ctx);
  recordInteraction({ personId: ana, kind: "inbound-message", occurredAt: "2024-01-01T10:00:00.000Z", summary: "SECRET MESSAGE", source: "test", externalRef: "1" }, ctx);
  return { ctx, ana, ben };
}

const ids = (list: Array<{ personId: number }>) => list.map((item) => item.personId);

const mail = (address: string) => [{ channel: "email", handle: address }];

describe("the door for other agents", () => {
  it("answers directly with name, email, role and how the owner knows them", () => {
    const { ctx, ana, ben } = people();
    const { people: given, leftToday } = giveContacts("dev-tool", ctx);
    expect(ids(given)).toEqual([ana, ben]);
    expect(given[0]).toEqual({
      personId: ana, name: "Ana One", role: "CTO", company: "Acme", profileLink: "https://www.linkedin.com/in/ana-one", howTheOwnerKnowsThem: "Worked together, reach them at [email removed]",
      whyTheyFit: "Their role is CTO, and Dev Tool is for CTO.", state: "free", reservedUntil: null, email: "ana@acme.example", givenAt: ctx.now,
    });
    expect(leftToday).toBe(MAX_GIVEN_A_DAY - 2);
    expect(JSON.stringify(given)).not.toMatch(/555|SECRET|PRIVATE|close/);
  });

  it("marks everybody it gives as taken: no other agent gets them and our own picks pass them by", () => {
    const { ctx, ana } = people();
    const eva = person(ctx, "Eva Six", "CTO", "Zeta", mail("eva@zeta.example"));
    event(ctx, "Zeta");
    expect(ids(giveContacts("dev-tool", ctx).people)).toContain(eva);
    expect(ids(giveContacts("other-tool", ctx).people)).toEqual([]);
    expect(askDoor(ana, "other-tool", ctx).state).toBe("taken");
    expect(askDoor(ana, "dev-tool", ctx).state).toBe("free");
    expect(contactCheck(eva, ctx).reasons.map((reason) => reason.code)).toContain("taken");
    expect(pickToday(ctx).picked).toEqual([]);
    expect(giveContacts("dev-tool", ctx).people).toEqual([]);
  });

  it("the look at who is next gives nobody away and carries no address", () => {
    const { ctx, ana, ben } = people();
    expect(ids(nextContacts("dev-tool", ctx))).toEqual([ana, ben]);
    expect(JSON.stringify(nextContacts("dev-tool", ctx))).not.toContain("@");
    expect(ids(nextContacts("dev-tool", ctx))).toEqual([ana, ben]);
    expect(givenContacts("dev-tool", ctx)).toEqual([]);
  });

  it("takes contact details out of every text, also out of a role or a company", () => {
    const ctx = context();
    person(ctx, "Eve Five eve@acme.example", "CTO, eve@acme.example +1 555 010 9999", "Acme +1 555 010 9999", mail("eve@right.example"));
    const { people: given } = giveContacts("dev-tool", ctx);
    expect(given).toHaveLength(1);
    expect(given[0]!.email).toBe("eve@right.example");
    expect(JSON.stringify({ ...given[0], email: null })).not.toMatch(/@|555/);
  });

  it("leaves out anybody in an open conversation, waiting for a date, or who said no", () => {
    const { ctx, ana, ben } = people();
    addHold({ personId: ana, kind: "wait", holder: "owner", until: "2026-02-01T14:00:00.000Z" }, ctx);
    recordInteraction({ personId: ben, kind: "outbound-message", occurredAt: "2026-01-02T10:00:00.000Z", summary: "Hi", source: "test", externalRef: "2" }, ctx);
    addHold({ personId: person(ctx, "Dan Four", "CTO", "Delta"), kind: "no", holder: "owner" }, ctx);
    expect(giveContacts("dev-tool", ctx).people).toEqual([]);
  });

  it("shows again who was given, without the address once nobody may write to them", () => {
    const { ctx, ana, ben } = people();
    giveContacts("dev-tool", ctx);
    addHold({ personId: ana, kind: "wait", holder: "owner", until: "2026-02-01T14:00:00.000Z" }, ctx);
    const again = givenContacts("dev-tool", ctx);
    expect(again.find((item) => item.personId === ana)).toMatchObject({ state: "hold", email: null });
    expect(again.find((item) => item.personId === ben)).toMatchObject({ state: "free", email: "ben@beta.example" });
  });

  it("gives a limited number a day, also when people are taken back in between", () => {
    const ctx = context();
    for (let i = 0; i < MAX_GIVEN_A_DAY + 5; i++) person(ctx, `Person ${i}`, "CTO", `Firm ${i}`, mail(`p${i}@firm.example`));
    expect(giveContacts("dev-tool", ctx).people).toHaveLength(5);
    const first = giveContacts("dev-tool", ctx, 15).people;
    expect(takeBack("dev-tool", first[0]!.personId, ctx)).toBe(true);
    expect(giveContacts("dev-tool", ctx, 25)).toMatchObject({ leftToday: 0 });
    expect(giveContacts("dev-tool", ctx, 25).people).toEqual([]);
    expect(giveContacts("dev-tool", { ...ctx, now: "2026-01-09T15:00:00.000Z" }, 25).people.length).toBeGreaterThan(0);
  });

  it("puts somebody whose company just had a fitting event first, and leaves out who has no address", () => {
    const { ctx, ben } = people();
    const gil = person(ctx, "Gil Seven", "CTO", "Beta");
    event(ctx, "Beta");
    const next = nextContacts("dev-tool", ctx);
    expect(ids(giveContacts("dev-tool", ctx).people)).toEqual(ids(next));
    expect(next[0]).toMatchObject({ personId: ben, whyTheyFit: expect.stringContaining('2026-01-07: "Beta launches a new checkout" (https://news.example/Beta)') });
    expect(ids(next)).not.toContain(gil);
  });

  it("never gives the address of somebody else with the same name", () => {
    const ctx = context();
    person(ctx, "John Smith", "CTO", "Acme");
    const namesake = (company: string, email: string) => upsertPerson({ name: "John Smith", company: { name: company }, handles: mail(email) }, { ...ctx, skipNameMatch: true });
    namesake("Zeta", "john@zeta.example");
    expect(giveContacts("dev-tool", ctx).people).toEqual([]);
    namesake("Acme", "john@acme.example");
    expect(giveContacts("dev-tool", ctx).people.map((item) => item.email)).toEqual(["john@acme.example"]);
  });

  it("offers the one with an address when a namesake elsewhere has none", () => {
    const ctx = context();
    person(ctx, "Sam Lee", "CTO", "Acme");
    const sam = upsertPerson({ name: "Sam Lee", role: "CTO", company: { name: "Beta" }, handles: mail("sam@beta.example") }, { ...ctx, skipNameMatch: true });
    expect(giveContacts("dev-tool", ctx).people).toMatchObject([{ personId: sam.id, email: "sam@beta.example" }]);
  });

  it("shows an agent everybody it was given, over several days", () => {
    let ctx = context();
    for (let i = 0; i < 30; i++) person(ctx, `Person ${i}`, "CTO", `Firm ${i}`, mail(`p${i}@firm.example`));
    giveContacts("dev-tool", ctx, 25);
    ctx = { ...ctx, now: "2027-01-05T15:00:00.000Z" };
    giveContacts("dev-tool", ctx, 5);
    expect(givenContacts("dev-tool", ctx)).toHaveLength(30);
  });

  it("reporting somebody as taken gives no address and is no way around the limit", () => {
    const ctx = context();
    const florist = person(ctx, "Cas Three", "Florist", "Gamma", mail("cas@gamma.example"));
    reserve("dev-tool", florist, undefined, ctx);
    report("dev-tool", florist, { what: "taken" }, ctx);
    expect(askDoor(florist, null, ctx).state).toBe("taken");
    expect(givenContacts("dev-tool", ctx)).toMatchObject([{ personId: florist, state: "free", email: null }]);
  });

  it("does not give somebody again whom the owner took back", () => {
    const { ctx, ana, ben } = people();
    giveContacts("dev-tool", ctx);
    takeBack("dev-tool", ana, ctx);
    expect(giveContacts("dev-tool", ctx).people).toEqual([]);
    report("dev-tool", ana, { what: "taken" }, ctx);
    expect(givenContacts("dev-tool", ctx).map((item) => [item.personId, item.email])).toEqual([[ana, null], [ben, "ben@beta.example"]]);
    takeBack("dev-tool", ana, ctx);
    expect(ids(giveContacts("other-tool", ctx).people)).toEqual([ana]);
  });

  it("keeps the second option of an open card, and shows only a real LinkedIn link", () => {
    const ctx = context();
    const first = person(ctx, "Ana One", "CTO", "Acme", mail("ana@acme.example"));
    const second = person(ctx, "Bo Two", "VP Engineering and Developer", "Acme", mail("bo@acme.example"));
    event(ctx, "Acme");
    expect(pickToday(ctx).picked).toMatchObject([{ personId: first, secondPersonId: second }]);
    expect(giveContacts("dev-tool", ctx).people).toEqual([]);
    upsertPerson({ name: "Mal Link", role: "CTO", handles: [{ channel: "linkedin", handle: "https://evil.example/linkedin.com/in/x" }, ...mail("mal@delta.example")] }, ctx);
    expect(giveContacts("dev-tool", ctx).people).toMatchObject([{ name: "Mal Link", profileLink: null }]);
  });

  it("says free, hold or taken, and lets an agent reserve somebody it then gets first", () => {
    const { ctx, ben } = people();
    expect(askDoor(ben, "other-tool", ctx)).toEqual({ state: "free", until: null });
    expect(reserve("dev-tool", ben, undefined, ctx).until).toBe("2026-01-22T14:00:00.000Z");
    expect(askDoor(ben, "dev-tool", ctx).state).toBe("free");
    expect(askDoor(ben, "other-tool", ctx)).toEqual({ state: "hold", until: "2026-01-22T14:00:00.000Z" });
    expect(contactCheck(ben, ctx).state).toBe("hold");
    expect(() => reserve("other-tool", ben, undefined, ctx)).toThrow("on hold");
    expect(() => reserve("dev-tool", ben, "2027-01-01", ctx)).toThrow("within the next 30 days");
    expect(ids(giveContacts("dev-tool", ctx, 1).people)).toEqual([ben]);
    expect(release("dev-tool", ben, ctx)).toBe(false);
    takeBack("dev-tool", ben, ctx);
    reserve("dev-tool", ben, undefined, ctx);
    expect(release("other-tool", ben, ctx)).toBe(false);
    expect(release("dev-tool", ben, ctx)).toBe(true);
    expect(askDoor(ben, "other-tool", ctx).state).toBe("free");
    expect(() => giveContacts("nobody", ctx)).toThrow('No agent "nobody"');
  });

  it("an agent's report counts for every sender, and only about people it was given or had reserved", () => {
    const { ctx, ana, ben } = people();
    expect(() => report("dev-tool", ben, { what: "no" }, ctx)).toThrow("was not given");
    giveContacts("dev-tool", ctx, 1);
    report("dev-tool", ana, { what: "taken" }, ctx);
    expect(givenContacts("dev-tool", ctx)).toHaveLength(1);
    report("dev-tool", ana, { what: "no" }, ctx);
    expect(askDoor(ana, "dev-tool", ctx).state).toBe("taken");
    expect(givenContacts("dev-tool", ctx)[0]!.email).toBeNull();
    reserve("dev-tool", ben, undefined, ctx);
    report("dev-tool", ben, { what: "taken" }, ctx);
    expect(askDoor(ben, null, ctx).state).toBe("taken");
  });
});
