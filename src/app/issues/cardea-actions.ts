"use server";

import { revalidatePath } from "next/cache";
import { renderedProfile } from "@/app/profile-binding";
import { actionErr, actionOk, type ActionResult } from "@/lib/actions/result";
import { answerCardeaQuestion } from "@/lib/cardea/ingest";
import { enterProfile } from "@/lib/store/profile-context";

/** The owner's answer to "which job is this about?" (PANT-4785). */
export async function answerCardeaQuestionAction(id: number, ref: string): Promise<ActionResult<{ changes: string[] }>> {
  enterProfile(await renderedProfile());
  let changes: string[];
  try {
    ({ changes } = answerCardeaQuestion(id, ref));
  } catch (e) {
    return actionErr(e);
  }
  revalidatePath("/");
  revalidatePath("/issues");
  revalidatePath("/pipeline");
  return actionOk({ changes });
}
