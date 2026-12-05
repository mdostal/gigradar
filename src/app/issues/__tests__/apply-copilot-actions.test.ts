// PANT-1867: the verification co-pilot opened on an application that stopped
// on a challenge. openApplyCopilotAction() reads the queue item and URL from
// the stored issue (never from the client); finishApplyCopilotAction() closes
// the window and resolves the issue, then either puts the parked item back in
// the queue or, when the owner sent the form themselves in that window,
// records it as sent so the engine never sends it a second time.
// The browser itself is mocked: these tests are about the actions' logic.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/notify/desktop", () => ({
  sendDesktopNotification: vi.fn(async () => undefined),
}));

const openApplyCopilotSessionMock = vi.fn();
const closeCopilotSessionMock = vi.fn();
vi.mock("@/lib/auth/verification-copilot-session", () => ({
  openCopilotSession: vi.fn(),
  getCopilotPage: vi.fn(),
  openApplyCopilotSession: (...args: unknown[]) =>
    openApplyCopilotSessionMock(...args),
  closeCopilotSession: (...args: unknown[]) => closeCopilotSessionMock(...args),
}));

import { revalidatePath } from "next/cache";
import { HUMAN_VERIFICATION_ISSUE_TITLE } from "@/lib/apply/apply-loop";
import { listIssues, raiseIssue } from "@/lib/notify/issues";
import {
  claimNextApplyItem,
  completeApplyItem,
  enqueueApplication,
  getApplyItem,
} from "@/lib/store/apply-queue";
import { listApplications } from "@/lib/store/applications";
import { closeDb, getDb } from "@/lib/store/db";
import { recordScan } from "@/lib/store/gigs";
import { finishApplyCopilotAction, openApplyCopilotAction } from "../actions";

const NOW = "2026-03-02T09:00:00.000Z";
const URL_FORM =
  "https://job-boards.greenhouse.io/examplerobotics/jobs/4000001";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "gigradar-apply-copilot-test-"),
  );
  vi.stubEnv("XDG_DATA_HOME", tmpDir);
  vi.stubEnv("GIGRADAR_DB_PATH", path.join(tmpDir, "gigs.db"));
  getDb();
  vi.mocked(revalidatePath).mockClear();
  openApplyCopilotSessionMock.mockReset();
  closeCopilotSessionMock.mockReset();
});

afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** A queue item parked as needs-human, as the apply loop leaves it after a challenge. */
function parkedItem(opts: { outcomeUnknown?: boolean } = {}): number {
  recordScan(
    [
      {
        sourceId: "example-board",
        gigs: [
          {
            sourceId: "example-board",
            externalId: "4000001",
            title: "Staff Platform Engineer",
            company: "Example Robotics",
            url: URL_FORM,
            tier: "green",
            matchBand: "in-band",
          },
        ],
      },
    ],
    { now: NOW },
  );
  const { item } = enqueueApplication(
    {
      gigKey: "example-board:4000001",
      platform: "greenhouse",
      url: URL_FORM,
      company: "Example Robotics",
      role: "Staff Platform Engineer",
    },
    { now: NOW },
  );
  const claimed = claimNextApplyItem({ platform: "greenhouse", now: NOW });
  expect(claimed?.id).toBe(item.id);
  completeApplyItem(
    item.id,
    {
      status: "needs-human",
      claimSeq: claimed!.claimSeq,
      outcomeUnknown: opts.outcomeUnknown,
    },
    { now: NOW },
  );
  expect(getApplyItem(item.id)).toMatchObject({
    state: "parked",
    lastStatus: "needs-human",
  });
  return item.id;
}

async function verificationIssue(
  queueId: number,
  over: { title?: string; blockedUrl?: string } = {},
): Promise<string> {
  return raiseIssue({
    severity: "warning",
    source: "apply:example-board:4000001",
    title: over.title ?? HUMAN_VERIFICATION_ISSUE_TITLE,
    message:
      "Staff Platform Engineer at Example Robotics: the form stopped on a reCAPTCHA.",
    context: {
      applyQueueId: queueId,
      gigKey: "example-board:4000001",
      blockedUrl: over.blockedUrl ?? URL_FORM,
      challengeKind: "recaptcha",
    },
  });
}

describe("openApplyCopilotAction", () => {
  it("opens the co-pilot on the URL and queue item the stored issue names", async () => {
    const queueId = parkedItem();
    const issueId = await verificationIssue(queueId);
    openApplyCopilotSessionMock.mockResolvedValue({
      sessionId: "session-1",
      sourceId: `apply:${queueId}`,
    });

    const result = await openApplyCopilotAction(issueId);

    expect(result).toEqual({
      ok: true,
      data: { sessionId: "session-1", sessionKey: `apply:${queueId}` },
    });
    expect(openApplyCopilotSessionMock).toHaveBeenCalledWith(queueId, URL_FORM);
  });

  it("refuses an issue that is not an application waiting on verification", async () => {
    const queueId = parkedItem();
    const issueId = await verificationIssue(queueId, {
      title: "Something else",
    });

    const result = await openApplyCopilotAction(issueId);

    expect(result).toMatchObject({
      ok: false,
      error: expect.stringMatching(
        /not an application waiting on human verification/,
      ),
    });
    expect(openApplyCopilotSessionMock).not.toHaveBeenCalled();
  });

  it("refuses an issue that is no longer open", async () => {
    const result = await openApplyCopilotAction("no-such-issue");
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringMatching(/no longer open/),
    });
    expect(openApplyCopilotSessionMock).not.toHaveBeenCalled();
  });

  it("reports a browser that will not open as an error", async () => {
    const issueId = await verificationIssue(parkedItem());
    openApplyCopilotSessionMock.mockRejectedValue(
      new Error("verification co-pilot: Chrome is not installed."),
    );

    expect(await openApplyCopilotAction(issueId)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/Chrome is not installed/),
    });
  });
});

describe("finishApplyCopilotAction", () => {
  it("closes the window, puts the application back in the queue and resolves the issue", async () => {
    const queueId = parkedItem();
    const issueId = await verificationIssue(queueId);

    const result = await finishApplyCopilotAction("session-1", issueId);

    expect(result).toEqual({
      ok: true,
      data: { resumed: true, note: "The application is back in the queue." },
    });
    expect(closeCopilotSessionMock).toHaveBeenCalledWith("session-1");
    expect(getApplyItem(queueId)).toMatchObject({ state: "queued" });
    expect(listIssues({ open: true }).map((i) => i.id)).not.toContain(issueId);
    expect(vi.mocked(revalidatePath).mock.calls.map((c) => c[0])).toEqual(
      expect.arrayContaining(["/issues", "/apply", "/"]),
    );
  });

  it("does not requeue an application whose submit was already clicked, and says why", async () => {
    const queueId = parkedItem({ outcomeUnknown: true });
    const issueId = await verificationIssue(queueId);

    const result = await finishApplyCopilotAction("session-1", issueId);

    expect(result).toMatchObject({
      ok: true,
      data: {
        resumed: false,
        note: expect.stringMatching(/may already have been sent/),
      },
    });
    expect(getApplyItem(queueId)).toMatchObject({
      state: "parked",
      needsCheck: true,
    });
    expect(closeCopilotSessionMock).toHaveBeenCalledWith("session-1");
  });

  it("records an application the owner sent in the window as sent, so it is never sent again", async () => {
    const queueId = parkedItem();
    const issueId = await verificationIssue(queueId);

    const result = await finishApplyCopilotAction("session-1", issueId, "sent");

    expect(result).toEqual({
      ok: true,
      data: {
        resumed: false,
        note: "Recorded as sent. It will not be sent again.",
      },
    });
    expect(closeCopilotSessionMock).toHaveBeenCalledWith("session-1");
    expect(getApplyItem(queueId)).toMatchObject({ state: "done" });
    expect(listApplications().map((a) => a.gigKey)).toContain(
      "example-board:4000001",
    );
    expect(claimNextApplyItem({ platform: "greenhouse", now: NOW })).toBeNull();
    expect(listIssues({ open: true }).map((i) => i.id)).not.toContain(issueId);
    expect(vi.mocked(revalidatePath).mock.calls.map((c) => c[0])).toEqual(
      expect.arrayContaining(["/issues", "/apply", "/"]),
    );
  });

  it("records as sent an application whose submit was already clicked", async () => {
    const queueId = parkedItem({ outcomeUnknown: true });
    const issueId = await verificationIssue(queueId);

    const result = await finishApplyCopilotAction("session-1", issueId, "sent");

    expect(result).toMatchObject({ ok: true, data: { resumed: false } });
    expect(getApplyItem(queueId)).toMatchObject({ state: "done" });
  });

  it("still closes the window when the issue is gone", async () => {
    const result = await finishApplyCopilotAction("session-1", "no-such-issue");

    expect(result.ok).toBe(false);
    expect(closeCopilotSessionMock).toHaveBeenCalledWith("session-1");
  });
});
