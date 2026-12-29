// Career fairs and hiring events in the In person tab (#461, PANT-3983), on
// invented fixtures (example.test).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { recordNetworkingMail } from "../../inbox/networking.js";
import { fairOpenings } from "../../in-person/openings.js";
import { readInPersonSettings } from "../../in-person/settings.js";
import { importEvents, parseCalendarFeed, parseEventPage } from "../../in-person/sources.js";
import { inPersonView } from "../../in-person/view.js";
import { recordScan } from "../gigs.js";
import { addInPersonEvent, listInPersonEvents, setInPersonStage, updateInPersonEvent } from "../in-person.js";
import { listNetworkingOpportunities, looksLikeCareerFair } from "../networking.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("career-fairs");
const fixture = (name: string) => readFileSync(new URL(`../../in-person/__tests__/fixtures/${name}`, import.meta.url), "utf8");
const page = () => parseEventPage(fixture("career-fair-page.html"), "https://events.example.test/fairs/spring-2026");
const feed = () => parseCalendarFeed(fixture("career-fair-feed.ics"), "https://jobs.example.test/calendar.ics");
const before = Date.parse("2026-03-01T09:00:00Z");
const home = { city: "Port Example", lat: 40, lng: -75 };

describe("career fairs", () => {
  it("names a fair from its title, not a newsletter or a meetup", () => {
    expect(looksLikeCareerFair("Port Example Spring Career Fair")).toBe(true);
    expect(looksLikeCareerFair("Far Valley Hiring Expo")).toBe(true);
    expect(looksLikeCareerFair("Hiring blitz at the warehouse")).toBe(true);
    expect(looksLikeCareerFair("Harbor Founders Breakfast")).toBe(false);
    expect(looksLikeCareerFair("Careers newsletter: March")).toBe(false);
  });

  it("adds a fair from a link with local time, place, cost, sign-up link, stage and employers", () => {
    const opts = { db: temp.db(), now: before };
    const [fair] = page();
    expect(fair).toMatchObject({
      kind: "career-fair", title: "Port Example Spring Career Fair", startsAt: "2026-03-18T10:00:00.000Z",
      venue: "Harbor Hall", address: "1 Quay Road, Port Example, XE", lat: 40.01, lng: -75.01, cost: "Free", paid: false,
      employers: ["Harbor Health Co.", "Example Robotics", "Quay Analytics"],
    });
    const result = importEvents([{ ...fair!, timeZone: "Europe/Lisbon" }], opts);
    expect(result).toMatchObject({ added: 1, merged: 0 });
    const [event] = listInPersonEvents(opts);
    expect(event).toMatchObject({
      kind: "career-fair", timeZone: "Europe/Lisbon", startsAt: "2026-03-18T10:00:00.000Z", venue: "Harbor Hall",
      cost: "Free", paid: false, signUpUrl: "https://events.example.test/fairs/spring-2026", stage: "found",
    });
    expect(listNetworkingOpportunities(opts)[0]).toMatchObject({ kind: "career-fair" });
    const view = inPersonView({ ...opts, settings: { home, radiusMiles: 25 } });
    expect(view.comingUp.map((e) => e.id)).toEqual([event!.id]);
    expect(view.nextUp?.nextAction).toBe("Register on the fair's site if you want to go, then mark Going.");
    setInPersonStage(event!.id, "going", {}, opts);
    expect(inPersonView({ ...opts, settings: { home, radiusMiles: 25 } }).nextUp?.nextAction).toMatch(/employers attending.*resume/);
    expect(view.comingUp[0]!.distanceNote).toBe("0.9 mi from Port Example, limit 25 mi");
  });

  it("keeps the same fair from a feed and a page as one row, unions employers and never downgrades the kind", () => {
    const opts = { db: temp.db(), now: before };
    const fromFeed = feed();
    expect(fromFeed.map((e) => [e.title, e.kind, e.lat])).toEqual([
      ["Port Example Spring Career Fair", "career-fair", 40.01], ["Far Valley Hiring Expo", "career-fair", 41.5],
    ]);
    importEvents([fromFeed[0]!], opts);
    const merged = importEvents(page(), opts);
    expect(merged).toMatchObject({ added: 0, merged: 1 });
    const again = addInPersonEvent({ title: "Port Example Spring Career Fair", startsAt: "2026-03-18T10:00:00.000Z", venue: "Harbor Hall", employers: ["Example Robotics", "Dock Logistics"] }, opts);
    expect(again.merged).toBe(true);
    const events = listInPersonEvents(opts);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "career-fair", cost: "Free", venue: "Harbor Hall, 1 Quay Road, Port Example", lat: 40.01 });
    expect(events[0]!.employers).toEqual(expect.arrayContaining(["Example Robotics", "Quay Analytics", "Harbor Health Co."]));
    expect(events[0]!.employers.filter((e) => e === "Example Robotics")).toHaveLength(1);
  });

  it("lists a fair beyond the radius under elsewhere, not coming up", () => {
    const opts = { db: temp.db(), now: before };
    importEvents(feed(), opts);
    const view = inPersonView({ ...opts, settings: { home, radiusMiles: 25 } });
    expect(view.comingUp.map((e) => e.title)).toEqual(["Port Example Spring Career Fair"]);
    expect(view.elsewhere).toMatchObject([{ title: "Far Valley Hiring Expo", outsideRadius: true, distanceNote: "104 mi from Port Example, beyond your 25 mi radius" }]);
    const unmeasured = addInPersonEvent({ title: "Dock Jobs Fair", startsAt: "2026-03-22T10:00:00.000Z", venue: "Somewhere Hall" }, opts).event;
    const later = inPersonView({ ...opts, settings: { home, radiusMiles: 25 } });
    expect(later.comingUp.find((e) => e.id === unmeasured.id)?.distanceNote).toMatch(/distance unknown/);
    updateInPersonEvent(unmeasured.id, { lat: 40.5, lng: -75 }, opts);
    const measured = inPersonView({ ...opts, settings: { home, radiusMiles: 25 } });
    expect(measured.elsewhere.map((e) => e.id)).toContain(unmeasured.id);
    expect(() => updateInPersonEvent(unmeasured.id, { lat: 120, lng: 0 }, opts)).toThrow();
  });

  it("links the fair's employers to their local openings, leaving remote, ignored and other employers' gigs out", () => {
    const db = temp.db();
    recordScan([{ sourceId: "exampleboard", gigs: [
      { sourceId: "exampleboard", externalId: "r1", title: "Robot Technician", company: "Example Robotics Inc.", url: "https://jobs.example.test/r1", location: "Port Example" },
      { sourceId: "exampleboard", externalId: "r2", title: "Remote Robotics Engineer", company: "Example Robotics", url: "https://jobs.example.test/r2", remote: true },
      { sourceId: "exampleboard", externalId: "q1", title: "Data Analyst", company: "Unrelated Co", url: "https://jobs.example.test/q1" },
    ] }], { db, now: at(0) });
    const map = fairOpenings([{ id: 7, employers: ["Example Robotics", "Quay Analytics"] }], { db });
    expect(map.get(7)).toEqual([
      { name: "Example Robotics", openings: [expect.objectContaining({ title: "Robot Technician", location: "Port Example", key: "exampleboard:r1" })] },
      { name: "Quay Analytics", openings: [] },
    ]);
    expect(fairOpenings([{ id: 8, employers: [] }], { db }).get(8)).toEqual([]);
  });

  it("reads the radius from the owner's groups, with the tab's own radius winning", () => {
    const base = { profile: { homeBase: { city: "Port Example", lat: 40, lng: -75 } }, groups: [{ needs: { radiusMiles: 20 } }, { needs: { radiusMiles: 35 } }] };
    expect(readInPersonSettings(base)).toEqual({ home, radiusMiles: 35, radiusSource: "groups" });
    expect(readInPersonSettings({ ...base, inPerson: { radiusMiles: 10, area: "Port Example" } }))
      .toMatchObject({ home, radiusMiles: 10, radiusSource: "in-person", area: "Port Example" });
    expect(readInPersonSettings({ groups: [] })).toEqual({});
  });

  it("does not record career-fair marketing mail as a fair", () => {
    const opts = { db: temp.db(), rawConfig: { accounts: [] } };
    recordNetworkingMail("owner@studio.example.test", [{
      id: "m1", threadId: "m1", receivedAt: Date.parse(at(0)), subject: "Career fair season: 40 employers are hiring",
      sender: "Jobs Digest <news@digest.example.test>", body: "Unsubscribe any time.", mailingList: true,
    }], (id) => `https://mail.example.test/#all/${id}`, opts);
    expect(listNetworkingOpportunities(opts).filter((o) => o.kind === "career-fair")).toEqual([]);
  });
});
