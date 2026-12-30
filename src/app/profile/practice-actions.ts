"use server";

// "Practise this" (PANT-4336): the owner starts, talks in and ends a lesson
// held by Cardea for Kuebiko. Nothing here is stored in gigradar, so there
// is nothing to revalidate. See src/lib/practice/lesson.ts.
import { actionErr, actionOk, type ActionResult } from "@/lib/actions/result";
import { endLesson, sayInLesson, startPracticeLesson, type LessonStarted, type LessonTurn, type Outcome } from "@/lib/practice/lesson";
import { practiceOffered, practiceSetup } from "@/lib/practice/setup";
import { readRawConfig } from "@/lib/config/save";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

function result<T>(outcome: Outcome<T>): ActionResult<T> {
  return outcome.ok ? actionOk(outcome.value) : actionErr(new Error(outcome.reason));
}

/** Whether to show "Practise this" at all: only once `practice` is set, so an install without it looks as before. */
export async function practiceOfferedAction(): Promise<boolean> {
  enterProfile(await renderedProfile());
  try {
    return practiceOffered(readRawConfig());
  } catch {
    return false;
  }
}

export async function startLessonAction(topic: string): Promise<ActionResult<LessonStarted>> {
  enterProfile(await renderedProfile());
  const setup = practiceSetup();
  if (!setup.ok) return result(setup);
  return result(await startPracticeLesson(setup.value, String(topic)));
}

export async function sayInLessonAction(cardeaSessionId: string, text: string): Promise<ActionResult<LessonTurn>> {
  enterProfile(await renderedProfile());
  const setup = practiceSetup();
  if (!setup.ok) return result(setup);
  return result(await sayInLesson(setup.value, String(cardeaSessionId), String(text)));
}

export async function endLessonAction(cardeaSessionId: string, kuebikoSessionId: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  const setup = practiceSetup();
  if (!setup.ok) return result(setup);
  return result(await endLesson(setup.value, String(cardeaSessionId), String(kuebikoSessionId)));
}
