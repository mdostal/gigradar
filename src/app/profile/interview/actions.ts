"use server";

// PANT-2179: thin Server Action wrappers around the adaptive career
// interview (src/lib/career-graph/live-interview.ts), the same engine the
// MCP tools start/continue/complete_career_interview and
// confirm_interview_proposals drive. Every action returns the shared
// ActionResult<T> shape, so a thrown engine error ("No proposal 9 in
// interview 3") reaches the page as a message, never an opaque 500.
import { actionErr, actionOk, type ActionResult } from "@/lib/actions/result";
import {
  completeCareerInterview,
  continueCareerInterview,
  decideInterviewProposals,
  getCareerInterview,
  resumeCareerInterview,
  startCareerInterview,
  type CompletedInterview,
  type InterviewDecisions,
  type InterviewState,
  type InterviewTurnResult,
} from "@/lib/career-graph/live-interview";
import type { CareerDepthProfile, CareerNodeKind, InterviewControl } from "@/lib/store/career-graph";
import type { InterviewModality, InterviewProposal, InterviewSession } from "@/lib/store/career-interviews";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

export async function startInterviewAction(input: {
  depthProfile: "auto" | CareerDepthProfile;
  modality: InterviewModality;
}): Promise<ActionResult<InterviewState>> {
  enterProfile(await renderedProfile());
  try {
    return actionOk(startCareerInterview({ depthProfile: input.depthProfile, modality: input.modality, origin: "owner" }));
  } catch (error) {
    return actionErr(error);
  }
}

export async function resumeInterviewAction(sessionId: number): Promise<ActionResult<InterviewState>> {
  enterProfile(await renderedProfile());
  try {
    return actionOk(resumeCareerInterview(sessionId));
  } catch (error) {
    return actionErr(error);
  }
}

/**
 * One turn: a typed answer, a voice transcript (its spoken controls are
 * honoured), or a control alone. `attachTo` names what an answer to a
 * question with no node was about; staged, that node is a proposal of its own.
 */
export async function continueInterviewAction(input: {
  sessionId: number;
  answer?: string;
  transcript?: string;
  control?: InterviewControl;
  attachTo?: { kind: CareerNodeKind; name: string };
}): Promise<ActionResult<InterviewTurnResult>> {
  enterProfile(await renderedProfile());
  try {
    return actionOk(continueCareerInterview(input));
  } catch (error) {
    return actionErr(error);
  }
}

export async function decideProposalsAction(input: {
  sessionId: number;
  confirm?: "all" | number[];
  reject?: number[];
}): Promise<ActionResult<InterviewDecisions & { session: InterviewSession }>> {
  enterProfile(await renderedProfile());
  try {
    return actionOk(decideInterviewProposals(input));
  } catch (error) {
    return actionErr(error);
  }
}

export async function completeInterviewAction(input: {
  sessionId: number;
  note?: string;
  confirm?: "all" | number[];
  reject?: number[];
}): Promise<ActionResult<CompletedInterview & { decided?: InterviewDecisions }>> {
  enterProfile(await renderedProfile());
  try {
    return actionOk(completeCareerInterview(input));
  } catch (error) {
    return actionErr(error);
  }
}

export async function listProposalsAction(sessionId: number): Promise<ActionResult<InterviewProposal[]>> {
  enterProfile(await renderedProfile());
  try {
    return actionOk(getCareerInterview(sessionId).proposals);
  } catch (error) {
    return actionErr(error);
  }
}
