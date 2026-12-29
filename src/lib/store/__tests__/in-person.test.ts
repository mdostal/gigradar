// In person events (#727) on invented fixtures (example.test).
import { describe, expect, it } from "vitest";
import { recordNetworkingMail } from "../../inbox/networking.js";
import { eventIcs, inPersonView, placeLabel } from "../../in-person/view.js";
import { listApplicationDue } from "../application-due.js";
import {
  addInPersonEvent, deriveStage, getInPersonEvent, inPersonResults, listInPersonEvents, listNetworkingGroups,
  recordPeopleMet, saveNetworkingGroup, setInPersonStage, updateInPersonEvent,
} from "../in-person.js";
import { listNetworkingOpportunities, recordNetworkingOpportunity, updateNetworkingOpportunity } from "../networking.js";
import { listPeople } from "../people.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("in-person");
const DAY = 24 * 60;
const mailbox = "owner@studio.example.test";
const rawConfig = { accounts: [] };

const invite = (start: string, end: string) => [
  "BEGIN:VCALENDAR", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:evt-77@events.example.test",
  "SUMMARY:Harbor Founders Breakfast", `DTSTART:${start}`, `DTEND:${end}`,
  "LOCATION:Pier Room\\, 4 Dock Lane\\, Port Example", "ORGANIZER;CN=Mira Host:mailto:mira@events.example.test",
  "END:VEVENT", "END:VCALENDAR",
].join("\r\n");

describe("In person events", () => {
  it("adds an event from a link with local time, place, cost, sign-up link and stage", () => {
    const opts = { db: temp.db() };
    const { event, merged } = addInPersonEvent({
      title: "Harbor Founders Breakfast", startsAt: at(7 * DAY), endsAt: at(7 * DAY + 90), timeZone: "Europe/Lisbon",
      url: "https://www.events.example.test/harbor/breakfast/?utm_source=mail", venue: "Pier Room", address: "4 Dock Lane, Port Example",
      cost: "EUR 15", paid: true, organizer: "Harbor Founders",
    }, opts);
    expect(merged).toBe(false);
    expect(event).toMatchObject({
      sourceRef: `link:https://events.example.test/harbor/breakfast|${at(7 * DAY)}`, platform: "events.example.test",
      startsAt: at(7 * DAY), timeZone: "Europe/Lisbon", venue: "Pier Room", cost: "EUR 15", paid: true,
      signUpUrl: "https://www.events.example.test/harbor/breakfast/?utm_source=mail", stage: "found", checkReason: null,
      history: [{ stage: "found", by: "owner" }],
    });
    const view = inPersonView({ ...opts, now: Date.parse(at(0)) });
    expect(view.nextUp).toMatchObject({ id: event.id, nextAction: expect.stringContaining("cost") });
    expect(view.comingUp.map((e) => e.id)).toEqual([event.id]);
  });

  it("records stage changes, needs a reason to pass, and writes status for the older tools", () => {
    const opts = { db: temp.db() };
    const { event } = addInPersonEvent({ title: "Design Guild Social", startsAt: at(DAY), venue: "Guild Hall" }, opts);
    const now = Date.parse(at(0));
    expect(() => setInPersonStage(event.id, "passed", {}, { ...opts, now })).toThrow(/why/);
    setInPersonStage(event.id, "going", {}, { ...opts, now });
    setInPersonStage(event.id, "going", {}, { ...opts, now });
    const went = setInPersonStage(event.id, "went", {}, { ...opts, now: Date.parse(at(DAY + 180)) });
    expect(went).toMatchObject({ stage: "went", outcome: "met", followUpAt: at(3 * DAY) });
    const done = setInPersonStage(event.id, "followed-up", { outcome: "lead" }, { ...opts, now: Date.parse(at(3 * DAY)) });
    expect(done).toMatchObject({ stage: "followed-up", followUpAt: null, outcome: "lead" });
    expect(done.history.map((h) => h.stage)).toEqual(["found", "going", "went", "followed-up"]);
    expect(listNetworkingOpportunities(opts)[0]).toMatchObject({ status: "done", outcome: "lead" });
    const { event: other } = addInPersonEvent({ title: "Late Night Pitch", startsAt: at(2 * DAY), venue: "Cellar" }, opts);
    expect(setInPersonStage(other.id, "passed", { reason: "Clashes with family dinner" }, opts))
      .toMatchObject({ stage: "passed", passReason: "Clashes with family dinner", history: [{}, { stage: "passed", note: "Clashes with family dinner" }] });
    expect(listNetworkingOpportunities(opts).find((o) => o.id === other.id)).toMatchObject({ status: "dismissed" });
  });

  it("keeps mail, calendar and link versions of one event as one row, without overwriting the owner", () => {
    const opts = { db: temp.db(), rawConfig };
    const { event } = addInPersonEvent({
      title: "Harbor Founders Breakfast", startsAt: "2026-03-10T08:00:00.000Z", url: "https://events.example.test/harbor/breakfast",
      venue: "Pier Room (upstairs)",
    }, opts);
    recordNetworkingMail(mailbox, [{
      id: "m1", threadId: "t1", receivedAt: Date.parse(at(0)), subject: "Event invitation: Harbor Founders Breakfast",
      sender: "Mira Host <mira@events.example.test>", body: "You're invited to our event.",
      calendar: invite("20260310T080000Z", "20260310T093000Z"),
    }], (id) => `https://mail.example.test/#all/${id}`, opts);
    const again = addInPersonEvent({
      title: "Harbor Founders Breakfast", startsAt: "2026-03-10T08:00:00.000Z",
      url: "https://www.events.example.test/harbor/breakfast/?utm_campaign=x",
    }, opts);
    expect(again.merged).toBe(true);
    const events = listInPersonEvents(opts);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      id: event.id, venue: "Pier Room (upstairs)", endsAt: "2026-03-10T09:30:00.000Z", fromCalendar: true,
      people: [{ name: "Mira Host" }],
    });
    expect(events[0]!.aliases).toHaveLength(1);
  });

  it("keeps a series sharing one link, and two events at one time in different places, apart", () => {
    const opts = { db: temp.db() };
    const url = "https://events.example.test/groups/data-folks";
    const first = addInPersonEvent({ title: "Data Folks Drinks", startsAt: at(DAY), url, venue: "Tap House" }, opts);
    const second = addInPersonEvent({ title: "Data Folks Drinks", startsAt: at(8 * DAY), url, venue: "Tap House" }, opts);
    expect(second.merged).toBe(false);
    const elsewhere = addInPersonEvent({ title: "Data Folks Drinks", startsAt: at(DAY), venue: "Harbor Hall" }, opts);
    expect(elsewhere.merged).toBe(false);
    const loose = addInPersonEvent({ title: "Data Leaders Breakfast Roundtable", startsAt: at(DAY + 30) }, opts);
    expect(loose.merged).toBe(false);
    expect(addInPersonEvent({ title: "Data Folks Drinks", startsAt: at(DAY), url, venue: "Tap House" }, opts))
      .toMatchObject({ merged: true, event: { id: first.event.id } });
    expect(listInPersonEvents(opts)).toHaveLength(4);
  });

  it("refuses an unknown time zone and reads a bad stored one as unset", () => {
    const opts = { db: temp.db() };
    expect(() => addInPersonEvent({ title: "Zone Test", startsAt: at(DAY), timeZone: "Mars/Olympus" }, opts)).toThrow(/time zone/i);
    const { event } = addInPersonEvent({ title: "Zone Test", startsAt: at(DAY), timeZone: "Europe/Lisbon" }, opts);
    expect(() => updateInPersonEvent(event.id, { timeZone: "Mars/Olympus" }, opts)).toThrow(/time zone/i);
    temp.db().prepare("UPDATE networking_opportunities SET time_zone = 'Mars/Olympus' WHERE id = ?").run(event.id);
    expect(getInPersonEvent(event.id, opts)).toMatchObject({ timeZone: null });
    expect(() => inPersonView({ ...opts, now: Date.parse(at(0)) })).not.toThrow();
  });

  it("puts a newsletter-like mail with no date or place under Check this, not Coming up", () => {
    const opts = { db: temp.db(), rawConfig };
    recordNetworkingMail(mailbox, [{
      id: "n1", threadId: "n1", receivedAt: Date.parse(at(0)), subject: "Community event roundup: this month in Port Example",
      sender: "News <hello@news.example.test>", body: "Ten community events you might like.",
    }], (id) => `https://mail.example.test/#all/${id}`, opts);
    const view = inPersonView({ ...opts, now: Date.parse(at(-60)) });
    expect(view.comingUp).toEqual([]);
    expect(view.nextUp).toBeNull();
    expect(view.check).toMatchObject([{ dateKnown: false, checkReason: expect.stringContaining("newsletter") }]);
  });

  it("after the event asks who was met, saves them as people and puts the follow-up in the daily brief", () => {
    const opts = { db: temp.db() };
    const { event } = addInPersonEvent({ title: "Data Folks Drinks", startsAt: at(0), endsAt: at(120), venue: "Taproom" }, opts);
    setInPersonStage(event.id, "going", {}, opts);
    expect(inPersonView({ ...opts, now: Date.parse(at(180)) }).after.map((e) => e.id)).toEqual([event.id]);
    const met = recordPeopleMet(event.id, [
      { name: "Rowan Pell", email: "rowan@co.example.test", note: "Runs a small data team", promised: "Send the case study" },
      { name: "Ines Varga" },
    ], { followUpAt: at(2 * DAY) }, { ...opts, now: Date.parse(at(180)) });
    expect(met).toMatchObject({ stage: "went", followUpAt: at(2 * DAY), people: [
      { name: "Ines Varga", note: null }, { name: "Rowan Pell", note: "Runs a small data team", promised: "Send the case study" },
    ] });
    expect(listPeople({}, opts).map((p) => p.name).sort()).toEqual(["Ines Varga", "Rowan Pell"]);
    expect(listApplicationDue({}, Date.parse(at(2 * DAY + 1)), opts)).toContainEqual(expect.objectContaining({ kind: "networking-follow-up" }));
    expect(inPersonResults({ ...opts, now: Date.parse(at(2 * DAY + 1)) })).toMatchObject({ attended: 1, peopleMet: 2, followUpsDue: 1 });
  });

  it("reads the stage of rows recorded before #727 from status and outcome", () => {
    const opts = { db: temp.db() };
    expect(deriveStage({ status: "open", outcome: null })).toBe("found");
    expect(deriveStage({ status: "done", outcome: "met" })).toBe("went");
    expect(deriveStage({ status: "done", outcome: "application" })).toBe("followed-up");
    expect(deriveStage({ status: "dismissed", outcome: null })).toBe("passed");
    const old = recordNetworkingOpportunity({ sourceRef: "legacy-1", kind: "event", platform: "email", title: "Old roundtable", date: at(0) }, opts);
    opts.db.prepare("UPDATE networking_opportunities SET stage = NULL, status = 'done', outcome = 'lead' WHERE id = ?").run(old.id);
    expect(getInPersonEvent(old.id, opts)).toMatchObject({ stage: "followed-up", stageDerived: true, outcome: "lead" });
    expect(inPersonResults(opts).leads).toMatchObject([{ id: old.id, outcome: "lead" }]);
  });

  it("reads whether the date of an event recorded before #727 is its own", () => {
    const db = temp.db();
    db.exec(`CREATE TABLE networking_opportunities (
      id INTEGER PRIMARY KEY, source_ref TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
      platform TEXT NOT NULL, title TEXT NOT NULL, date TEXT NOT NULL, url TEXT,
      follow_up_at TEXT, status TEXT NOT NULL DEFAULT 'open', outcome TEXT, gig_key TEXT)`);
    const insert = db.prepare("INSERT INTO networking_opportunities (source_ref, kind, platform, title, date, follow_up_at) VALUES (?, 'event', 'mail', ?, ?, ?)");
    insert.run(JSON.stringify(["mail", mailbox, "t1", "event"]), "From an invite", "2026-03-10T08:00:00.000Z", "2026-03-11T08:00:00.000Z");
    insert.run(JSON.stringify(["mail", mailbox, "t2", "event"]), "Dated by arrival", "2026-03-02T09:00:00.000Z", null);
    insert.run("manual:legacy", "Typed in", "2026-03-12T18:00:00.000Z", null);
    const byTitle = Object.fromEntries(listInPersonEvents({ db }).map((e) => [e.title, e.dateKnown]));
    expect(byTitle).toEqual({ "From an invite": true, "Dated by arrival": false, "Typed in": true });
  });

  it("closes an event's follow-up when the older tool marks it done, and gives a dismissal a reason", () => {
    const opts = { db: temp.db() };
    const { event } = addInPersonEvent({ title: "Ops Breakfast", startsAt: at(DAY), venue: "Depot" }, opts);
    setInPersonStage(event.id, "went", {}, { ...opts, now: Date.parse(at(DAY + 120)) });
    updateNetworkingOpportunity(event.id, { status: "done" }, opts);
    expect(getInPersonEvent(event.id, opts)).toMatchObject({ stage: "followed-up" });
    updateNetworkingOpportunity(event.id, { status: "open" }, opts);
    expect(getInPersonEvent(event.id, opts)).toMatchObject({ stage: "went" });
    updateNetworkingOpportunity(event.id, { status: "dismissed" }, opts);
    expect(getInPersonEvent(event.id, opts)).toMatchObject({ stage: "passed", passReason: expect.stringContaining("Dismissed") });
  });

  it("moves an event with no stage yet when the older tool marks it done", () => {
    const opts = { db: temp.db() };
    const { event } = addInPersonEvent({ title: "Ops Supper", startsAt: at(DAY), venue: "Depot" }, opts);
    temp.db().prepare("UPDATE networking_opportunities SET stage = NULL WHERE id = ?").run(event.id);
    updateNetworkingOpportunity(event.id, { followUpAt: at(2 * DAY) }, opts);
    expect(getInPersonEvent(event.id, opts)).toMatchObject({ stage: "found" });
    updateNetworkingOpportunity(event.id, { status: "done", outcome: "met" }, opts);
    expect(getInPersonEvent(event.id, opts)).toMatchObject({ stage: "followed-up" });
  });

  it("keeps the stage in step when the older networking tool changes status", () => {
    const opts = { db: temp.db() };
    const { event } = addInPersonEvent({ title: "Ops Meetup", startsAt: at(DAY), venue: "Depot" }, opts);
    setInPersonStage(event.id, "going", {}, opts);
    updateNetworkingOpportunity(event.id, { followUpAt: at(2 * DAY) }, opts);
    expect(getInPersonEvent(event.id, opts)).toMatchObject({ stage: "going" });
    updateNetworkingOpportunity(event.id, { status: "done", outcome: "lead" }, opts);
    expect(getInPersonEvent(event.id, opts)).toMatchObject({ stage: "followed-up", stageDerived: false });
    updateNetworkingOpportunity(event.id, { status: "dismissed" }, opts);
    const passed = getInPersonEvent(event.id, opts)!;
    expect(passed.stage).toBe("passed");
    expect(passed.history.map((h) => [h.stage, h.by])).toEqual([["found", "owner"], ["going", "owner"], ["followed-up", "agent"], ["passed", "agent"]]);
  });

  it("flags clashes with another Going event and lists groups with the last event attended", () => {
    const opts = { db: temp.db() };
    const a = addInPersonEvent({ title: "Product Circle", startsAt: at(DAY), venue: "Loft", groupName: "Product Circle" }, opts).event;
    const b = addInPersonEvent({ title: "Typescript Evening", startsAt: at(DAY + 60), venue: "Library" }, opts).event;
    setInPersonStage(a.id, "going", {}, opts);
    const view = inPersonView({ ...opts, now: Date.parse(at(0)) });
    expect(view.comingUp.find((e) => e.id === b.id)!.clashes).toMatchObject([{ kind: "event", eventId: a.id }]);
    saveNetworkingGroup({ name: "Product Circle", schedule: "First Tuesday" }, opts);
    setInPersonStage(a.id, "went", {}, { ...opts, now: Date.parse(at(DAY + 200)) });
    expect(listNetworkingGroups({ ...opts, now: Date.parse(at(2 * DAY)) })).toMatchObject([
      { name: "Product Circle", schedule: "First Tuesday", lastAttended: { id: a.id } },
    ]);
  });

  it("sorts places by the owner's area and travel cities, and writes an .ics file", () => {
    const settings = { area: "Port Example", travelCities: ["Hill Town"] };
    expect(placeLabel({ venue: "Pier Room", address: "4 Dock Lane, Port Example" }, settings)).toBe("Port Example");
    expect(placeLabel({ venue: "Barn", address: "Far Valley" }, settings)).toBe("");
    expect(placeLabel({ venue: "Barn", address: null }, {})).toBeNull();
    const opts = { db: temp.db() };
    const { event } = addInPersonEvent({ title: "Harbor, Breakfast", startsAt: at(DAY), venue: "Pier Room", url: "https://events.example.test/x" }, opts);
    const edited = updateInPersonEvent(event.id, { address: "Far Valley" }, opts);
    expect(inPersonView({ ...opts, now: Date.parse(at(0)), settings }).elsewhere.map((e) => e.id)).toEqual([edited.id]);
    const ics = eventIcs(edited, Date.parse(at(0)));
    expect(ics).toContain("SUMMARY:Harbor\\, Breakfast\r\n");
    expect(ics).toContain("DTSTART:20260303T090000Z");
    expect(ics).toContain(`UID:in-person-${event.id}@gigradar`);
  });
});
