import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/notify/desktop", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { revalidatePath } from "next/cache";
import { receiveCardeaEvent } from "@/lib/cardea/ingest";
import { closeDb, getDb } from "@/lib/store/db";
import { recordApplication, recordScan } from "@/lib/store";
import { listInteractions } from "@/lib/store/people";
import { answerCardeaQuestionAction } from "../cardea-actions";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-cardea-action-test-"));
  vi.stubEnv("GIGRADAR_DB_PATH", path.join(dir, "gigs.db"));
  getDb();
  vi.mocked(revalidatePath).mockClear();
});
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

it("files the event where the owner says, and reports a question that is not there", async () => {
  recordScan([{ sourceId: "b", isFullScan: false, gigs: [{ sourceId: "b", externalId: "1", title: "Analyst", company: "Northwind Robotics", url: "https://northwind.example/1" }] }]);
  recordApplication({ gigKey: "b:1", channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-07-01T09:00:00.000Z" }, { learnedFrom: "manual" });
  const { questionId } = receiveCardeaEvent({
    contractVersion: "1", eventId: "e1", type: "message.received", occurredAt: "2026-07-04T10:00:00Z", account: "a", channel: "sms",
    person: { name: "Pat", employer: "Northwind Robotics" }, message: { id: "m1", text: "Are you free to talk?" },
  }, { payRules: [], mustNotSay: [] });
  expect(await answerCardeaQuestionAction(999, "gig:b:1")).toMatchObject({ ok: false });
  expect(revalidatePath).not.toHaveBeenCalled();
  expect(await answerCardeaQuestionAction(questionId!, "gig:b:1")).toMatchObject({ ok: true, data: { changes: expect.arrayContaining(["history"]) } });
  expect(listInteractions({ gigKeys: ["b:1"] })).toHaveLength(1);
  expect(revalidatePath).toHaveBeenCalledWith("/pipeline");
});
