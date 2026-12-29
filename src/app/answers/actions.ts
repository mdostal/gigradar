"use server";

// Server actions for /answers. The page is the owner's surface for answer
// memory: Confirm marks a saved answer owner-confirmed exactly as shown, and
// Save and confirm replaces it with the owner's text first. These actions
// are the only way a saved answer becomes owner-confirmed after the fact; no
// MCP tool reaches them (src/mcp/ may not import src/app).
import { revalidatePath } from "next/cache";
import { confirmAnswer } from "@/lib/apply/answer-memory";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

const MAX_ANSWER = 5000;

function field(formData: FormData, name: string): string {
  return String(formData.get(name) ?? "");
}

/** Confirms one saved answer as the owner saw it. */
export async function confirmAnswerAction(formData: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  confirmAnswer(field(formData, "topic"), { seen: field(formData, "seen") });
  revalidatePath("/answers");
}

/** Replaces one saved answer with the owner's edit and confirms it. */
export async function editAnswerAction(formData: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  const edited = field(formData, "answer").trim();
  if (!edited) throw new Error("Type an answer first.");
  if (edited.length > MAX_ANSWER) throw new Error(`That answer is too long (${MAX_ANSWER} characters at most).`);
  confirmAnswer(field(formData, "topic"), { seen: field(formData, "seen"), edited });
  revalidatePath("/answers");
}
