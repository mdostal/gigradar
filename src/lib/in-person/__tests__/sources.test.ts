// In person event sources (#727) on invented fixtures (example.test).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { addInPersonEvent, listInPersonEvents } from "../../store/in-person.js";
import { at, useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { importEvents, parseCalendarFeed, parseEventPage } from "../sources.js";

const temp = useTempDb("in-person-sources");
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const FEED = "https://calendar.example.test/port-example-tech.ics";
const PAGE = "https://www.events.example.test/harbor/breakfast/";

describe("community calendar feed", () => {
  it("reads every dated, not cancelled event with its zone, place, link and organizer", () => {
    const events = parseCalendarFeed(fixture("community-feed.ics"), FEED);
    expect(events.map((e) => e.title)).toEqual(["Harbor Founders Breakfast", "Data Folks Drinks", "January Retro Night"]);
    expect(events[0]).toMatchObject({
      startsAt: "2026-03-10T08:00:00.000Z", endsAt: "2026-03-10T09:30:00.000Z", timeZone: "Europe/Lisbon",
      venue: "Pier Room, 4 Dock Lane, Port Example", url: "https://events.example.test/harbor/breakfast",
      organizer: "Harbor Founders", platform: "calendar.example.test",
      sourceRef: `feed:${FEED}#harbor-breakfast-2026-03@calendar.example.test`,
    });
  });

  it("imports upcoming events once, skips past ones, and a re-import changes nothing", () => {
    const opts = { db: temp.db(), now: Date.parse(at(0)) };
    const events = parseCalendarFeed(fixture("community-feed.ics"), FEED);
    expect(importEvents(events, opts)).toMatchObject({ added: 2, merged: 0, skippedPast: 1 });
    expect(importEvents(events, opts)).toMatchObject({ added: 0, merged: 2, skippedPast: 1 });
    const listed = listInPersonEvents(opts);
    expect(listed).toHaveLength(2);
    expect(listed.every((e) => e.stage === "found" && e.history[0]?.by === "source" && !e.fromCalendar)).toBe(true);
  });
});

describe("event page (schema.org JSON-LD)", () => {
  it("reads the Event with place, organizer and cost, and marks paid events", () => {
    const [breakfast, crit] = parseEventPage(fixture("event-page.html"), PAGE, { timeZone: "Europe/Lisbon" });
    expect(breakfast).toMatchObject({
      title: "Harbor Founders Breakfast", startsAt: "2026-03-10T08:00:00.000Z", endsAt: "2026-03-10T09:30:00.000Z",
      venue: "Pier Room", address: "4 Dock Lane, Port Example, XE", organizer: "Harbor Founders",
      cost: "EUR 15", paid: true, platform: "events.example.test", sourceRef: "page:https://events.example.test/harbor/breakfast",
    });
    expect(crit).toMatchObject({ title: "Remote Design Crit", startsAt: "2026-03-11T17:00:00.000Z", venue: null, cost: "Free", paid: false,
      notes: expect.stringContaining("Online") });
    expect(crit!.sourceRef).not.toBe(breakfast!.sourceRef);
    expect(parseEventPage("<html><script type=\"application/ld+json\">{not json</script></html>", PAGE)).toEqual([]);
  });

  it("keeps several events listed on one page as separate rows, and saves the rest when one fails", () => {
    const page = (events: object[]) => `<script type="application/ld+json">${JSON.stringify(events)}</script>`;
    const listed = parseEventPage(page([
      { "@type": "Event", name: "Venue Quiz", startDate: "2026-03-12T19:00:00Z", location: { "@type": "Place", name: "Cellar" } },
      { "@type": "Event", name: "Venue Jazz", startDate: "2026-03-12T20:00:00Z", location: { "@type": "Place", name: "Cellar" } },
    ]), "https://venue.example.test/whats-on");
    expect(new Set(listed.map((e) => e.sourceRef)).size).toBe(2);
    const opts = { db: temp.db(), now: Date.parse(at(0)) };
    const result = importEvents([...listed, { ...listed[0]!, title: "No date", sourceRef: "page:bad", startsAt: "soon" }], opts);
    expect(result).toMatchObject({ added: 2, failed: [{ title: "No date", error: expect.stringContaining("start") }] });
    expect(listInPersonEvents(opts)).toHaveLength(2);
  });

  it("keeps an event with its own link as one row when it moves to another day", () => {
    const page = (start: string) => `<script type="application/ld+json">${JSON.stringify({
      "@type": "Event", name: "Rust Hack Night", startDate: start, url: "https://events.example.test/rust/42",
      location: { "@type": "Place", name: "Loft" } })}</script>`;
    const opts = { db: temp.db(), now: Date.parse(at(0)) };
    importEvents(parseEventPage(page("2026-03-10T18:00:00Z"), PAGE), opts);
    expect(importEvents(parseEventPage(page("2026-03-12T18:00:00Z"), PAGE), opts)).toMatchObject({ added: 0, merged: 1 });
    expect(listInPersonEvents(opts)).toHaveLength(1);
  });

  it("keeps the page, feed and hand-added versions of one event as one row", () => {
    const opts = { db: temp.db(), now: Date.parse(at(0)) };
    const { event } = addInPersonEvent({ title: "Harbor Founders Breakfast", startsAt: "2026-03-10T08:00:00.000Z" }, opts);
    importEvents(parseCalendarFeed(fixture("community-feed.ics"), FEED).slice(0, 1), opts);
    const result = importEvents(parseEventPage(fixture("event-page.html"), PAGE).slice(0, 1), opts);
    expect(result).toMatchObject({ added: 0, merged: 1, ids: [event.id] });
    const [row] = listInPersonEvents(opts);
    expect(listInPersonEvents(opts)).toHaveLength(1);
    expect(row).toMatchObject({ id: event.id, venue: "Pier Room, 4 Dock Lane, Port Example", cost: "EUR 15", paid: true });
    expect(row!.aliases).toHaveLength(2);
  });
});
