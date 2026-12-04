"use server";

// Server actions for /apply. Each is a plain <form action> target: the page
// has no client state, so a failed action throws and the route's error
// boundary (error.tsx) says what usually causes it. Next.js does not pass a
// server error's message to the browser in production.
import { revalidatePath } from "next/cache";
import { answerNeeded, markApplicationSent, requeueApplication } from "@/lib/apply/apply-loop";
import { dismissNeedsAnswer } from "@/lib/store";

function positiveInt(value: FormDataEntryValue | null, what: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${what}: not a valid id`);
  return n;
}

/** Saves the owner's answer to answer memory, closes the question and requeues what waited on it. */
export async function answerNeededAction(formData: FormData): Promise<void> {
  const id = positiveInt(formData.get("id"), "needs-answer");
  const answer = String(formData.get("answer") ?? "").trim();
  if (!answer) throw new Error("Type an answer first.");
  if (answer.length > 5000) throw new Error("That answer is too long (5000 characters at most).");
  const topic = String(formData.get("topic") ?? "").trim();
  answerNeeded(id, { answer, topic: topic || undefined });
  revalidatePath("/apply");
}

/** Closes a question without answering it. The applications waiting on it stay parked. */
export async function dismissNeededAction(formData: FormData): Promise<void> {
  dismissNeedsAnswer(positiveInt(formData.get("id"), "needs-answer"));
  revalidatePath("/apply");
}

/**
 * Puts a parked application back in the queue. For one that may already
 * have been sent, pressing this is the owner saying it was not.
 */
export async function requeueApplyItemAction(formData: FormData): Promise<void> {
  requeueApplication(positiveInt(formData.get("id"), "apply queue"));
  revalidatePath("/apply");
}

/** The owner sent it by hand, or checked the site and it went through: recorded, never sent again. */
export async function markSentAction(formData: FormData): Promise<void> {
  markApplicationSent(positiveInt(formData.get("id"), "apply queue"));
  revalidatePath("/apply");
  revalidatePath("/applied");
}
