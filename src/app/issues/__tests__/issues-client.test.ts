// PANT-3098: on the fallback / page a stuck-application issue offers the
// Open in T3 prompt link and never a host-browser action ("Open browser to
// help clear it" opens a browser on the host). Every issue here is invented.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/app/config/actions", () => ({
  cancelCaptureAction: vi.fn(), checkCaptureReadinessAction: vi.fn(), finishCaptureAction: vi.fn(), startCaptureAction: vi.fn(),
}));
vi.mock("../actions", () => ({
  checkCopilotReadinessAction: vi.fn(), finishApplyCopilotAction: vi.fn(), finishCopilotSessionAction: vi.fn(),
  openApplyCopilotAction: vi.fn(), openCopilotSessionAction: vi.fn(), resolveIssueAction: vi.fn(), retrySourceAction: vi.fn(),
}));

import type { StoredIssue } from "@/lib/notify/issues";
import { IssuesClient } from "../issues-client";

const AT = "2026-11-03T12:00:00.000Z";
const BROWSER_BUTTON = "Open browser to help clear it";

function issue(over: Partial<StoredIssue>): StoredIssue {
  return { id: "i1", severity: "error", source: "apply", title: "Application stuck", message: "Stuck.", context: null, raisedAt: AT, resolvedAt: null, ...over };
}

function html(open: StoredIssue[]): string {
  return renderToStaticMarkup(createElement(IssuesClient, { open, resolved: [], captureEligibleSourceIds: ["board-a"] }));
}

const stuck = issue({
  id: "stuck:board-a:1:" + AT,
  context: { kind: "stuck-application", gigKey: "board-a:1", episodeStartedAt: AT, reason: "captcha", platformId: "ats-a", since: AT, source: "report" },
});

describe("IssuesClient: stuck applications", () => {
  it("renders the Open in T3 prompt link and not the host-browser button", () => {
    const out = html([stuck]);
    expect(out).toContain('aria-label="Open stuck application board-a:1 in T3"');
    expect(out).toContain('href="https://app.t3.codes/new?');
    expect(out).not.toContain(BROWSER_BUTTON);
  });

  it("offers no host-browser or source action even when a stuck issue carries verification-shaped fields", () => {
    const out = html([issue({
      ...stuck,
      title: "Needs human verification",
      context: { ...stuck.context, sourceId: "board-a", blockedUrl: "https://board-a.invalid/check", applyQueueId: 7 },
    })]);
    expect(out).toContain("Open stuck application board-a:1 in T3");
    expect(out).not.toContain(BROWSER_BUTTON);
    expect(out).not.toMatch(/Retry now|Capture login/);
  });

  it("still offers the verification co-pilot for a non-stuck verification issue", () => {
    const out = html([issue({
      title: "Needs human verification",
      source: "runRadar:board-a",
      context: { sourceId: "board-a", blockedUrl: "https://board-a.invalid/check" },
    })]);
    expect(out).toContain(BROWSER_BUTTON);
    expect(out).not.toContain("in T3");
  });
});
