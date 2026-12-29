import { describe, expect, it } from "vitest";
import { breakingSummary, confirmBreakingLabel } from "@/lib/update/plan-text";
import { formatCountdown, noticeFor } from "../update-notifier";

// This repo has no React Testing Library / DOM-rendering test infra
// (nav-header.test.ts's own comment explains why -- the exported-plain-
// function convention is followed here too): UpdateNotifier itself is
// Tauri-only and not rendered in tests; only its extracted pure countdown
// formatter is exercised directly.
describe("formatCountdown", () => {
  it("formats a multi-minute remaining duration as 'Nm SSs'", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const deadline = now + 5 * 60 * 1000 + 7 * 1000; // 5m07s from now
    expect(formatCountdown(deadline, now)).toBe("5m 07s");
  });

  it("formats a sub-minute remaining duration as just 'Ns'", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const deadline = now + 42 * 1000;
    expect(formatCountdown(deadline, now)).toBe("42s");
  });

  it("rounds a fractional remaining duration up to the next whole second", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const deadline = now + 1500; // 1.5s
    expect(formatCountdown(deadline, now)).toBe("2s");
  });

  it("clamps to 'any moment now' once the deadline has already passed", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    expect(formatCountdown(now - 5000, now)).toBe("any moment now");
    expect(formatCountdown(now, now)).toBe("any moment now");
  });

  it("pads single-digit seconds in the minutes-present case", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const deadline = now + 1 * 60 * 1000 + 3 * 1000; // 1m03s
    expect(formatCountdown(deadline, now)).toBe("1m 03s");
  });
});

describe("noticeFor (#757)", () => {
  const now = Date.parse("2026-01-01T00:00:00.000Z");

  it("an easy update keeps the countdown with Restart now and Snooze", () => {
    const notice = noticeFor({ status: "ReadyToInstall", version: "0.61.0", deadline_ms: now + 42_000 }, now);
    expect(notice?.text).toBe("Update v0.61.0 ready — restarting in 42s to install.");
    expect(notice?.buttons.map((b) => b.command)).toEqual(["install_update", "snooze_update"]);
  });

  it("a breaking update shows the plan's reasons and asks with the Update card's words", () => {
    const notice = noticeFor(
      { status: "NeedsConfirmation", version: "0.61.0", summary: breakingSummary("0.61.0"), reasons: ["0.60.0 is a breaking release: Drops the old store."] },
      now,
    );
    expect(notice).toEqual({
      text: "Updating to 0.61.0 is breaking. A snapshot is taken first, and you can restore it.",
      details: ["0.60.0 is a breaking release: Drops the old store."],
      buttons: [{ label: confirmBreakingLabel("0.61.0"), command: "confirm_update" }],
      dismissible: true,
    });
  });

  it("a failed health check offers Restore for its snapshot", () => {
    const notice = noticeFor({ status: "HealthFailed", version: "0.61.0", problems: ["/api/health answers 500"], snapshot_id: "snap-1" }, now);
    expect(notice?.details).toEqual(["/api/health answers 500"]);
    expect(notice?.buttons).toEqual([{ label: "Restore", command: "restore_update_snapshot", args: { snapshotId: "snap-1" } }]);
  });

  it("says what it waits for, and shows nothing while checking or up to date", () => {
    expect(noticeFor({ status: "Waiting", version: "0.61.0", message: "Waiting to restart: a scan is running." }, now)?.text).toBe(
      "Waiting to restart: a scan is running. Update v0.61.0 installs once it is done.",
    );
    expect(noticeFor({ status: "Checking" }, now)).toBeNull();
    expect(noticeFor({ status: "UpToDate" }, now)).toBeNull();
    expect(noticeFor({ status: "Error", message: "offline" }, now)).toBeNull();
  });
});
