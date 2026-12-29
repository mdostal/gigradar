import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// revalidatePath() asserts a real Next.js request context that doesn't exist under vitest.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { revalidatePath } from "next/cache";
import { recallAnswers, rememberAnswer } from "@/lib/apply/answer-memory";
import { listConfirmedDraftAnswers } from "@/lib/content/answer-sources";
import { closeDb } from "@/lib/store";
import { confirmAnswerAction, editAnswerAction } from "../actions";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-answers-actions-test-"));
  process.env.GIGRADAR_DB_PATH = path.join(tmpDir, "gigs.db");
  vi.mocked(revalidatePath).mockClear();
  rememberAnswer({ topic: "notice-period", question: "What is your notice period?", answer: "Two weeks", savedBy: "agent" });
});

afterEach(() => {
  closeDb();
  delete process.env.GIGRADAR_DB_PATH;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return data;
}

describe("/answers actions (PANT-3135)", () => {
  it("the agent's save is not reused by drafts until the owner confirms it", async () => {
    expect(listConfirmedDraftAnswers()).toEqual([]);

    await confirmAnswerAction(form({ topic: "notice-period", seen: "Two weeks" }));

    expect(recallAnswers()[0]).toMatchObject({ answer: "Two weeks", savedBy: "owner" });
    expect(listConfirmedDraftAnswers()).toEqual([{ id: "notice-period", question: "What is your notice period?", answer: "Two weeks" }]);
    expect(revalidatePath).toHaveBeenCalledWith("/answers");
  });

  it("edit then confirm saves the owner's text as confirmed", async () => {
    await editAnswerAction(form({ topic: "notice-period", seen: "Two weeks", answer: "One month" }));

    expect(listConfirmedDraftAnswers()).toEqual([{ id: "notice-period", question: "What is your notice period?", answer: "One month" }]);
  });

  it("refuses an empty edit and a confirm of text the owner did not see", async () => {
    await expect(editAnswerAction(form({ topic: "notice-period", seen: "Two weeks", answer: "  " }))).rejects.toThrow(/Type an answer/);
    await expect(confirmAnswerAction(form({ topic: "notice-period", seen: "Immediately" }))).rejects.toThrow(/changed since it was shown/);
    expect(recallAnswers()[0]).toMatchObject({ answer: "Two weeks", savedBy: "agent" });
  });
});
