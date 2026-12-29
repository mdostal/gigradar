"use server";

import { rememberPerson } from "@/lib/people";
import { getGig } from "@/lib/store";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

export async function saveRelationshipNote(key: string, _previous: string, form: FormData): Promise<string> {
  enterProfile(await renderedProfile());
  const gig = getGig(key);
  if (!gig) return "Application unavailable.";

  const name = String(form.get("name") ?? "").trim();
  const company = String(form.get("company") ?? "").trim();
  const role = String(form.get("role") ?? "").trim();
  const text = String(form.get("text") ?? "").trim();
  const source = String(form.get("source") ?? "").trim();
  const date = String(form.get("date") ?? "");
  const kind = form.get("kind");
  if (!name || !text || !source || !date || !Number.isFinite(Date.parse(date))) {
    return "Enter a name, note, source and valid date.";
  }

  const entry = { summary: text, source, date, gigKey: key };
  if (kind !== "fact" && kind !== "board-thread" && kind !== "interview" && kind !== "call-note") {
    return "Choose a note type.";
  }
  rememberPerson({
    name,
    role: role || undefined,
    company: company ? { name: company } : undefined,
    applications: [{ gigKey: key, relation: role || "contact" }],
    facts: kind === "fact" ? [{ text, source, date }] : undefined,
    interactions: kind === "fact" ? undefined : [{ ...entry, kind }],
  });
  return "Saved to people memory.";
}
