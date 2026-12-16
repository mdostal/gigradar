import { applicationProblems } from "../outbound/application.js";
import { requireSafeOutbound } from "../outbound/sanitize.js";
// Approving or rejecting a draft, for every surface (the dashboard's
// /drafts page and the MCP server's set_draft_status). One implementation
// so the "on-approval" submit mode behaves the same wherever the owner
// approves: approving a draft whose source has a SubmitAdapter sends it
// through attemptSubmit() (submit-runner.ts), which asks the policy engine.
//
// Reads the raw, unresolved config (readRawConfig): the submit policy and
// apply profile hold no secrets, so nothing here resolves one.
import { readRawConfig } from "../config/save.js";
import { ConfigSchema } from "../config/schema.js";
import { getDb, withTransaction } from "../store/db.js";
import { getDraft, setDraftStatus } from "../store/drafts.js";
import { getGig } from "../store/gigs.js";
import type { Config } from "../types.js";
import { resolveSubmitMode } from "./submit-policy.js";
import { attemptSubmit, type SubmitOutcome } from "./submit-runner.js";

/**
 * Records the owner's review. Returns the submit outcome when approving
 * also sent (or tried to send) the application under "on-approval", and
 * undefined when approving only recorded the sign-off. Throws for a
 * missing draft or one that is already submitted or in flight.
 */
export async function reviewDraft(gigKey: string, status: "approved" | "rejected"): Promise<SubmitOutcome | undefined> {
  const invalidConfig: SubmitOutcome = {
    status: "not-submitted", mode: undefined, dryRun: false,
    reasons: ["Draft approved, but the submit configuration could not be read or validated. Check /config."],
  };
  const parsed = (() => {
    if (status !== "approved") return;
    try { return ConfigSchema.safeParse(readRawConfig()); }
    catch { return undefined; }
  })();
  const db = getDb();
  withTransaction(db, () => {
    const draft = getDraft(gigKey, { db });
    if (draft && (draft.status === "submitted" || draft.status === "submitting")) {
      throw new Error(`draft "${gigKey}" is already "${draft.status}" and can't be re-reviewed`);
    }
    if (draft && status === "approved") {
      requireSafeOutbound(applicationProblems(draft.content, getGig(gigKey, { db }), parsed?.success ? parsed.data.outbound : undefined));
    }
    setDraftStatus(gigKey, status, { db });
  });
  if (status !== "approved") return undefined;
  if (!parsed?.success) return invalidConfig;
  const gig = getGig(gigKey);
  if (!gig) return undefined;
  const config = parsed.data as Config;
  if (resolveSubmitMode(gig, config).mode !== "on-approval") return undefined;
  if (!config.applyProfile) {
    return {
      status: "not-submitted", mode: "on-approval", dryRun: false,
      reasons: ["Draft approved, but on-approval submission requires an application profile."],
    };
  }
  return attemptSubmit(gigKey, config, config.applyProfile);
}
