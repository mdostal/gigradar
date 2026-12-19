// Applying in T3's own browser (PANT-2014): the apply engine fills the next
// queued form in the preview browser of the user's T3 thread, in a
// background tab (shadow focus), instead of a Playwright browser of its own.
//
// T3's `preview_*` tools can only be called by the agent, so the engine's
// browser calls come back to the agent one at a time (src/lib/apply/
// t3-relay.ts): t3_apply_start returns the first call, the agent makes it
// in T3 and hands the result to t3_apply_step, which returns the next call,
// until the run's outcome comes back instead.
//
// The run is runNextApplication(), the same as `npm run apply:drain`: the
// submit policy (evaluateAutoFire()) decides every send, the kill switch,
// cap and dry run apply, and the result is recorded. The tab is revealed
// (shown to the user) only when a person is needed: on a CAPTCHA, sign-in
// or emailed code (the handoff), and for the final review when the submit
// policy held a filled form back (status "filled"). Otherwise it stays in
// the background, and its tabId comes back so the next run can reuse it.
//
// A preview call's arguments can carry what is typed into the form (a saved
// answer, the owner's email): the agent types it. Nothing secret is ever an
// answer, and outcomes carry no answer values.
import { sweepStuck } from "../../lib/apply/stuck.js";
import { peekRawConfig } from "../../lib/config/save.js";
import { randomUUID } from "node:crypto";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { runNextApplication, type ApplyLoopStep } from "../../lib/apply/apply-loop.js";
import { createT3PreviewActuator, revealOnHandOff, type T3PreviewActuator } from "../../lib/apply/engine/t3-preview-actuator.js";
import { createPreviewRelay, type PreviewRelay, type RelayEvent } from "../../lib/apply/t3-relay.js";
import { ConfigSchema } from "../../lib/config/schema.js";
import { readRawConfig } from "../../lib/config/save.js";
import type { Config } from "../../lib/types.js";
import { runTool, WRITE_OPEN_WORLD } from "../tool-kit.js";

/** A run nobody has stepped for this long is stopped: its pending call fails, so the engine records the attempt and lets the item go. */
export const T3_APPLY_IDLE_MS = 10 * 60_000;
const MAX_SESSIONS = 4;

interface RunEnd {
  step: ApplyLoopStep;
  tabId: string | undefined;
  /** Whether the tab was shown to the user, for a handoff or the final review. */
  revealed: boolean;
  revealError?: string;
}

interface Session {
  relay: PreviewRelay<RunEnd>;
  idle: ReturnType<typeof setTimeout> | undefined;
}

const sessions = new Map<string, Session>();

/** Unresolved config, as `npm run apply:drain` reads it: the loop needs no secret. Re-read per item so the kill switch reaches a running run. */
function readConfig(): Config {
  const parsed = ConfigSchema.safeParse(readRawConfig());
  if (!parsed.success) throw new Error("gigradar config: your saved configuration is incomplete or invalid; check /config first.");
  return parsed.data as Config;
}

/** What a run ended with. Statuses, reasons and ids; never an answer's value. */
function outcomeOf({ step, tabId, revealed, revealError }: RunEnd) {
  if (!step.ran) return { ran: false, reason: step.reason, detail: step.detail, availableAt: step.availableAt };
  const { result, item } = step;
  return {
    ran: true,
    tabId: tabId ?? null,
    tabRevealed: revealed,
    ...(revealError ? { revealError } : {}),
    gigKey: item.gigKey,
    platform: item.platform,
    queueState: item.state,
    attemptId: step.attemptId,
    status: result.status,
    reasons: result.reasons,
    confirmation: result.confirmation ?? null,
    unanswered: result.unanswered.map((q) => q.label),
    humanVerification: result.humanVerification ?? null,
    submitAttempted: result.submitAttempted,
    resumeUsed: result.resumeUsed ?? null,
    resumeTailoring: step.resumeTailoring,
    deferredUntil: step.deferredUntil,
  };
}

const INSTRUCTIONS =
  "Make this exact call with T3's preview tool of the same name (tool, args as given), then pass its result, or its error message, to t3_apply_step with this sessionId and callId. Do not change the arguments.";

function endInstructions({ step, revealed, tabId }: RunEnd): string {
  if (!step.ran) return "Nothing was run. Call t3_apply_start again when the queue has an application ready.";
  const status = step.result.status;
  if (status === "needs-human") {
    return revealed
      ? "The tab was revealed to the user and left as it stands: tell them what it needs. gigradar never answers a CAPTCHA or a security code."
      : "The page needs a person (a CAPTCHA, sign-in or code), but the tab could not be shown: tell the user which tab it is.";
  }
  if (status === "filled") {
    return revealed
      ? "The form is filled and the submit policy held the send: the tab was revealed for the user's review. Tell them it is ready to check; do not submit it yourself."
      : "The form is filled and the submit policy held the send, but the tab could not be shown: tell the user which tab to review.";
  }
  return tabId
    ? `The run is over. For the next queued application, call t3_apply_start with tabId "${tabId}" to reuse this background tab, or call t3_preview_close with tabId "${tabId}" once the batch is done.`
    : "The run is over. Call t3_apply_start again for the next queued application.";
}

async function advance(sessionId: string, session: Session) {
  const event: RelayEvent<RunEnd> = await session.relay.next();
  if (session.idle) clearTimeout(session.idle);
  if (event.kind === "call") {
    session.idle = setTimeout(() => {
      sessions.delete(sessionId);
      try {
        session.relay.reject(event.call.callId, "the agent stopped relaying preview calls");
      } catch {
        // Already answered.
      }
    }, T3_APPLY_IDLE_MS);
    session.idle.unref?.();
    return { sessionId, done: false, call: event.call, instructions: INSTRUCTIONS };
  }
  sessions.delete(sessionId);
  if (event.kind === "error") throw new Error(`T3 apply run stopped: ${event.message}`);
  if (event.value.step.ran && event.value.step.result.status === "needs-human") {
    sweepStuck(Date.now(), { config: peekRawConfig() });
  }
  return {
    sessionId,
    done: true,
    outcome: outcomeOf(event.value),
    instructions: endInstructions(event.value),
  };
}

/** An agent may hand back the tool's JSON text rather than the object: read it as the object. */
function parsedResult(result: unknown): unknown {
  if (typeof result !== "string" || !result.trimStart().startsWith("{")) return result;
  try {
    return JSON.parse(result);
  } catch {
    return result;
  }
}

export function registerT3ApplyTools(server: McpServer): void {
  server.registerTool("t3_apply_start", {
    title: "Apply to the next queued gig in T3's browser",
    description:
      "Runs the next queued application for a platform in T3's preview browser, in a background tab the user does not see (shadow focus). Returns the first preview_* call for you to make in T3; hand each result to t3_apply_step. The submit policy decides whether the form is sent; the kill switch, daily cap and dry run apply. With per-application resumes on, the run tailors a resume to the listing, uploads it and records it on the application itself (no tailor_resume or attach_tailored_resume call is needed), and sends the stored resume when the tailored one is not ready; `outcome.resumeTailoring` says which. On a CAPTCHA, sign-in or emailed code the tab is revealed to the user. Only for an agent running inside T3 Code.",
    inputSchema: {
      platform: z.string().trim().min(1).describe('Apply queue platform, e.g. "greenhouse".'),
      tabId: z.string().trim().min(1).optional().describe("Fill in this T3 preview tab instead of opening a new background one."),
      profileId: z.string().trim().min(1).optional().describe("T3 browser profile for a new tab (its logins are used). Default: the user's default profile."),
      tailorResumePerApplication: z.boolean().optional().describe("Tailor a resume to the listing for this run, or false to send the stored one. Default: the config's apply.tailorResumePerApplication."),
    },
    annotations: WRITE_OPEN_WORLD,
  }, ({ platform, tabId, profileId, tailorResumePerApplication }) =>
    runTool(async () => {
      if (sessions.size >= MAX_SESSIONS) throw new Error(`${MAX_SESSIONS} T3 apply runs are already in progress: finish one first`);
      let actuator: T3PreviewActuator | undefined;
      let handedOff = false;
      const relay = createPreviewRelay(async (tools): Promise<RunEnd> => {
        const step = await runNextApplication({
          platform,
          config: readConfig,
          tailorResumePerApplication,
          lane: `t3-${process.pid}-${Date.now()}`,
          openActuator: () => (actuator = createT3PreviewActuator(tools, { tabId, profileId })),
          // The CAPTCHA, sign-in or code is the user's to answer: show them the tab, as filled.
          handOff: async () => (handedOff = actuator ? await revealOnHandOff(actuator)() : false),
        });
        const end: RunEnd = { step, tabId: actuator?.tabId, revealed: handedOff };
        // The final review: the policy held a filled form back, so the owner sees it as filled.
        if (step.ran && step.result.status === "filled" && actuator?.tabId) {
          try {
            await actuator.reveal();
            end.revealed = true;
          } catch (e) {
            end.revealError = e instanceof Error ? e.message : String(e);
          }
        }
        return end;
      });
      const sessionId = randomUUID();
      const session: Session = { relay, idle: undefined };
      sessions.set(sessionId, session);
      return advance(sessionId, session);
    }));

  server.registerTool("t3_apply_step", {
    title: "Hand a T3 preview result back to the apply run",
    description:
      "Pass the result of the preview_* call t3_apply_start or t3_apply_step asked for (or the error it failed with). Returns the next call to make, or the run's outcome when it is done.",
    inputSchema: {
      sessionId: z.string().trim().min(1),
      callId: z.number().int().positive(),
      result: z.unknown().optional().describe("The preview tool's structured result, as T3 returned it."),
      error: z.string().max(5000).optional().describe("The call's error message, when it failed. Leave result unset."),
    },
    annotations: WRITE_OPEN_WORLD,
  }, ({ sessionId, callId, result, error }) =>
    runTool(async () => {
      const session = sessions.get(sessionId);
      if (!session) throw new Error(`no T3 apply run "${sessionId}" (it finished, or stopped after ${T3_APPLY_IDLE_MS / 60_000} idle minutes)`);
      if (error !== undefined) session.relay.reject(callId, error);
      else session.relay.resolve(callId, parsedResult(result));
      return advance(sessionId, session);
    }));
}
