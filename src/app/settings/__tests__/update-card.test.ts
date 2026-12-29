// The update card on /settings (#667). Versions, snapshots and messages are invented.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import type { UpdateOverview } from "@/lib/update/overview";
import { UpdateCard } from "../update-card";

const base: UpdateOverview = {
  running: "0.1.0",
  plan: null,
  checkError: null,
  last: null,
  snapshots: [],
  canUpdate: true,
  pending: false,
};
const render = (overview: Partial<UpdateOverview>) => renderToStaticMarkup(createElement(UpdateCard, { overview: { ...base, ...overview } }));

describe("UpdateCard", () => {
  it("shows the running version, up to date and no result yet", () => {
    const html = render({});
    expect(html).toContain("0.1.0");
    expect(html).toContain("Up to date");
    expect(html).toContain("None yet");
    expect(html).not.toContain("Restore");
  });

  it("offers an easy update with one button", () => {
    const html = render({ plan: { current: "0.1.0", target: "0.2.0", kind: "compatible", steps: [], dataReversible: true, reasons: [], schemaVersion: 2 } });
    expect(html).toContain("Update to 0.2.0");
  });

  it("warns about a breaking update and asks for a review first", () => {
    const html = render({
      plan: { current: "0.1.0", target: "0.3.0", kind: "breaking", steps: [], dataReversible: false, reasons: ["0.2.0 is a breaking release: Drops a tool."], schemaVersion: 2 },
    });
    expect(html).toContain("0.3.0 (breaking)");
    expect(html).toContain("0.2.0 is a breaking release: Drops a tool.");
    expect(html).toContain("Review and update to 0.3.0");
    expect(html).not.toContain(">Update to 0.3.0<");
  });

  it("shows the last result and a Restore button while a snapshot exists", () => {
    const html = render({
      last: { status: "rolled-back", from: "0.1.0", to: "0.2.0", at: "2026-12-01T10:00:00.000Z", message: "The update to 0.2.0 failed its health check and was undone." },
      snapshots: [{ id: "snap-1", createdAt: "2026-12-01T09:59:00.000Z", expiresAt: "2026-12-15T09:59:00.000Z", fromVersion: "0.1.0", toVersion: "0.2.0" }],
    });
    expect(html).toContain("rolled-back · 2026-12-01 10:00");
    expect(html).toContain("failed its health check and was undone");
    expect(html).toContain("kept until 2026-12-15");
    expect(html).toContain(">Restore<");
  });

  it("explains the manual route on an install that is not a service and offers no buttons", () => {
    const html = render({ canUpdate: false, plan: { current: "0.1.0", target: "0.2.0", kind: "compatible", steps: [], dataReversible: true, reasons: [], schemaVersion: 2 } });
    expect(html).toContain("updates by hand");
    expect(html).not.toContain("<button");
  });

  it("shows a queued request instead of the buttons", () => {
    const html = render({ pending: true, plan: { current: "0.1.0", target: "0.2.0", kind: "compatible", steps: [], dataReversible: true, reasons: [], schemaVersion: 2 } });
    expect(html).toContain("is queued");
    expect(html).not.toContain("<button");
  });
});
