// Completing a daily action in place (PANT-1910). Each kind of action is
// closed in the store that owns it, so the Apply page, the applied list and
// the follow-up rules all see it; only an action no store records as done
// (an interview held, a deadline met, a mail answered) is ticked off here.
import { answerNeeded, markApplicationSent, requeueApplication, resumeAfterHumanVerification } from "../apply/apply-loop.js";
import { resolveIssue } from "../notify/issues.js";
import { recordApplicationEvent } from "../store/applications.js";
import { ackDailyAction } from "../store/daily-briefs.js";
import type { DbOption } from "../store/gigs.js";
import { dismissNeedsAnswer } from "../store/needs-answer.js";

export type DailyActionCompletion =
  | { do: "answer"; questionId: number; answer: string }
  | { do: "dismiss-question"; questionId: number }
  /** The owner sent the form, or checked the site and it went through. */
  | { do: "mark-sent"; applyQueueId: number }
  /** The owner cleared the captcha, sign-in or code: the loop picks the form up again. */
  | { do: "cleared"; applyQueueId: number }
  /** Back in the queue. For a form that may have been sent, this is the owner saying it was not. */
  | { do: "requeue"; applyQueueId: number }
  | { do: "resolve-issue"; issueId: string }
  /** Recorded on the application, which restarts the quiet period. */
  | { do: "followed-up"; gigKey: string }
  | { do: "done"; actionKey: string };

export const MAX_ANSWER_LENGTH = 5000;

export function completeDailyAction(c: DailyActionCompletion, opts: DbOption & { now?: string } = {}): void {
  const db = { db: opts.db };
  switch (c.do) {
    case "answer": {
      const answer = c.answer.trim();
      if (!answer) throw new Error("Type an answer first.");
      if (answer.length > MAX_ANSWER_LENGTH) throw new Error(`That answer is too long (${MAX_ANSWER_LENGTH} characters at most).`);
      answerNeeded(c.questionId, { answer }, opts);
      return;
    }
    case "dismiss-question":
      dismissNeedsAnswer(c.questionId, db);
      return;
    case "mark-sent":
      markApplicationSent(c.applyQueueId, opts);
      return;
    case "cleared": {
      const result = resumeAfterHumanVerification(c.applyQueueId, opts);
      if (!result.resumed) throw new Error(result.reason);
      return;
    }
    case "requeue":
      requeueApplication(c.applyQueueId, opts);
      return;
    case "resolve-issue":
      resolveIssue(c.issueId, opts);
      return;
    case "followed-up":
      recordApplicationEvent(c.gigKey, "followed up", { source: "manual", at: opts.now }, db);
      return;
    case "done":
      if (!c.actionKey || c.actionKey.length > 2000) throw new Error("daily action: not a valid action key");
      ackDailyAction(c.actionKey, { ...db, now: opts.now });
      return;
  }
}
