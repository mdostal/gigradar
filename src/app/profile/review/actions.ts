"use server";

// PANT-2180: thin Server Action wrappers around the sleep-time consolidation
// queue (src/lib/episodes/consolidate.ts), the same engine the MCP tools
// run_consolidation and decide_consolidation_proposals drive. Nothing is
// promoted except what the owner approves here; every action returns the
// shared ActionResult<T> shape.
import { actionErr, actionOk, type ActionResult } from "@/lib/actions/result";
import { readRawConfig } from "@/lib/config/save";
import {
  decideConsolidationProposals,
  runConsolidation,
  type ConsolidationDecision,
  type ConsolidationDecisionResult,
  type ConsolidationRunResult,
} from "@/lib/episodes/consolidate";
import { consolidationOwner } from "@/lib/episodes/intake";
import { listConsolidationProposals, type ConsolidationProposal } from "@/lib/store/episodes";
import type { Config } from "@/lib/types";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

export async function decideReviewAction(decision: ConsolidationDecision): Promise<ActionResult<ConsolidationDecisionResult>> {
  enterProfile(await renderedProfile());
  try {
    return actionOk(decideConsolidationProposals(decision));
  } catch (error) {
    return actionErr(error);
  }
}

/** Re-reads unconsolidated episodes into the queue; the owner is taken from the raw config (no secret is resolved). */
export async function runConsolidationAction(): Promise<ActionResult<ConsolidationRunResult>> {
  enterProfile(await renderedProfile());
  try {
    const raw = readRawConfig() as Partial<Config>;
    const owner = consolidationOwner({ episodes: raw.episodes, profile: raw.profile ?? ({ name: "" } as Config["profile"]) });
    return actionOk(runConsolidation({ owner }));
  } catch (error) {
    return actionErr(error);
  }
}

export async function listPendingAction(): Promise<ActionResult<ConsolidationProposal[]>> {
  enterProfile(await renderedProfile());
  try {
    return actionOk(listConsolidationProposals({ status: "proposed" }));
  } catch (error) {
    return actionErr(error);
  }
}
