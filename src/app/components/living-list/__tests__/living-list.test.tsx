// @vitest-environment happy-dom
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LivingListSnapshot } from "@/lib/living-list";
import { LivingList } from "../living-list";

function makeSnapshot(overrides: Partial<LivingListSnapshot> = {}): LivingListSnapshot {
  const sections = overrides.sections ?? {
    needs_you: [
      {
        id: "need-1",
        mergeKey: "need-1",
        section: "needs_you",
        source: "issue",
        what: "Confirm interview slot",
        whyNow: "Due in 2 hours",
        dueAt: "2026-12-31T14:00:00.000Z",
        updatedAt: "2026-12-31T12:00:00.000Z",
        expiresAt: null,
        primaryAction: { id: "a1", label: "Confirm time", href: "/inbox", actionType: "confirm" },
      },
    ],
    booked_calls: [
      {
        id: "call-1",
        mergeKey: "call-1",
        section: "booked_calls",
        source: "interview",
        what: "Acme — Technical screen",
        whyNow: "Today at 3:00 PM",
        dueAt: "2026-12-31T15:00:00.000Z",
        updatedAt: "2026-12-31T11:00:00.000Z",
        expiresAt: "2026-12-31T16:00:00.000Z",
        primaryAction: { id: "a2", label: "Open interview", href: "/gigs/acme/interview", actionType: "join" },
      },
    ],
    replies: [
      {
        id: "reply-1",
        mergeKey: "reply-1",
        section: "replies",
        source: "mail",
        what: "Re: Fractional CTO",
        whyNow: "From Alex — Looks great, let's talk",
        dueAt: null,
        updatedAt: "2026-12-31T11:30:00.000Z",
        expiresAt: null,
        primaryAction: { id: "a3", label: "Read reply", href: "/inbox-replies/1", actionType: "reply" },
      },
    ],
    outcomes: [
      {
        id: "out-1",
        mergeKey: "out-1",
        section: "outcomes",
        source: "application",
        what: "Beta Corp — Staff Engineer",
        whyNow: "Recorded outcome: offer",
        dueAt: null,
        updatedAt: "2026-12-31T10:00:00.000Z",
        expiresAt: null,
        primaryAction: { id: "a4", label: "View application", href: "/pipeline", actionType: "open" },
      },
    ],
    ignored: [
      {
        id: "ign-1",
        mergeKey: "ign-1",
        section: "ignored",
        source: "mail",
        what: "Weekly digest newsletter",
        whyNow: "Ignored (automated)",
        dueAt: null,
        updatedAt: "2026-12-31T09:00:00.000Z",
        expiresAt: null,
        ignoredReason: "Classified as automated",
        primaryAction: { id: "a5", label: "Read reply", href: "/inbox-replies/2", actionType: "reply" },
      },
    ],
  };

  return {
    generatedAt: overrides.generatedAt ?? "2026-12-31T12:00:00.000Z",
    lastLookAt: overrides.lastLookAt ?? null,
    sections,
    counts: overrides.counts ?? {
      needs_you: sections.needs_you.length,
      booked_calls: sections.booked_calls.length,
      replies: sections.replies.length,
      outcomes: sections.outcomes.length,
      ignored: sections.ignored.length,
    },
    totalActive:
      overrides.totalActive ??
      sections.needs_you.length +
        sections.booked_calls.length +
        sections.replies.length +
        sections.outcomes.length,
  };
}

describe("LivingList component", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("renders all 5 sections in order with ignored collapsed by default and visible action buttons", () => {
    const snap = makeSnapshot();
    act(() => {
      root.render(<LivingList initialSnapshot={snap} pollIntervalMs={0} />);
    });

    const sectionNodes = Array.from(container.querySelectorAll("[data-section]"));
    expect(sectionNodes.map((n) => n.getAttribute("data-section"))).toEqual([
      "needs_you",
      "booked_calls",
      "replies",
      "outcomes",
      "ignored",
    ]);

    const ignoredDetails = container.querySelector('details[data-section="ignored"]') as HTMLDetailsElement;
    expect(ignoredDetails).not.toBeNull();
    expect(ignoredDetails.open).toBe(false);

    // Every active row has visible primary action, Snooze, and Done buttons.
    expect(container.textContent).toContain("Confirm time");
    expect(container.textContent).toContain("Snooze");
    expect(container.textContent).toContain("Done");
  });

  it("freezes row reordering while pointer is inside and applies when pointer leaves", () => {
    const snap1 = makeSnapshot({ generatedAt: "2026-12-31T12:00:00.000Z" });
    const firstNeed = snap1.sections.needs_you[0]!;
    const snap2 = makeSnapshot({
      generatedAt: "2026-12-31T12:01:00.000Z",
      sections: {
        ...snap1.sections,
        needs_you: [
          {
            ...firstNeed,
            id: "need-urgent",
            mergeKey: "need-urgent",
            what: "Urgent new item",
          },
          ...snap1.sections.needs_you,
        ],
      },
    });

    act(() => {
      root.render(<LivingList initialSnapshot={snap1} pollIntervalMs={0} />);
    });

    const sectionEl = container.querySelector("section[aria-label='Living list']")!;
    act(() => {
      sectionEl.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });

    act(() => {
      root.render(<LivingList initialSnapshot={snap1} incomingSnapshot={snap2} pollIntervalMs={0} />);
    });

    // While hovered, the new item is queued rather than shifting rows under the pointer.
    expect(container.textContent).not.toContain("Urgent new item");
    expect(container.textContent).toContain("Updates ready — Apply");

    // Once pointer leaves, the queued snapshot applies automatically.
    act(() => {
      sectionEl.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });

    expect(container.textContent).toContain("Urgent new item");
    expect(container.textContent).not.toContain("Updates ready — Apply");
  });

  it("renders compact widget variant with Open Today link", () => {
    const snap = makeSnapshot();
    act(() => {
      root.render(<LivingList initialSnapshot={snap} variant="widget" pollIntervalMs={0} />);
    });

    expect(container.textContent).toContain("GigRadar Now");
    expect(container.textContent).toContain("Open Today");
  });
});
