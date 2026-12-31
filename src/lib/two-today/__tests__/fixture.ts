import type { DatabaseSync } from "node:sqlite";
import { twoForTodaySettings, type TwoForToday } from "../../config/two-for-today.js";
import { openIsolatedDb } from "../../store/db.js";
import { upsertPerson } from "../../store/people.js";
import { recordEvents, type EventInput } from "../../store/two-today.js";
import type { TwoContext } from "../room.js";

export const ZONE = "America/New_York";
/** A Thursday, 10:00 in New York. */
export const THURSDAY = "2026-01-08T15:00:00.000Z";

export const SETTINGS: TwoForToday = {
  offers: [
    { id: "payments", label: "payment systems", words: ["payments", "checkout"], help: "moving a payment system without downtime", proof: "moved one with no lost orders", owners: ["CTO", "VP Engineering"] },
    { id: "search", label: "search", words: ["search"], help: "faster product search", owners: ["Head of Product"] },
  ],
  group: "I work with a small group, and I am glad to introduce somebody else if that helps more.",
  agents: [
    { id: "dev-tool", label: "Dev Tool", product: "A tool for developers", roles: ["CTO", "Developer"], words: ["payments"] },
    { id: "other-tool", label: "Other Tool", product: "Another tool", roles: ["CTO"] },
  ],
};

export const context = (over: Partial<TwoForToday> = {}, db: DatabaseSync = openIsolatedDb(":memory:"), now = THURSDAY): TwoContext & { db: DatabaseSync } =>
  ({ db, now, zone: ZONE, settings: twoForTodaySettings({ ...SETTINGS, ...over }) });

export const person = (ctx: TwoContext, name: string, role: string, company: string, extra: Array<{ channel: string; handle: string }> = []) =>
  upsertPerson({ name, role, company: { name: company }, handles: [{ channel: "linkedin", handle: `https://www.linkedin.com/in/${name.toLowerCase().replace(/\W+/g, "-")}` }, ...extra] }, { db: ctx.db!, now: ctx.now! }).id;

export const event = (ctx: TwoContext, company: string, over: Partial<EventInput> = {}) => recordEvents([{
  company, kind: "launch", headline: `${company} launches a new checkout`, quote: `${company} launches a new checkout for payments.`,
  sourceUrl: `https://news.example/${encodeURIComponent(company)}`, sourceName: "Example News", occurredOn: "2026-01-07", provider: "fixture", ...over,
}], ctx)[0]!.id;

/** One event with one person who fits, picked. */
export const DAY = "2026-01-08";
