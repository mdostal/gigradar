// /[group]/today (PANT-1910): one line of work's day. The best new
// opportunities, what the owner has to do, and what happened since
// yesterday. Every action is completed in place by the forms in
// today-view.tsx, which post to the server actions next door.
import { notFound } from "next/navigation";
import { readRawConfig } from "@/lib/config/save";
import { readDailyBrief, readDailyConfig } from "@/lib/daily";
import {
  approveSchedulingAction, markSchedulingAnsweredAction, approveAssessmentReplyAction,
  answerQuestionAction, clearedAction, dismissQuestionAction, doneAction,
  followedUpAction, markSentAction, requeueAction, resolveIssueAction,
} from "./actions";
import { TodayView } from "./today-view";

// The scheduler process rebuilds the brief with no Next.js request context, so this route must never cache.
export const dynamic = "force-dynamic";

export default async function GroupTodayPage({ params }: { params: Promise<{ group: string }> }) {
  const { group: groupId } = await params;
  const rawConfig = readRawConfig();
  const brief = readDailyBrief(rawConfig, groupId);
  if (!brief) notFound();
  return (
    <TodayView
      brief={brief}
      lines={readDailyConfig(rawConfig).lines}
      forms={{
        approveScheduling: approveSchedulingAction, markSchedulingAnswered: markSchedulingAnsweredAction,
        approveAssessmentReply: approveAssessmentReplyAction,
        answer: answerQuestionAction, dismiss: dismissQuestionAction, markSent: markSentAction, cleared: clearedAction,
        requeue: requeueAction, resolveIssue: resolveIssueAction, followedUp: followedUpAction, done: doneAction,
      }}
    />
  );
}
