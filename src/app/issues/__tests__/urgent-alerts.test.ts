// PANT-4904: the Issues page shows urgent texts waiting to go out and the
// recent decisions with why. Every alert here is invented.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { UrgentAlert } from "@/lib/store/urgent-alerts";
import { UrgentAlerts } from "../urgent-alerts";

const base: UrgentAlert = {
  id: 1, dedupeKey: "offer:gig:board:lead", kind: "offer", source: "cardea", sourceRef: "evt-1", status: "pending",
  reason: "an offer, from a job on file", text: "GigRadar: an offer for Lead at Example Co. Next: read it in your mail and answer them.",
  gigKey: "board:lead", sourceUrl: null, notBefore: null, attempts: 2, lastError: "Cardea unreachable (TypeError)", decidedAt: "2026-07-09T12:00:00.000Z", sentAt: null,
};
const render = (pending: UrgentAlert[], recent: UrgentAlert[]) => renderToStaticMarkup(createElement(UrgentAlerts, { pending, recent }));

describe("UrgentAlerts", () => {
  it("shows a pending text that has not reached Cardea, and skipped decisions with why", () => {
    const cold = { ...base, id: 2, status: "skipped" as const, text: null, reason: "an offer claimed by a sender not on file; a cold sender never triggers a text" };
    const html = render([base], [cold, base]);
    expect(html).toContain("Urgent texts");
    expect(html).toContain("Not reached Cardea after 2 tries: Cardea unreachable (TypeError)");
    expect(html).toContain("Recent decisions (1)");
    expect(html).toContain("a cold sender never triggers a text");
  });

  it("renders nothing with no decisions", () => {
    expect(render([], [])).toBe("");
  });
});
