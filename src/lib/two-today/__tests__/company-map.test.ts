// Who is who at a company. All names are invented.
import { describe, expect, it } from "vitest";
import { deletePerson, getPerson } from "../../store/people.js";
import { companyMap } from "../../store/two-today.js";
import { companyChart, recordCompanyMap, shortChart, type ChartNode, type MapInput, type MapPersonInput } from "../company-map.js";
import { pickToday } from "../flow.js";
import { context, event, person } from "./fixture.js";

const input = (people: MapPersonInput[], over: Partial<MapInput> = {}): MapInput => ({ company: "Acme", source: "DealFrame", byHand: true, asOf: "2026-01-07", mapUrl: "https://maps.example/acme", leftOut: 0, people, ...over });
const drawn = (nodes: ChartNode[]): unknown[] => nodes.map((node) => [node.person.name, ...(node.guessed ? ["guessed"] : []), ...node.marks.map((mark) => `${mark.label}${mark.guessed ? "?" : ""}`), ...(node.reports.length ? [drawn(node.reports)] : [])]);
const lin = (name: string) => `https://www.linkedin.com/in/${name.toLowerCase().replace(/\W+/g, "-")}`;

describe("the chart of a company", () => {
  it("shows who leads, reports, owns, decides and can introduce, and marks guesses", () => {
    const ctx = context();
    const { people } = recordCompanyMap(input([
      { name: "Eve Top", role: "CEO", leads: true, decides: true },
      { name: "Ana One", role: "CTO", reportsTo: "Eve Top", ownsProblem: true, knownThrough: "Kim Friend" },
      { name: "Bo Two", role: "Head of Payments", reportsTo: "ana one", reportsToGuessed: true, decides: "guessed", canIntroduce: true },
      { name: "Lou Loose", role: "Advisor" },
    ]), ctx);
    const chart = companyChart("Acme Inc.", ctx, { first: people[1]!.id, second: people[2]!.id, offer: ctx.settings.offers[0] });
    expect(drawn(chart.roots)).toEqual([["Eve Top", "Leads", "Decides", [["Ana One", "Owns the problem", "Known through Kim Friend", [["Bo Two", "guessed", "Decides?", "Can introduce you"]]]]]]);
    expect(drawn(chart.loose)).toEqual([["Lou Loose"]]);
    expect(chart.roots[0]!.reports[0]!.place).toBe("first");
    expect(chart).toMatchObject({ mapUrl: "https://maps.example/acme", asOf: "2026-01-07", source: "DealFrame", total: 4 });
    expect(shortChart(chart)).toBeNull();
  });

  it("guesses the leader and the owner of the problem from roles only when no source says", () => {
    const ctx = context();
    recordCompanyMap(input([{ name: "Eve Top", role: "Co-founder & CEO" }, { name: "Vic Side", role: "Vice President Sales" }, { name: "Ana One", role: "CTO", reportsTo: "Eve Top" }, { name: "Bo Two", role: "VP Engineering", reportsTo: "Ana One" }]), ctx);
    const chart = companyChart("Acme", ctx, { first: 1, offer: ctx.settings.offers[0] });
    expect(drawn(chart.roots)).toEqual([["Eve Top", "Leads?", [["Ana One", "Owns the problem?", [["Bo Two"]]]]]]);
    expect(drawn(chart.loose)).toEqual([["Vic Side"]]);
  });

  it("without a chart says only who is known there", () => {
    const ctx = context();
    const ana = person(ctx, "Ana One", "CTO", "Acme");
    const chart = companyChart("Acme", ctx, { first: ana });
    expect(chart).toMatchObject({ source: null, roots: [], total: 1 });
    expect(chart.loose[0]!.place).toBe("first");
  });

  it("gives a boss nobody listed their own place", () => {
    const ctx = context();
    recordCompanyMap(input([{ name: "Ana One", role: "CTO", reportsTo: "Dee Boss" }, { name: "Bo Two", reportsTo: "Dee Boss" }]), ctx);
    const chart = companyChart("Acme", ctx, { first: 1 });
    expect(drawn(chart.roots)).toEqual([["Dee Boss", [["Ana One"], ["Bo Two"]]]]);
    expect(chart.roots[0]!.person.role).toBeNull();
  });

  it("refuses an unclear chart made by hand, and keeps nothing of it", () => {
    const ctx = context();
    const twins = [{ name: "Al Twin", profileUrl: lin("al-1") }, { name: "Al Twin", profileUrl: lin("al-2") }];
    expect(() => recordCompanyMap(input([...twins, { name: "Bo Two", reportsTo: "Al Twin" }]), ctx)).toThrow("Two people are called Al Twin");
    expect(() => recordCompanyMap(input([{ name: "Bo Two" }, { name: "Bo Two" }]), ctx)).toThrow("twice");
    expect(() => recordCompanyMap(input([{ name: "A B", reportsTo: "C D" }, { name: "C D", reportsTo: "A B" }]), ctx)).toThrow("circle");
    expect(() => recordCompanyMap(input([{ name: "A B", reportsTo: "A B" }]), ctx)).toThrow("themselves");
    expect(companyMap("Acme", ctx)).toBeNull();
    recordCompanyMap(input([...twins, { name: "Bo Two", reportsTo: lin("al-2") }]), ctx);
    expect(companyMap("Acme", ctx)!.people.at(-1)!.bossId).toBe(companyMap("Acme", ctx)!.people[1]!.personId);
  });

  it("does not choose between two saved people of the same name", () => {
    const ctx = context();
    const twins = ["sam-1", "sam-2"].map((slug) => ({ name: "Sam Lee", role: "CTO", profileUrl: lin(slug) }));
    recordCompanyMap(input(twins), ctx);
    expect(() => recordCompanyMap(input([{ name: "Ana One", reportsTo: "Sam Lee" }]), ctx)).toThrow("Two people called Sam Lee are saved");
    expect(recordCompanyMap(input([{ name: "Sam Lee" }]), ctx).notSaved).toEqual(["Sam Lee"]);
    const other = context();
    recordCompanyMap(input(twins, { byHand: false }), other);
    recordCompanyMap(input([{ name: "Ana One", reportsTo: "Sam Lee" }], { byHand: false }), other);
    expect(companyMap("Acme", other)!.people).toMatchObject([{ bossId: null }]);
  });

  it("takes a corrected role from a chart made by hand, not from a provider", () => {
    const ctx = context();
    const ana = person(ctx, "Ana One", "Engineer", "Acme");
    recordCompanyMap(input([{ name: "Ana One", role: "CEO", profileUrl: lin("Ana One") }], { byHand: false }), ctx);
    expect(getPerson(ana, ctx)!.role).toBe("Engineer");
    recordCompanyMap(input([{ name: "Ana One", role: "CTO", profileUrl: lin("Ana One") }]), ctx);
    expect(getPerson(ana, ctx)!.role).toBe("CTO");
  });

  it("keeps a line to somebody a provider lists twice", () => {
    const ctx = context();
    recordCompanyMap(input([{ ref: "1", name: "Al B", role: "CTO" }, { ref: "2", name: "Al B" }, { ref: "3", name: "Cy D", reportsTo: "2" }], { byHand: false }), ctx);
    const [al, cy] = companyMap("Acme", ctx)!.people;
    expect(cy!.bossId).toBe(al!.personId);
  });

  it("saves no link that only looks like LinkedIn", () => {
    const ctx = context();
    const { people } = recordCompanyMap(input([{ name: "Ana One", profileUrl: "https://evil.example/linkedin.com/in/x" }]), ctx);
    expect(getPerson(people[0]!.id, ctx)!.handles).toEqual([]);
  });

  it("leaves out a provider's unclear lines instead", () => {
    const ctx = context();
    recordCompanyMap(input([{ ref: "1", name: "A B", reportsTo: "2" }, { ref: "2", name: "C D", reportsTo: "1" }, { ref: "3", name: "E F", reportsTo: "1" }], { byHand: false }), ctx);
    expect(companyMap("Acme", ctx)!.people.map((row) => row.bossId === null)).toEqual([true, true, false]);
  });

  it("keeps a chart made by hand when a provider has another, and takes only its link", () => {
    const ctx = context();
    recordCompanyMap(input([{ name: "Ana One" }], { mapUrl: null }), ctx);
    expect(recordCompanyMap(input([{ name: "Bo Two" }], { byHand: false }), ctx).saved).toBe(false);
    expect(companyMap("Acme", ctx)).toMatchObject({ byHand: true, mapUrl: "https://maps.example/acme", people: [{ bossId: null }] });
    recordCompanyMap(input([{ name: "Bo Two" }], { mapUrl: "http://plain.example" }), ctx);
    expect(companyMap("Acme", ctx)!.mapUrl).toBeNull();
  });

  it("forgets an erased person, and the lines to them", () => {
    const ctx = context();
    const { people } = recordCompanyMap(input([{ name: "Eve Top", role: "CEO" }, { name: "Ana One", reportsTo: "Eve Top" }]), ctx);
    deletePerson(people[0]!.id, ctx);
    expect(getPerson(people[0]!.id, ctx)).toBeUndefined();
    expect(companyMap("Acme", ctx)!.people).toMatchObject([{ personId: people[1]!.id, bossId: null }]);
  });

  it("shortens a big chart to the people who matter and the line above them", () => {
    const ctx = context();
    const { people } = recordCompanyMap(input([
      { name: "Eve Top", role: "CEO", leads: true }, { name: "Mid Way", role: "COO", reportsTo: "Eve Top" }, { name: "Ana One", role: "CTO", reportsTo: "Mid Way" },
      ...Array.from({ length: 20 }, (_, i) => ({ name: `Dev ${String.fromCharCode(65 + i)}`, role: "Developer", reportsTo: "Ana One" })),
    ]), ctx);
    const short = shortChart(companyChart("Acme", ctx, { first: people[2]!.id }))!;
    expect(drawn(short.roots)).toEqual([["Eve Top", "Leads", [["Mid Way", [["Ana One"]]]]]]);
    expect(short.roots[0]!.reports[0]!.reports[0]!.hidden).toBe(20);
  });

  it("picks the person the chart names as owner, over a role that only sounds right", () => {
    const ctx = context();
    recordCompanyMap(input([{ name: "Ana One", role: "CTO", profileUrl: lin("Ana One") }, { name: "Pia Owner", role: "Director of Money Movement", profileUrl: lin("Pia Owner"), ownsProblem: true, knownThrough: "Kim Friend" }]), ctx);
    event(ctx, "Acme");
    const [request] = pickToday(ctx).picked;
    expect(getPerson(request!.personId, ctx)!.name).toBe("Pia Owner");
    expect(request).toMatchObject({ sharedConnection: "Kim Friend", personWhy: expect.stringContaining("owns this problem") });
    expect(getPerson(request!.secondPersonId!, ctx)!.name).toBe("Ana One");
  });
});
