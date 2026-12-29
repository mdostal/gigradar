"use server";

import { revalidatePath } from "next/cache";
import { actionErr, actionOk } from "@/lib/actions/result";
import { judgeInterview } from "@/lib/episodes/interview-judge";
import { queueLearning, updateImprovement } from "@/lib/store/interview-evaluations";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

function refresh() {
  revalidatePath("/profile");
  revalidatePath("/gigs/[key]/interview", "page");
  revalidatePath("/gigs/[key]/interview/notes/[roundId]", "page");
  return actionOk(null);
}

export async function judgeAction(episodeId: number, roundId: number) {
  enterProfile(await renderedProfile());
  try {
    await judgeInterview(episodeId, roundId);
    return refresh();
  } catch (error) {
    return actionErr(error);
  }
}

export async function checklistAction(id: number, status: "new" | "closed" | "dismissed") {
  enterProfile(await renderedProfile());
  try {
    if (!["new", "closed", "dismissed"].includes(status)) throw new Error("Invalid checklist action.");
    updateImprovement(id, status);
    return refresh();
  } catch (error) {
    return actionErr(error);
  }
}

export async function offloadAction(ids: number[], preview: string) {
  enterProfile(await renderedProfile());
  try {
    if (typeof preview !== "string") throw new Error("Missing preview.");
    queueLearning(ids, {}, preview);
    return refresh();
  } catch (error) {
    return actionErr(error);
  }
}
