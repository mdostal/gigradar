// The buttons of Two for today, from the form to the saved record.
// All names and values are invented fixtures.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const went = vi.hoisted(() => ({ to: "" }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { went.to = to; } }));

import { readRawConfig, saveConfig } from "@/lib/config/save";
import { closeDb, getDb } from "@/lib/store/db";
import { upsertPerson } from "@/lib/store/people";
import { listRequests, recordEvents } from "@/lib/store/two-today";
import { twoTodayContext } from "@/lib/two-today/context";
import { giveContacts, givenContacts, nextContacts } from "@/lib/two-today/door";
import { pickToday, waitsForAnswer } from "@/lib/two-today/flow";
import { approveAction, approveWelcomeAction, saveSettingsAction, stepAction, takeBackAction } from "../actions";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-two-actions-"));
  vi.stubEnv("XDG_DATA_HOME", dir);
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-08T15:00:00Z") });
  expect(saveConfig({ profile: { name: "Test Owner", roles: ["CTO"], skills: ["TypeScript"], timezone: "America/New_York" }, 
    groups: [{ id: "g1", label: "CTO", needs: { engagementProfiles: [{ id: "p1", label: "Hourly", types: ["contract"], minRate: 150, highRate: 250, maxHours: 20, maxHoursAtHighRate: 40, rateUnit: "hour" }], freshStageOnly: false, remoteOnly: true }, roleArea: { coreTitles: ["cto"], keywords: [], redKeywords: [] } }],
    sources: [{ id: "braintrust", enabled: true }] } as never)).toEqual(expect.objectContaining({ ok: true }));
});
afterEach(() => {
  closeDb();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const form = (fields: Record<string, string | number>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, String(value));
  return data;
};
const message = () => decodeURIComponent(went.to.split("=").slice(1).join("="));
const SETTINGS = {
  perDay: 2, minimumScore: 40, maxAgeDays: 21, group: "I work with a small group.", weeklyTotal: 20, weeklyDaily: 10, weeklyApplications: 5, weeklyHeld: 5,
  welcomeAfterWorkingDays: 2, holidays: "", noteMaxLength: 200, minimumResults: 10, dealframeKey: "env:DEALFRAME_API_KEY", dailyActionLimit: 0,
  offerCount: 2, "offer0.id": "", "offer0.label": "Payment systems", "offer0.words": "payments, checkout", "offer0.help": "moving payments safely", "offer0.proof": "", "offer0.owners": "CTO", "offer1.label": "",
  agentCount: 2, "agent0.id": "", "agent0.label": "Dev Tool", "agent0.product": "A tool", "agent0.roles": "CTO", "agent0.words": "", "agent1.label": "",
};
const only = () => listRequests({})[0]!;
/** What the page posts with every button. */
const shown = (id: number) => {
  const { personId, channel, updatedAt } = listRequests({}).find((request) => request.id === id)!;
  return { id, personId, channel, updatedAt };
};

async function picked() {
  await saveSettingsAction(form(SETTINGS));
  expect(went.to).toMatch(/^\/two\?saved=/);
  const personId = upsertPerson({ name: "Ada Example", role: "CTO", company: { name: "Northwind" }, handles: [{ channel: "linkedin", handle: "https://www.linkedin.com/in/ada-example" }, { channel: "email", handle: "ada@example.test" }] }).id;
  recordEvents([{ company: "Northwind", kind: "launch", headline: "Northwind launches a new checkout", quote: "A new checkout for payments.", sourceUrl: "https://news.example/1", sourceName: "Example News", occurredOn: "2026-01-07", provider: "fixture" }]);
  pickToday(twoTodayContext());
  expect(only().personId).toBe(personId);
  return personId;
}

describe("settings", () => {
  it("saves offers and agents with ids of their own, and keeps an id when the name changes", async () => {
    await saveSettingsAction(form(SETTINGS));
    const saved = readRawConfig().twoForToday as { offers: { id: string; words: string[] }[]; agents: { id: string }[]; dealframe: unknown; enabled: boolean };
    expect(saved.offers).toMatchObject([{ id: "payment-systems", words: ["payments", "checkout"] }]);
    expect(saved.agents).toMatchObject([{ id: "dev-tool" }]);
    expect(saved.dealframe).toEqual({ apiKey: "env:DEALFRAME_API_KEY", dailyActionLimit: 0 });
    expect(saved.enabled).toBe(false);
    await saveSettingsAction(form({ ...SETTINGS, "offer0.id": "payment-systems", "offer0.label": "Renamed", "offer1.label": "Payment systems", "offer1.words": "x", "offer1.help": "y", "offer1.owners": "z" }));
    expect((readRawConfig().twoForToday as typeof saved).offers.map((offer) => offer.id)).toEqual(["payment-systems", "payment-systems-2"]);
  });

  it.each([
    [{ dealframeKey: "a-raw-key-value" }, /never the key itself/],
    [{ weeklyDaily: 16 }, /more than the total/],
    [{ perDay: "" }, /People a day: give a whole number/],
    [{ "offer0.owners": " , " }, /Payment systems: give at least one/],
  ])("refuses %o and saves nothing", async (change, why) => {
    await saveSettingsAction(form({ ...SETTINGS, ...change }));
    expect(went.to).toMatch(/^\/two\?error=/);
    expect(message()).toMatch(why);
    expect(message()).not.toContain("a-raw-key-value");
    expect(readRawConfig().twoForToday).toBeUndefined();
  });

  it("the people an agent was given stay taken when it is removed, until they are taken back", async () => {
    const personId = await picked();
    getDb().prepare("DELETE FROM two_requests").run();
    expect(giveContacts("dev-tool", twoTodayContext()).people).toMatchObject([{ personId, email: "ada@example.test" }]);
    await saveSettingsAction(form({ ...SETTINGS, "agent0.label": "" }));
    expect(givenContacts("dev-tool", twoTodayContext())).toMatchObject([{ personId }]);
    await saveSettingsAction(form(SETTINGS));
    expect(nextContacts("dev-tool", twoTodayContext())).toEqual([]);
    await takeBackAction(form({ agent: "dev-tool", personId }));
    expect(message()).toMatch(/Taken back/);
    expect(givenContacts("dev-tool", twoTodayContext())).toEqual([]);
    // Free for the others; the same agent is not given them twice.
    expect(nextContacts("dev-tool", twoTodayContext())).toEqual([]);
    expect(nextContacts("other-tool", twoTodayContext())).toMatchObject([{ personId }]);
  });
});

describe("from the note to the welcome", () => {
  it("only the approved text counts as sent, also with the line breaks a browser sends", async () => {
    await picked();
    const { id } = only();
    await stepAction(form({ ...shown(id), step: "sent", text: only().note }));
    expect(message()).toMatch(/Nothing is approved/);
    await approveAction(form({ ...shown(id), text: "Hi Ada,\r\nnice launch. " }));
    expect(only()).toMatchObject({ status: "approved", approvedText: "Hi Ada,\nnice launch." });
    await stepAction(form({ ...shown(id), step: "sent", text: "Hi Ada, something else" }));
    expect(message()).toMatch(/not the approved text/);
    expect(only().status).toBe("approved");
    await stepAction(form({ ...shown(id), step: "sent", text: "Hi Ada,\r\nnice launch." }));
    expect(only().status).toBe("sent");
  });

  it("the welcome needs the conversation read; an answered reply leaves the list", async () => {
    await picked();
    const { id } = only();
    await approveAction(form({ ...shown(id), text: "Hi Ada" }));
    await stepAction(form({ ...shown(id), step: "sent", text: "Hi Ada" }));
    await stepAction(form({ ...shown(id), step: "accepted" }));
    getDb().prepare("UPDATE two_requests SET status = 'welcome-ready', welcome = 'Thanks', welcome_due_at = NULL WHERE id = ?").run(id);
    await approveWelcomeAction(form({ ...shown(id), text: "Thanks" }));
    expect(message()).toMatch(/Read the whole conversation/);
    await approveWelcomeAction(form({ ...shown(id), text: "Thanks", read: "on" }));
    expect(only().status).toBe("welcome-approved");
    await stepAction(form({ ...shown(id), step: "answered" }));
    expect(message()).toMatch(/did not write/);
    vi.setSystemTime(new Date("2026-01-08T16:00:00Z"));
    await stepAction(form({ ...shown(id), step: "replied" }));
    expect(waitsForAnswer(only(), twoTodayContext())).toBe(true);
    vi.setSystemTime(new Date("2026-01-08T17:00:00Z"));
    await stepAction(form({ ...shown(id), step: "answered" }));
    expect(waitsForAnswer(only(), twoTodayContext())).toBe(false);
  });

  it("an old page never approves for somebody else, also when the number is used again", async () => {
    await picked();
    const page = shown(only().id);
    const other = upsertPerson({ name: "Bo Example", role: "CTO", company: { name: "Southwind" }, handles: [{ channel: "linkedin", handle: "https://www.linkedin.com/in/bo-example" }] }).id;
    getDb().prepare("UPDATE two_requests SET person_id = ? WHERE id = ?").run(other, page.id);
    await approveAction(form({ ...page, text: "Hi Ada" }));
    expect(only()).toMatchObject({ status: "suggested", personId: other });
    await approveAction(form({ id: page.id, text: "Hi Ada" }));
    expect(only().status).toBe("suggested");
    getDb().prepare("DELETE FROM two_requests").run();
    recordEvents([{ company: "Southwind", kind: "launch", headline: "Southwind launches a new checkout", quote: "A new checkout for payments.", sourceUrl: "https://news.example/2", sourceName: "Example News", occurredOn: "2026-01-07", provider: "fixture" }]);
    pickToday(twoTodayContext());
    expect(only().id).toBeGreaterThan(page.id);
  });

  it("refuses a step it does not know", async () => {
    await picked();
    await stepAction(form({ ...shown(only().id), step: "constructor" }));
    expect(message()).toBe("That step does not exist.");
  });
});
