// Optional adapter for Minerva's staged human questions. The host owns
// run storage and delivery. Never forward the browser snapshot or a code.
import type { OwnerAction } from "../../src/lib/apply/browser-report.js";

export function parkedApplication(runId: string, reportId: string, owner: OwnerAction) {
  const question = {
    id: reportId, channel: "human", suggested_channel: "human", confidence: 1,
    status: "pending", text: owner.message, reason: owner.reason,
  };
  const { gigKey, episodeId } = owner;
  return {
    questions: { run_id: runId, pending: [question], all: [question] },
    async answer(event: { run_id: string; id: string; channel: string; answer: string },
      call: (tool: string, input: Record<string, string>) => Promise<unknown>) {
      if (event.run_id !== runId || event.id !== reportId || event.channel !== "human" || event.answer !== "done")
        throw new Error("Expected completion of this human question in the visible tab");
      const result = await call("set_stuck_application_state", {
        gigKey, episodeId, questionId: reportId, state: "owner-cleared", holder: runId, note: "Owner confirmed in thread",
      });
      if (!result || typeof result !== "object" || !("state" in result) || result.state !== "owner-cleared")
        throw new Error("Clearance rejected");
      return call("resume_stuck_application", { gigKey, episodeId, holder: runId });
    },
  };
}
