"use server";
// Server Actions for the In person tab (#727). Each is a plain form target
// behind a visible button. None signs up, pays or sends anything.
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { isValidTimeZone, zonedTimeToUtc } from "@/lib/apply/zoned-time";
import { ownerTimeZone } from "@/lib/config/owner-zone";
import { saveConfig } from "@/lib/config/save";
import { splitList } from "@/lib/in-person/settings";
import { importEvents, parseCalendarFeed, parseEventPage } from "@/lib/in-person/sources";
import {
  addInPersonEvent, deleteNetworkingGroup, IN_PERSON_STAGES, recordPeopleMet, removePersonFromEvent,
  saveNetworkingGroup, setInPersonStage, updateInPersonEvent, type InPersonStage,
} from "@/lib/store/in-person";
import { NETWORKING_OUTCOMES } from "@/lib/store/networking";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

const text = (form: FormData, key: string) => {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
};

/** Runs a write, then returns to the tab with a message: the error's text, what the write returned, or `done`. */
async function run(write: () => string | void, done: string): Promise<never> {
  let message = done;
  let ok = true;
  try {
    message = write() || done;
  } catch (error) {
    ok = false;
    message = error instanceof Error ? error.message : "That did not save.";
  }
  revalidatePath("/in-person");
  redirect(`/in-person?${ok ? "saved" : "error"}=${encodeURIComponent(message.slice(0, 200))}`);
}

function zoneOf(form: FormData): string {
  const zone = text(form, "timeZone");
  return zone && isValidTimeZone(zone) ? zone : ownerTimeZone();
}

/** A `datetime-local` value read in the event's zone, as a UTC instant. */
function instant(form: FormData, key: string, zone: string): string | null {
  const local = text(form, key);
  return local ? zonedTimeToUtc(local, zone) : null;
}

/** A `date` value as 9:00 that day in the owner's zone. */
function day(form: FormData, key: string): string | null {
  const value = text(form, key);
  return value ? zonedTimeToUtc(`${value}T09:00`, ownerTimeZone()) : null;
}

function details(form: FormData) {
  const zone = zoneOf(form);
  return {
    timeZone: zone,
    endsAt: instant(form, "endsAt", zone),
    url: text(form, "url") || null,
    venue: text(form, "venue") || null,
    address: text(form, "address") || null,
    organizer: text(form, "organizer") || null,
    cost: text(form, "cost") || null,
    paid: form.get("paid") === "on",
    groupName: text(form, "groupName") || null,
    notes: text(form, "notes") || null,
    // The form always shows the box, so an unticked one means a plain event.
    kind: form.get("careerFair") === "on" ? "career-fair" as const : "event" as const,
    employers: splitList(text(form, "employers")),
  };
}

export async function addEventAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  await run(() => {
    const zone = zoneOf(form);
    const startsAt = instant(form, "startsAt", zone);
    if (!startsAt) throw new Error("Give the event a start date and time.");
    const { kind, ...rest } = details(form);
    // Unticked on add leaves it to the title ("Spring Career Fair" is still a fair).
    const { merged } = addInPersonEvent({ title: text(form, "title"), startsAt, ...rest, ...(kind === "career-fair" ? { kind } : {}) });
    if (merged) return "That event was already here: one row kept, empty details filled in.";
  }, "Event added.");
}

export async function importEventsAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  await run(() => {
    const body = typeof form.get("text") === "string" ? String(form.get("text")) : "";
    const source = text(form, "sourceUrl");
    if (!body.trim() || !source) throw new Error("Paste the feed or page and give its address.");
    const events = text(form, "format") === "page" ? parseEventPage(body, source) : parseCalendarFeed(body, source);
    if (!events.length) throw new Error("No dated events found in what was pasted.");
    const { added, merged, skippedPast, failed } = importEvents(events);
    return `Imported: ${added} new, ${merged} already here${skippedPast ? `, ${skippedPast} past skipped` : ""}`
      + `${failed.length ? `, ${failed.length} not saved (${failed[0]!.title}: ${failed[0]!.error})` : ""}.`;
  }, "Imported.");
}

export async function editEventAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  await run(() => {
    const zone = zoneOf(form);
    const startsAt = instant(form, "startsAt", zone);
    updateInPersonEvent(Number(text(form, "id")), { title: text(form, "title"), ...(startsAt ? { startsAt } : {}), ...details(form) });
  }, "Event saved.");
}

export async function setStageAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  await run(() => {
    const stage = text(form, "stage");
    if (!(IN_PERSON_STAGES as readonly string[]).includes(stage)) throw new Error("Pick a stage.");
    const outcome = text(form, "outcome");
    setInPersonStage(Number(text(form, "id")), stage as InPersonStage, {
      reason: text(form, "reason") || undefined,
      ...(form.has("followUpAt") ? { followUpAt: day(form, "followUpAt") ?? undefined } : {}),
      ...((NETWORKING_OUTCOMES as readonly string[]).includes(outcome) ? { outcome: outcome as (typeof NETWORKING_OUTCOMES)[number] } : {}),
    });
  }, "Stage saved.");
}

export async function addPersonMetAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  await run(() => {
    recordPeopleMet(Number(text(form, "id")), [{
      name: text(form, "name"), email: text(form, "email") || undefined,
      note: text(form, "note") || null, promised: text(form, "promised") || null,
    }], form.has("followUpAt") && text(form, "followUpAt") ? { followUpAt: day(form, "followUpAt") } : {});
  }, "Person saved.");
}

export async function setFollowUpAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  await run(() => {
    recordPeopleMet(Number(text(form, "id")), [], { followUpAt: day(form, "followUpAt") });
  }, "Follow-up date saved.");
}

export async function removePersonAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  await run(() => {
    removePersonFromEvent(Number(text(form, "id")), Number(text(form, "personId")));
  }, "Removed from this event.");
}

export async function saveGroupAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  await run(() => {
    const id = Number(text(form, "id"));
    saveNetworkingGroup({
      ...(id ? { id } : {}),
      name: text(form, "name"), url: text(form, "url") || null,
      schedule: text(form, "schedule") || null, notes: text(form, "notes") || null,
    });
  }, "Group saved.");
}

export async function deleteGroupAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  await run(() => {
    deleteNetworkingGroup(Number(text(form, "id")));
  }, "Group removed.");
}

export async function saveSettingsAction(form: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  await run(() => {
    const perMonth = text(form, "eventsPerMonth");
    const radius = text(form, "radiusMiles");
    const inPerson = {
      ...(text(form, "area") ? { area: text(form, "area") } : {}),
      ...(splitList(text(form, "travelCities")).length ? { travelCities: splitList(text(form, "travelCities")) } : {}),
      ...(splitList(text(form, "topics")).length ? { topics: splitList(text(form, "topics")) } : {}),
      ...(perMonth ? { eventsPerMonth: Number(perMonth) } : {}),
      ...(radius && Number(radius) > 0 ? { radiusMiles: Number(radius) } : {}),
    };
    const saved = saveConfig({ inPerson });
    if (!saved.ok) throw new Error(saved.error);
  }, "Settings saved.");
}
