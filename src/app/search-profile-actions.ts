"use server";

// Search profiles (#660) from the dashboard: the header's switcher and the
// Settings section. The dashboard runs one search profile at a time for the
// whole server process (setProcessProfile); the selection resets to the
// owner's own when the server restarts.
import { revalidatePath } from "next/cache";
import { actionErr, actionOk, type ActionResult } from "@/lib/actions/result";
import { addProfile, pauseProfile, removeProfile, requireProfile, resumeProfile, type SearchProfile } from "@/lib/profiles/registry";
import { forgetPageReadiness } from "./config/readiness-cache";
import { starterNeedsGroup } from "@/lib/profiles/starter";
import { activeProfileId, DEFAULT_PROFILE_ID, setProcessProfile } from "@/lib/store/profile-context";
import type { EngagementType } from "@/lib/types";

const ENGAGEMENT_TYPES: EngagementType[] = ["contract", "fractional", "contract-to-hire", "full-time"];

function done<T>(data: T): ActionResult<T> {
  revalidatePath("/", "layout");
  return actionOk(data);
}

function list(value: FormDataEntryValue | null): string[] {
  return String(value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function selectSearchProfileAction(id: string): Promise<ActionResult<SearchProfile>> {
  try {
    const profile = requireProfile(id);
    setProcessProfile(profile.id);
    forgetPageReadiness();
    return done(profile);
  } catch (e) {
    return actionErr(e);
  }
}

export async function addSearchProfileAction(form: FormData): Promise<ActionResult<SearchProfile>> {
  try {
    const types = form.getAll("types").map(String).filter((t): t is EngagementType => ENGAGEMENT_TYPES.includes(t as EngagementType));
    const highRaw = String(form.get("highRate") ?? "").trim();
    const name = String(form.get("name") ?? "").trim();
    const profile = addProfile({
      id: String(form.get("id") ?? "").trim() || undefined,
      label: String(form.get("label") ?? "").trim() || name,
      person: {
        name,
        roles: list(form.get("roles")),
        skills: list(form.get("skills")),
        timezone: String(form.get("timezone") ?? "").trim() || "UTC",
      },
      groups: [
        starterNeedsGroup({
          minRate: Number(form.get("minRate")),
          highRate: highRaw ? Number(highRaw) : undefined,
          types,
          remoteOnly: form.get("remoteOnly") === "on",
        }),
      ],
      consent: { mayShare: list(form.get("mayShare")), note: String(form.get("consentNote") ?? "") },
    });
    return done(profile);
  } catch (e) {
    return actionErr(e);
  }
}

export async function pauseSearchProfileAction(id: string): Promise<ActionResult<SearchProfile>> {
  try {
    return done(pauseProfile(id));
  } catch (e) {
    return actionErr(e);
  }
}

export async function resumeSearchProfileAction(id: string): Promise<ActionResult<SearchProfile>> {
  try {
    return done(resumeProfile(id));
  } catch (e) {
    return actionErr(e);
  }
}

/** Deletes the person's data. Switches the dashboard back to the owner's profile first when it was showing this one. */
export async function removeSearchProfileAction(id: string, confirm: string): Promise<ActionResult<{ id: string }>> {
  try {
    if (confirm !== id) throw new Error(`to remove search profile "${id}" and delete its data, type its id`);
    if (activeProfileId() === id) setProcessProfile(DEFAULT_PROFILE_ID);
    removeProfile(id, confirm);
    forgetPageReadiness();
    return done({ id });
  } catch (e) {
    return actionErr(e);
  }
}
