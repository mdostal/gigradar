"use server";
// Server Actions for Two for today (PANT-4817). Each is a plain form target
// behind a visible button. None sends anything: approving keeps the exact
// text, and the owner or a sender sends it. The approvals and the picks for
// other agents live here only, never in an MCP tool.
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { saveConfig } from "@/lib/config/save";
import { splitList } from "@/lib/in-person/settings";
import { enterProfile } from "@/lib/store/profile-context";
import { addHold, forgetAgentsExcept, setOutsideRequests } from "@/lib/store/two-today";
import { runDay } from "@/lib/two-today/collect";
import { signalProviders, twoTodayContext } from "@/lib/two-today/context";
import { pickForAgent } from "@/lib/two-today/door";
import {
  addForApplication, approveRequest, approveWelcome, recordAccepted, recordAnswered, recordLater, recordNo, recordReplied, recordResult, recordSent,
  setChannel, skipRequest, useSecondPerson as moveToSecondPerson, withdrawApproval,
} from "@/lib/two-today/flow";
import { weeklyRoom, type TwoContext } from "@/lib/two-today/room";
import { renderedProfile } from "@/app/profile-binding";
import { readAgents, readOffers } from "./settings-form";

const text = (form: FormData, key: string) => {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
};
const whole = (form: FormData, key: string, name: string): number => {
  const value = text(form, key);
  if (!/^\d{1,9}$/.test(value)) throw new Error(`${name}: give a whole number.`);
  return Number(value);
};
const idOf = (form: FormData) => whole(form, "id", "Person");
/** With who and what the page showed, so a button on an old page never acts on somebody else. */
const shownOn = (form: FormData) => twoTodayContext(undefined, { personId: whole(form, "personId", "Person"), channel: text(form, "channel"), updatedAt: text(form, "updatedAt") });

/** Runs a write, then returns to the page with a message: the error's text, what the write returned, or `done`. */
async function run(write: () => unknown, done: string): Promise<never> {
  let message = done;
  let ok = true;
  try {
    const said = await write();
    if (typeof said === "string") message = said;
  } catch (error) {
    ok = false;
    message = error instanceof Error ? error.message : "That did not save.";
  }
  revalidatePath("/two");
  revalidatePath("/");
  redirect(`/two?${ok ? "saved" : "error"}=${encodeURIComponent(message.slice(0, 300))}`);
}

export async function pickAction(): Promise<void> {
  enterProfile(await renderedProfile());
  await run(async () => {
    const context = twoTodayContext();
    const day = await runDay(context, signalProviders(context));
    const found = day.picked.length === 0 ? "Nobody picked today." : `${day.picked.length} ${day.picked.length === 1 ? "person" : "people"} for today.`;
    return [found, day.note, ...day.problems].filter(Boolean).join(" ");
  }, "Done.");
}

export async function approveAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  await run(() => { approveRequest(idOf(form), text(form, "text"), shownOn(form)); }, "Approved. Nothing was sent: send it yourself, then press “I sent it”.");
}

export async function approveWelcomeAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  await run(() => { approveWelcome(idOf(form), { text: text(form, "text"), conversationRead: form.get("read") === "on" }, shownOn(form)); }, "Approved. Nothing was sent: send it yourself, then press “I sent it”.");
}

const STEPS: Record<string, { done: string; write: (id: number, ctx: TwoContext, form: FormData) => unknown }> = {
  withdraw: { done: "Approval taken back. You can change the text.", write: (id, ctx) => withdrawApproval(id, ctx) },
  skip: { done: "Skipped. This event is not offered again.", write: (id, ctx) => skipRequest(id, ctx) },
  second: { done: "Changed to the second person, with a new draft.", write: (id, ctx) => moveToSecondPerson(id, ctx) },
  direct: { done: "Changed to a direct message.", write: (id, ctx) => setChannel(id, "direct-message", ctx) },
  connect: { done: "Changed to a connection request.", write: (id, ctx) => setChannel(id, "connection", ctx) },
  sent: { done: "Noted as sent.", write: (id, ctx, form) => recordSent(id, { text: text(form, "text") }, ctx) },
  accepted: { done: "Noted. The welcome draft comes when its day is there.", write: (id, ctx) => recordAccepted(id, {}, ctx) },
  replied: { done: "Noted. Answer what they wrote; no welcome follows.", write: (id, ctx) => recordReplied(id, {}, ctx) },
  answered: { done: "Noted: you answered.", write: (id, ctx) => recordAnswered(id, {}, ctx) },
  later: { done: "Noted. Nobody writes to them until then.", write: (id, ctx, form) => recordLater(id, { until: text(form, "until") }, ctx) },
  no: { done: "Noted. Nobody writes to them again.", write: (id, ctx) => recordNo(id, ctx) },
  call: { done: "Noted: you had a call.", write: (id, ctx) => recordResult(id, "call", {}, ctx) },
  work: { done: "Noted: it led to work.", write: (id, ctx) => recordResult(id, "work", {}, ctx) },
};

/** One step for one person; the button's name says which. */
export async function stepAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  const name = text(form, "step");
  const step = Object.hasOwn(STEPS, name) ? STEPS[name] : undefined;
  await run(() => {
    if (!step) throw new Error("That step does not exist.");
    // The result is a request record, not a message to show.
    void step.write(idOf(form), shownOn(form), form);
  }, step?.done ?? "");
}

export async function addForApplicationAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  await run(() => {
    const gigKey = text(form, "gigKey");
    if (!gigKey) throw new Error("Pick an application.");
    addForApplication({ personId: whole(form, "personId", "Person"), gigKey, purpose: form.get("held") === "on" ? "held" : "application" }, twoTodayContext());
  }, "Added. Read the note and approve it above.");
}

export async function otherSenderAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  await run(() => {
    const context = twoTodayContext();
    const sender = text(form, "sender");
    if (!sender) throw new Error("Name the other sender.");
    setOutsideRequests(weeklyRoom(context).week, sender, whole(form, "requests", "Requests"), context);
  }, "Counted for this week.");
}

export async function agentPickAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  const picked = text(form, "pick") === "yes";
  await run(() => { pickForAgent(text(form, "agent"), whole(form, "personId", "Person"), picked, twoTodayContext()); },
    picked ? "Picked. This agent can now read their email address. Each message still needs approval." : "Taken back. The email address is no longer given.");
}

export async function sayNoAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  await run(() => { addHold({ personId: whole(form, "personId", "Person"), kind: "no", holder: "owner" }, twoTodayContext()); }, "Noted. Nobody writes to them.");
}

export async function saveSettingsAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  await run(() => {
    const agents = readAgents(form);
    const weekly = {
      total: whole(form, "weeklyTotal", "Requests per week"), daily: whole(form, "weeklyDaily", "Daily two"),
      applications: whole(form, "weeklyApplications", "Applications"), held: whole(form, "weeklyHeld", "Held back"),
    };
    if (weekly.daily + weekly.applications + weekly.held > weekly.total) throw new Error("The three shares together are more than the total for the week.");
    const group = text(form, "group");
    const apiKey = text(form, "dealframeKey");
    if (apiKey && !/^env:[A-Za-z_][A-Za-z0-9_]*$/.test(apiKey)) throw new Error("DealFrame key: give a reference such as env:DEALFRAME_API_KEY, never the key itself.");
    const saved = saveConfig({
      twoForToday: {
        enabled: form.get("enabled") === "on", perDay: whole(form, "perDay", "People a day"), minimumScore: whole(form, "minimumScore", "Lowest score"),
        maxAgeDays: whole(form, "maxAgeDays", "Oldest event"), offers: readOffers(form), ...(group ? { group } : {}), weekly,
        welcomeAfterWorkingDays: whole(form, "welcomeAfterWorkingDays", "Days before the welcome"), holidays: splitList(text(form, "holidays")),
        noteMaxLength: whole(form, "noteMaxLength", "Note length"), minimumResults: whole(form, "minimumResults", "Enough to say something"),
        paidDirectMessages: form.get("paidDirectMessages") === "on", agents,
        dealframe: { ...(apiKey ? { apiKey } : {}), dailyActionLimit: whole(form, "dailyActionLimit", "DealFrame credits a day") },
      },
    });
    if (!saved.ok) throw new Error(saved.error);
    // An agent that is gone loses its picks, so a new one with its name starts empty.
    forgetAgentsExcept(agents.map((agent) => agent.id), twoTodayContext());
  }, "Settings saved.");
}
