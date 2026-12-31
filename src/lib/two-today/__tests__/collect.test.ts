import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HiringPostsSchema } from "../../config/hiring-posts.js";
import { getPerson } from "../../store/people.js";
import { datedEvents, eventPeople, companyMap, eventsWithoutSource, listRequests } from "../../store/two-today.js";
import { recordHiringPosts } from "../../store/hiring-posts.js";
import { collectFrom, runDay, runDueTwoToday } from "../collect.js";
import type { SignalProvider } from "../provider.js";
import { context, DAY, event, person } from "./fixture.js";

beforeEach(() => { vi.stubEnv("GIGRADAR_CONFIG", "/nonexistent/config.json"); });
afterEach(() => { vi.unstubAllEnvs(); });

const provider = (over: Partial<SignalProvider> = {}): SignalProvider => ({
  id: "fake", label: "Fake",
  signals: async () => [
    { ref: "1", company: "Acme", kind: "funding", headline: "Acme raised money for payments", quote: "On January 6, 2026 Acme raised money for payments", sourceUrl: "https://news.example/a", occurredOn: "2026-01-06" },
    { ref: "2", company: "Beta", kind: "launch", headline: "Beta checkout", quote: "Beta checkout", sourceUrl: null, occurredOn: null },
  ],
  people: vi.fn(async () => ({ mapUrl: "https://maps.example/acme", people: [{ ref: "a", name: "Ana One", role: "CTO", profileUrl: "https://www.linkedin.com/in/ana-one", reportsTo: "Dee Boss" }] })),
  ...over,
});
const post = {
  link: "https://social.example/posts/1", platform: "linkedin", author: "Cas Three", profileLink: "https://www.linkedin.com/in/cas-three", headline: "Founder", postedAt: "2026-01-07",
  text: "We are hiring a CTO at Gamma to rebuild our checkout.", foundBy: "owner",
  reading: {
    intent: "hiring", hiresFor: "own-company", roleId: "cto", company: "Gamma", contactWish: "none", pay: "unknown", country: null,
    quotes: [{ of: "hire", text: "We are hiring" }, { of: "role", text: "CTO" }, { of: "company", text: "Gamma" }],
  },
};

describe("collecting", () => {
  it("takes signals and asks for people only where they can be used", async () => {
    const ctx = context();
    const source = provider();
    expect(await collectFrom(source, ctx)).toBe(2);
    expect(source.people).toHaveBeenCalledTimes(1);
    expect(source.people).toHaveBeenCalledWith("Acme");
    const [event] = datedEvents("2026-01-01", DAY, ctx);
    const [who] = eventPeople(event!.id, ctx);
    expect(who!.why).toBe("reports to Dee Boss");
    expect(getPerson(who!.personId, ctx)).toMatchObject({ name: "Ana One", role: "CTO", company: { name: "Acme" } });
    expect(eventsWithoutSource("2026-01-01", ctx)).toBe(1);
    expect(await collectFrom(source, ctx)).toBe(0);
    expect(source.people).toHaveBeenCalledTimes(1);
  });

  it("gets the chart of a picked company it has none of, and again only when that is a week old", async () => {
    const ctx = context();
    person(ctx, "Ana One", "CTO", "Delta");
    event(ctx, "Delta");
    const source = provider({ signals: async () => [] });
    const run = (now = ctx.now) => runDay({ ...ctx, now }, [(work) => work(source)]);
    await run();
    expect(source.people).toHaveBeenCalledWith("Delta");
    expect(companyMap("Delta", ctx)).toMatchObject({ source: "Fake", asOf: DAY, mapUrl: "https://maps.example/acme" });
    await run();
    expect(source.people).toHaveBeenCalledTimes(1);
    ctx.db.prepare("UPDATE two_maps SET updated_at = '2025-12-20T12:00:00.000Z'").run();
    await run();
    expect(source.people).toHaveBeenCalledTimes(2);
  });

  it("gets the second company's chart when the first one fails", async () => {
    const ctx = context();
    for (const [name, company] of [["Ana One", "Delta"], ["Ben Two", "Echo"]] as const) { person(ctx, name, "CTO", company); event(ctx, company); }
    let calls = 0;
    const source = provider({ signals: async () => [], people: async () => { if (calls++ === 0) throw new Error("Not found."); return { mapUrl: null, people: [{ ref: "a", name: "Zed Nine", role: "CEO", profileUrl: null, reportsTo: null }] }; } });
    const day = await runDay(ctx, [(work) => work(source)]);
    expect(day.problems).toEqual(["Not found."]);
    expect([companyMap("Delta", ctx), companyMap("Echo", ctx)].filter(Boolean)).toHaveLength(1);
  });

  it("goes on when a source fails, and names it", async () => {
    const ctx = context();
    const day = await runDay(ctx, [async () => { throw new Error("Fake did not answer."); }, (work) => work(provider())]);
    expect(day).toMatchObject({ problems: ["Fake did not answer."], collected: 2, picked: [{ status: "suggested" }] });
  });

  it("keeps the other companies when one people lookup fails, and still names the problem", async () => {
    const ctx = context();
    const source = provider({
      signals: async () => ["Acme", "Beta"].map((company, i) => ({ ref: `${i}`, company, kind: "funding" as const, headline: `${company} raised money for payments`, quote: `${company} raised money for payments`, sourceUrl: `https://news.example/${i}`, occurredOn: "2026-01-06" })),
      people: async (company) => { if (company === "Acme") throw new Error("Two companies are called Acme."); return { mapUrl: null, people: [{ ref: "b", name: "Ben Two", role: "CTO", profileUrl: "https://www.linkedin.com/in/ben-two", reportsTo: null }] }; },
    });
    const day = await runDay(ctx, [(work) => work(source)]);
    expect(day.problems).toEqual(["Two companies are called Acme."]);
    expect(day.picked).toHaveLength(1);
  });

  it("gives the people to the event they were asked for, not to older news with the same headline", async () => {
    const ctx = context();
    const news = (ref: string, occurredOn: string) => ({ ref, company: "Acme", kind: "funding" as const, headline: "Acme raised money for payments", quote: "Acme raised money for payments", sourceUrl: "https://news.example/a", occurredOn });
    await collectFrom(provider({ signals: async () => [news("old", "2025-12-01"), news("new", "2026-01-07")] }), ctx);
    const events = datedEvents("2025-11-01", DAY, ctx);
    expect(events.map((row) => [row.occurredOn, eventPeople(row.id, ctx).length])).toEqual([["2026-01-07", 1], ["2025-12-01", 0]]);
  });

  it("uses a hiring post with its writer", async () => {
    const ctx = context();
    recordHiringPosts([post as never], { db: ctx.db, now: ctx.now, settings: HiringPostsSchema.parse({ roles: [{ id: "cto", label: "CTO" }] }) });
    const day = await runDay(ctx);
    expect(day.picked[0]).toMatchObject({ personWhy: expect.stringContaining("Cas Three wrote the post"), note: expect.stringContaining("Gamma") });
  });

  it("picks once on a working morning, only when switched on", async () => {
    const off = context();
    const run = (work: (p: SignalProvider) => Promise<number>) => work(provider());
    expect((await runDueTwoToday(off, [run])).day).toBeNull();
    const on = context({ enabled: true, holidays: ["2026-01-09"] }, off.db);
    for (const now of ["2026-01-08T11:59:00.000Z", "2026-01-09T15:00:00.000Z", "2026-01-10T15:00:00.000Z"]) expect((await runDueTwoToday({ ...on, now }, [run])).day).toBeNull();
    expect((await runDueTwoToday(on, [run])).day!.picked).toHaveLength(1);
    expect((await runDueTwoToday(on, [run])).day).toBeNull();
    expect(listRequests({}, on)).toHaveLength(1);
  });
});
