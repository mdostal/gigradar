import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  listAnswers, listAnswerRequests, listAnswerUses, recordAnswerUse, rememberAnswer, resolveApplicationAnswer,
} from "../../lib/apply/answer-memory.js";
import { READ_ONLY, WRITE, WRITE_IDEMPOTENT, runTool } from "../tool-kit.js";

const text = z.string().trim().min(1);
const field = {
  applicationKey: text.describe("Stable identifier of this application, reused across retries."),
  fieldKey: text.describe("Stable identifier of the field within the application."),
  question: text.describe("Exact question from the form, including relevant qualifiers."),
};

export function registerAnswerTools(server: McpServer): void {
  server.registerTool("list_answers", {
    title: "List saved answers",
    description: "List saved answers and their provenance. Agent entries await owner confirmation.",
    annotations: READ_ONLY,
  }, () => runTool(listAnswers));

  server.registerTool("remember_answer", {
    title: "Remember answer",
    description: "Save an answer. Set source to owner only when the owner explicitly gave or confirmed this exact answer. Guesses and inferences must never be used on a form.",
    inputSchema: { question: text, answer: text, source: z.enum(["owner", "agent"]).default("agent") },
    annotations: WRITE,
  }, ({ question, answer, source }) => runTool(() => rememberAnswer(question, answer, source)));

  server.registerTool("list_answer_requests", {
    title: "List answer requests",
    description: "List waiting application fields. A ready entry has a confirmed answer and can be retried at its application and field keys.",
    annotations: READ_ONLY,
  }, () => runTool(listAnswerRequests));

  server.registerTool("resolve_application_answer", {
    title: "Resolve application answer",
    description: "Look up an exact owner-confirmed answer. On needs_answer, leave the field untouched and pause the application. Retry this field when its request is ready.",
    inputSchema: field,
    annotations: WRITE_IDEMPOTENT,
  }, ({ applicationKey, fieldKey, question }) =>
    runTool(() => resolveApplicationAnswer(applicationKey, fieldKey, question)));

  server.registerTool("record_application_answer_use", {
    title: "Record application answer use",
    description: "After the form accepts a saved answer, record the answer ID from resolve_application_answer and the value actually entered. This clears the matching pending field.",
    inputSchema: { ...field, answerId: text, filledValue: z.string().min(1) },
    annotations: WRITE_IDEMPOTENT,
  }, ({ applicationKey, fieldKey, answerId, question, filledValue }) => runTool(() => {
    recordAnswerUse(applicationKey, fieldKey, answerId, question, filledValue);
    return { recorded: true };
  }));

  server.registerTool("list_application_answer_uses", {
    title: "List application answer uses",
    description: "Trace where a saved answer was used, including the value entered before any edits.",
    inputSchema: { answerId: text },
    annotations: READ_ONLY,
  }, ({ answerId }) => runTool(() => listAnswerUses(answerId)));
}
