"use server";

import { revalidatePath } from "next/cache";
import { actionErr, actionOk } from "@/lib/actions/result";
import { judgeInterview } from "@/lib/episodes/interview-judge";
import { updateImprovement } from "@/lib/store/interview-evaluations";

function refresh() {
  revalidatePath("/profile");
  revalidatePath("/gigs/[key]/interview", "page");
  revalidatePath("/gigs/[key]/interview/notes/[roundId]", "page");
  return actionOk(null);
}

export async function judgeAction(episodeId: number, roundId: number) {
  try {
    await judgeInterview(episodeId, roundId);
    return refresh();
  } catch (error) {
    return actionErr(error);
  }
}

export async function checklistAction(id: number, status: "new" | "closed" | "dismissed") {
  try {
    if (!["new", "closed", "dismissed"].includes(status)) throw new Error("Invalid checklist action.");
    updateImprovement(id, status);
    return refresh();
  } catch (error) {
    return actionErr(error);
  }
}
