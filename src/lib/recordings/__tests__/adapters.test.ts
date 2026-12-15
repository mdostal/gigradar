import { describe, expect, it } from "vitest";
import { filterRecordings, getRecordingAdapterStatuses, type RecordingItem } from "../adapters.js";

describe("recording adapters", () => {
  it("reports Circleback, Fathom, and Loom configuration status", () => {
    const statuses = getRecordingAdapterStatuses({ LOOM_API_KEY: "loom-123" });
    expect(statuses.map((s) => [s.provider, s.configured])).toEqual([
      ["circleback", false],
      ["fathom", false],
      ["loom", true],
    ]);
  });

  it("filters recordings by provider and search query", () => {
    const items: RecordingItem[] = [
      {
        id: "1",
        provider: "circleback",
        title: "Client Retainer Sync",
        recordedAt: "2026-12-14",
        durationMinutes: 30,
        participants: ["Alex"],
      },
      {
        id: "2",
        provider: "loom",
        title: "Architecture Walkthrough",
        recordedAt: "2026-12-13",
        durationMinutes: 12,
        participants: ["Sam"],
      },
    ];

    expect(filterRecordings(items, { provider: "loom" })).toHaveLength(1);
    expect(filterRecordings(items, { query: "retainer" })[0]?.id).toBe("1");
  });
});
