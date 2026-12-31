import { describe, expect, it } from "vitest";
import { receiveCardeaEvent } from "../../lib/cardea/ingest.js";
import type { CardeaAnswer } from "../../lib/cardea/contract.js";
import { listApplicationLedger, recordApplication, recordScan } from "../../lib/store/index.js";
import { connectedClient, useIsolatedGigradarHome, validConfigDoc, writeHandEditedConfig } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

/** An invitation from a company with two open applications: it asks. */
function askedInvitation(): CardeaAnswer {
  recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: ["data", "sre"].map((externalId) => ({
    sourceId: "exampleboard", externalId, title: externalId === "data" ? "Data Engineer" : "Reliability Engineer", company: "Kestrel Analytics", url: `https://kestrelanalytics.example/jobs/${externalId}`,
  })) }]);
  for (const id of ["data", "sre"]) recordApplication({ gigKey: `exampleboard:${id}`, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-07-01T09:00:00.000Z" }, { learnedFrom: "manual" });
  return receiveCardeaEvent({
    contractVersion: "1", eventId: "e1", type: "message.received", occurredAt: "2026-07-04T10:00:00Z", account: "owner@mail.example", channel: "email",
    person: { address: "sam@kestrelanalytics.example" }, thread: { id: "t" },
    message: { id: "m1", subject: "Your application", text: "We would like to invite you to interview for the role. Which times suit you?", listMail: false },
  }, { payRules: [], mustNotSay: [] });
}

const json = (result: unknown) => JSON.parse((result as { content: { text: string }[] }).content[0]!.text);

describe("Cardea event tools", () => {
  it("list a question, take the owner's answer once, and show the context", async () => {
    writeHandEditedConfig(validConfigDoc({ cardea: { inboundToken: "env:CARDEA_INBOUND_TOKEN", mustNotSay: ["The move."] } }));
    const { questionId } = askedInvitation();
    const { client, close } = await connectedClient();
    try {
      const listed = json(await client.callTool({ name: "list_cardea_questions", arguments: {} }));
      expect(listed.questions).toMatchObject([{ id: questionId }]);
      const answer = () => client.callTool({ name: "answer_cardea_question", arguments: { id: questionId, answer: "gig:exampleboard:sre" } });
      expect(json(await answer())).toMatchObject({ alreadyAnswered: false, changes: expect.arrayContaining(["stage: interview"]) });
      expect(json(await answer())).toMatchObject({ alreadyAnswered: true, changes: [] });
      expect(Object.fromEntries(listApplicationLedger().map((a) => [a.gigKey, a.stage]))).toEqual({ "exampleboard:data": "applied", "exampleboard:sre": "interview" });
      expect((await client.callTool({ name: "answer_cardea_question", arguments: { id: questionId, answer: "none" } })).isError).toBe(true);
      expect(json(await client.callTool({ name: "list_cardea_questions", arguments: {} })).questions).toEqual([]);

      const context = json(await client.callTool({ name: "get_cardea_context", arguments: { gigKey: "exampleboard:sre" } }));
      expect(context).toMatchObject({ application: { stage: "interview" } });
      expect(context.mustNotSay).toContain("The move.");
      expect(JSON.stringify(context)).not.toContain("CARDEA_INBOUND_TOKEN");
    } finally {
      await close();
    }
  });
});
