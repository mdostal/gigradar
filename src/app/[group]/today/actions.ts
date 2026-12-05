"use server";

// Server actions for /[group]/today (PANT-1910). Each is a plain
// <form action> target, like /apply's: a failed action throws and the
// route's error boundary says what usually causes it. What each one does
// lives in src/lib/daily/complete.ts.
import { markSchedulingAnswered } from "@/lib/scheduling/requests";
import { sendSchedulingReply } from "@/lib/scheduling/send";
import { sendAssessmentReply } from "@/lib/assessments/replies";
import { revalidatePath } from "next/cache";
import { completeDailyAction, type DailyActionCompletion } from "@/lib/daily/complete";

function positiveInt(value: FormDataEntryValue | null, what: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${what}: not a valid id`);
  return n;
}

function text(value: FormDataEntryValue | null, what: string): string {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s) throw new Error(`${what}: missing`);
  return s;
}

function complete(completion: DailyActionCompletion): void {
  completeDailyAction(completion);
  revalidatePath("/[group]/today", "page");
  revalidatePath("/apply");
  revalidatePath("/applied");
  revalidatePath("/issues");
}

export async function answerQuestionAction(formData: FormData): Promise<void> {
  complete({ do: "answer", questionId: positiveInt(formData.get("id"), "question"), answer: String(formData.get("answer") ?? "") });
}

export async function dismissQuestionAction(formData: FormData): Promise<void> {
  complete({ do: "dismiss-question", questionId: positiveInt(formData.get("id"), "question") });
}

export async function markSentAction(formData: FormData): Promise<void> {
  complete({ do: "mark-sent", applyQueueId: positiveInt(formData.get("id"), "apply queue") });
}

export async function clearedAction(formData: FormData): Promise<void> {
  complete({ do: "cleared", applyQueueId: positiveInt(formData.get("id"), "apply queue") });
}

export async function requeueAction(formData: FormData): Promise<void> {
  complete({ do: "requeue", applyQueueId: positiveInt(formData.get("id"), "apply queue") });
}

export async function resolveIssueAction(formData: FormData): Promise<void> {
  complete({ do: "resolve-issue", issueId: text(formData.get("id"), "issue") });
}

export async function followedUpAction(formData: FormData): Promise<void> {
  complete({ do: "followed-up", gigKey: text(formData.get("gigKey"), "gig") });
}

export async function doneAction(formData: FormData): Promise<void> {
  complete({ do: "done", actionKey: text(formData.get("key"), "action") });
}

export async function approveSchedulingAction(formData: FormData): Promise<void> {
  const result = await sendSchedulingReply(
    positiveInt(formData.get("id"), "scheduling request"),
    { mode: "on-approval", approvedDraft: String(formData.get("draft") ?? "") },
  );
  revalidatePath("/[group]/today", "page");
  if (result !== "sent" && result !== "answered" && result !== "check-send") {
    throw new Error(`Scheduling reply could not be sent (${result}). Check Mail settings and refresh the draft.`);
  }
}

/** Sends the drafted reply to a declined assessment invite, under the reply approval policy (PANT-1966). */
export async function approveAssessmentReplyAction(formData: FormData): Promise<void> {
  const result = await sendAssessmentReply(
    text(formData.get("id"), "assessment request"),
    { mode: "on-approval", approvedDraft: String(formData.get("draft") ?? "") },
  );
  revalidatePath("/[group]/today", "page");
  if (result !== "sent" && result !== "answered" && result !== "check-send") {
    throw new Error(`Assessment reply could not be sent (${result}). Check Mail settings and refresh the page.`);
  }
}

export async function markSchedulingAnsweredAction(formData: FormData): Promise<void> {
  markSchedulingAnswered(positiveInt(formData.get("id"), "scheduling request"));
  revalidatePath("/[group]/today", "page");
}
