"use server";

import { revalidatePath } from "next/cache";
import { deleteAnswer, rememberAnswer, updateAnswer } from "@/lib/apply/answer-memory";

export async function saveRequestedAnswer(question: string, form: FormData): Promise<void> {
  rememberAnswer(question, String(form.get("answer") ?? ""), "owner");
  revalidatePath("/answers");
}

export async function saveAnswerEdit(id: string, form: FormData): Promise<void> {
  updateAnswer(id, String(form.get("answer") ?? ""));
  revalidatePath("/answers");
}

export async function removeSavedAnswer(id: string): Promise<void> {
  deleteAnswer(id);
  revalidatePath("/answers");
}
