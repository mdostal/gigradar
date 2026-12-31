import { describe, expect, it } from "vitest";
import { getPerson, recordInteraction, setRelationshipContext } from "../../store/people.js";
import { addHold } from "../../store/two-today.js";
import { contactCheck } from "../check.js";
import { askDoor, doorContacts, pickForAgent, release, report, reserve } from "../door.js";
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

describe("the door for other agents", () => {
  it("gives who and why first, without the email address", () => {
    const { ctx, ana, ben } = people();
    const list = doorContacts("dev-tool", ctx);
    expect(list.map((item) => item.personId)).toEqual([ana, ben]);
    expect(list[0]).toEqual({
      personId: ana, name: "Ana One", role: "CTO", company: "Acme", profileLink: "https://www.linkedin.com/in/ana-one", howTheOwnerKnowsThem: "Worked together, reach them at [email removed]",
      whyTheyFit: "Their role is CTO, and Dev Tool is for CTO.", picked: false, state: "free", reservedUntil: null,
    });
    expect(JSON.stringify(list)).not.toMatch(/@|555|SECRET|PRIVATE|close/);
  });

  it("takes contact details out of every text, also out of a role or a company", () => {
    const ctx = context();
    person(ctx, "Eve Five eve@acme.example", "CTO, eve@acme.example +1 555 010 9999", "Acme +1 555 010 9999");
    const list = doorContacts("dev-tool", ctx);
    expect(list).toHaveLength(1);
    expect(JSON.stringify(list)).not.toMatch(/@|555/);
  });

  it("gives the email address of picked people only, to that agent only", () => {
    const { ctx, ana, ben } = people();
    pickForAgent("dev-tool", ana, true, ctx);
    const list = doorContacts("dev-tool", ctx);
    expect(list.find((item) => item.personId === ana)).toMatchObject({ picked: true, email: "ana@acme.example" });
    expect(list.find((item) => item.personId === ben)).not.toHaveProperty("email");
    expect(JSON.stringify(list)).not.toMatch(/555|SECRET|PRIVATE|close/);
    expect(doorContacts("other-tool", ctx).map((item) => item.personId)).not.toContain(ana);
    expect(() => pickForAgent("other-tool", ana, true, ctx)).toThrow("You picked them for dev-tool");
    pickForAgent("dev-tool", ana, false, ctx);
    expect(JSON.stringify(doorContacts("dev-tool", ctx))).not.toContain("@");
  });

  it("leaves out anybody in an open conversation, waiting for a date, or who said no, and takes the email back", () => {
    const { ctx, ana, ben } = people();
    pickForAgent("dev-tool", ana, true, ctx);
    addHold({ personId: ana, kind: "wait", holder: "owner", until: "2026-02-01T14:00:00.000Z" }, ctx);
    expect(doorContacts("dev-tool", ctx).find((item) => item.personId === ana)).toMatchObject({ state: "hold" });
    expect(JSON.stringify(doorContacts("dev-tool", ctx))).not.toContain("@");
    expect(() => pickForAgent("dev-tool", ana, true, ctx)).toThrow("asked to wait");
    recordInteraction({ personId: ben, kind: "outbound-message", occurredAt: "2026-01-02T10:00:00.000Z", summary: "Hi", source: "test", externalRef: "2" }, ctx);
    expect(doorContacts("dev-tool", ctx).map((item) => item.personId)).toEqual([ana]);
    const dan = person(ctx, "Dan Four", "CTO", "Delta");
    expect(doorContacts("dev-tool", ctx).map((item) => item.personId)).toContain(dan);
    addHold({ personId: dan, kind: "no", holder: "owner" }, ctx);
    expect(doorContacts("dev-tool", ctx).map((item) => item.personId)).not.toContain(dan);
  });

  it("puts somebody whose company just had a fitting event first", () => {
    const { ctx, ben } = people();
    event(ctx, "Beta");
    expect(doorContacts("dev-tool", ctx)[0]).toMatchObject({ personId: ben, whyTheyFit: expect.stringContaining('2026-01-07: "Beta launches a new checkout" (https://news.example/Beta)') });
  });

  it("says free, hold or taken, and lets an agent reserve", () => {
    const { ctx, ben } = people();
    expect(askDoor(ben, "other-tool", ctx)).toEqual({ state: "free", until: null });
    expect(reserve("dev-tool", ben, undefined, ctx).until).toBe("2026-01-22T14:00:00.000Z");
    expect(askDoor(ben, "dev-tool", ctx).state).toBe("free");
    expect(askDoor(ben, "other-tool", ctx)).toEqual({ state: "hold", until: "2026-01-22T14:00:00.000Z" });
    expect(contactCheck(ben, ctx).state).toBe("hold");
    expect(() => reserve("other-tool", ben, undefined, ctx)).toThrow("on hold");
    expect(() => reserve("dev-tool", ben, "2027-01-01", ctx)).toThrow("within the next 30 days");
    expect(release("other-tool", ben, ctx)).toBe(false);
    expect(release("dev-tool", ben, ctx)).toBe(true);
    expect(askDoor(ben, "other-tool", ctx).state).toBe("free");
    expect(() => doorContacts("nobody", ctx)).toThrow('No agent "nobody"');
  });

  it("an agent's report counts for every sender, and only about its own people", () => {
    const { ctx, ana, ben } = people();
    expect(() => report("dev-tool", ben, { what: "no" }, ctx)).toThrow("did not pick");
    pickForAgent("dev-tool", ana, true, ctx);
    report("dev-tool", ana, { what: "taken" }, ctx);
    expect(askDoor(ana, null, ctx).state).toBe("taken");
    expect(askDoor(ana, "dev-tool", ctx).state).toBe("free");
    report("dev-tool", ana, { what: "no" }, ctx);
    expect(askDoor(ana, "dev-tool", ctx).state).toBe("taken");
    expect(getPerson(ana, ctx)!.name).toBe("Ana One");
  });
});
