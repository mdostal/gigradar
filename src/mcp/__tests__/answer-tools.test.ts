import { describe, expect, it } from "vitest";
import { deleteAnswer, updateAnswer } from "../../lib/apply/answer-memory.js";
import { callTool, parseJsonResult, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

async function call(name: string, args?: Record<string, unknown>) {
  return parseJsonResult(await callTool(name, args));
}

describe("answer learning through MCP", () => {
  it("waits for the owner once, exposes every ready field, and preserves the filled value", async () => {
    const field = { applicationKey: "sample:1", fieldKey: "salary", question: "What is your desired salary?" };
    const otherField = { ...field, applicationKey: "sample:2" };
    const answer = "$290,000";
    expect(await call("remember_answer", { question: field.question, answer })).toMatchObject({ source: "agent" });
    for (const request of [field, field, otherField]) {
      expect(await call("resolve_application_answer", request)).toEqual({ status: "needs_answer" });
    }
    expect(await call("list_answer_requests")).toMatchObject([
      { ...field, ready: false }, { ...otherField, ready: false },
    ]);

    const saved = await call("remember_answer", { question: " what is your DESIRED salary ", answer, source: "owner" }) as { id: string };
    expect(await call("remember_answer", { question: field.question, answer: "10" })).toMatchObject({ source: "owner", answer });
    expect(await call("list_answer_requests")).toMatchObject([
      { ...field, ready: true }, { ...otherField, ready: true },
    ]);
    expect(await call("resolve_application_answer", field)).toMatchObject({
      status: "ready", answer: { id: saved.id, answer, source: "owner" },
    });

    const use = { ...field, answerId: saved.id, filledValue: "290000" };
    await call("record_application_answer_use", use);
    await call("record_application_answer_use", use);
    expect(await call("list_answer_requests")).toMatchObject([{ ...otherField, ready: true }]);

    updateAnswer(saved.id, "$300,000");
    expect(await call("resolve_application_answer", otherField)).toMatchObject({
      status: "ready", answer: { id: saved.id, answer: "$300,000" },
    });
    deleteAnswer(saved.id);
    expect(await call("list_answer_requests")).toMatchObject([{ ...otherField, ready: false }]);
    expect(await call("list_application_answer_uses", { answerId: saved.id })).toMatchObject([{
      applicationKey: field.applicationKey, fieldKey: field.fieldKey, question: field.question, filledValue: "290000",
    }]);
  });

  it("keeps overlapping questions and reversed relationships distinct", async () => {
    await call("remember_answer", {
      question: "Can you work from Canada for a US employer?",
      answer: "Yes",
      source: "owner",
    });
    for (const question of [
      "Can you work from the US for a Canada employer?",
      "Can you work from US for a Canada employer?",
      "Can you work from Canada for a French employer?",
    ]) {
      expect(await call("resolve_application_answer", { applicationKey: "sample:3", fieldKey: "work", question }))
        .toEqual({ status: "needs_answer" });
    }
  });
});
