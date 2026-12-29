"use server";

import { ownerTimeZone } from "@/lib/config/owner-zone";
import { readResumeProfile } from "@/lib/config/resume-rules";
import { getDb, withTransaction } from "@/lib/store/db";
import { setResumeOverride } from "@/lib/store/resume-overrides";
import { revalidatePath } from "next/cache";
import { getDraft, markDraftSubmitted, setDraftStatus } from "@/lib/store";
import { reviewDraft } from "@/lib/apply/review";
import type { SubmitOutcome } from "@/lib/apply/submit-runner";
import type { DraftStatus } from "@/lib/store";
import type { DraftContent } from "@/lib/types";
import { saveApplicantDraftEdit, saveDraftVoiceExemplar } from "@/lib/store/draft-learning";
import { actionErr, actionOk, type ActionResult } from "@/lib/actions/result";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

/**
 * Server Actions for the `/drafts` review/approve UI (`draft-review-ui`
 * story, `assisted-apply-drafting` epic) — thin wrappers around
 * `store/drafts.ts`'s real functions, reusing the exact same
 * `ActionResult<T>` + `revalidatePath()` convention every other Server
 * Action in this app follows (see src/app/actions.ts and
 * src/app/config/actions.ts).
 */

export async function updateDraftContentAction(
  gigKey: string,
  content: DraftContent,
): Promise<ActionResult<{ gigKey: string }>> {
  enterProfile(await renderedProfile());
  try {
    saveApplicantDraftEdit(gigKey, content);
  } catch (e) {
    return actionErr(e);
  }
  revalidatePath("/");
  revalidatePath("/content");
  return actionOk({ gigKey });
}

export async function saveDraftVoiceExemplarAction(
  gigKey: string,
  content: DraftContent,
): Promise<ActionResult<{ id: string }>> {
  enterProfile(await renderedProfile());
  try {
    const id = saveDraftVoiceExemplar(gigKey, content);
    revalidatePath("/content");
    return actionOk({ id });
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * Approve/Reject — wraps `setDraftStatus()`. Deliberately typed to only
 * `"approved" | "rejected"`, narrower than the full `DraftStatus` union:
 * `"submitted"` has its own dedicated atomic action (`markSubmittedAction`
 * below) and `"draft"` is never a target a UI button transitions TO.
 * `setDraftStatus()` itself places no restriction on the ORIGINATING
 * status, so a rejected draft can still be approved after reconsideration.
 */
export async function setDraftStatusAction(
  gigKey: string,
  status: "approved" | "rejected",
): Promise<ActionResult<{ gigKey: string; status: DraftStatus; submit?: SubmitOutcome }>> {
  enterProfile(await renderedProfile());
  let submit: SubmitOutcome | undefined;
  try {
    // Under the "on-approval" submit mode approving also sends the
    // application, the same as approving from the MCP server.
    submit = await reviewDraft(gigKey, status);
  } catch (e) {
    return actionErr(e);
  }
  revalidatePath("/");
  if (submit?.status === "submitted") revalidatePath("/");
  return actionOk({ gigKey, status: submit?.status === "submitted" ? "submitted" : status, ...(submit ? { submit } : {}) });
}

/**
 * "Mark submitted" — wraps `markDraftSubmitted()`, the ONE atomic
 * transaction that flips both the draft (`'submitted'`) and the linked
 * gig's own status (`'applied'`) together (store/drafts.ts). Revalidates
 * BOTH `/drafts` (this page) AND `/` (the main dashboard, which renders
 * `gig.status`) — omitting the latter would let a reload of "/" keep
 * serving a stale pre-"applied" status from Next's Full Route Cache under a
 * production build, exactly the desync this story exists to prevent (see
 * src/lib/actions/result.ts for the same discipline).
 */
export async function markSubmittedAction(gigKey: string): Promise<ActionResult<{ gigKey: string }>> {
  enterProfile(await renderedProfile());
  try {
    markDraftSubmitted(gigKey, { timeZone: ownerTimeZone() });
  } catch (e) {
    return actionErr(e);
  }
  revalidatePath("/");
  return actionOk({ gigKey });
}


export async function setDraftResumeAction(key: string, resumeId: string | null): Promise<ActionResult<{ gigKey: string }>> {
  enterProfile(await renderedProfile());
  try {
    if (resumeId !== null && !readResumeProfile()?.resumes?.some((record) => record.id === resumeId)) {
      throw new Error("Choose a stored resume.");
    }
    const db = getDb();
    withTransaction(db, () => {
      const draft = getDraft(key, { db });
      if (!draft || draft.status === "submitted" || draft.status === "submitting") {
        throw new Error("Choose a resume on a draft that is available for review.");
      }
      setResumeOverride(key, resumeId, { db });
      if (draft.status === "approved") setDraftStatus(key, "draft", { db });
    });
    revalidatePath("/");
    return actionOk({ gigKey: key });
  } catch (error) {
    return actionErr(error);
  }
}
