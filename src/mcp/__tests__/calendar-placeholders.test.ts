import { afterEach, describe, expect, it, vi } from "vitest";
import { connectedClient, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

async function callJson(client: Awaited<ReturnType<typeof connectedClient>>["client"], name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  expect(res.isError).not.toBe(true);
  const text = (res.content as { type: string; text: string }[]).find((c) => c.type === "text")?.text ?? "{}";
  return JSON.parse(text);
}

afterEach(() => vi.useRealTimers());

describe("calendar placeholder MCP tools", () => {
  it("ignores newsletters, hides holds that are over, and dismisses them in one call", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-15T10:00:00.000Z"), toFake: ["Date"] });
    const { client, close } = await connectedClient();
    try {
      const text = "I'll call you at 3pm today.";
      expect(await callJson(client, "detect_unscheduled_call_placeholder", { text, channel: "mail", contactHandle: "no-reply@email.claude.com" }))
        .toEqual({ action: "ignored_no_signal" });
      expect(await callJson(client, "detect_unscheduled_call_placeholder", { text, channel: "mail", contactHandle: "Dana <dana@company.example>" }))
        .toMatchObject({ action: "created" });

      vi.setSystemTime(Date.parse("2026-12-17T10:00:00.000Z"));
      expect(await callJson(client, "list_calendar_placeholders", {})).toEqual({ placeholders: [] });
      expect(await callJson(client, "dismiss_stale_calendar_placeholders", {})).toEqual({ dismissed: { expired: 1, automated: 0 } });
      expect(await callJson(client, "list_calendar_placeholders", { activeOnly: false })).toMatchObject({ placeholders: [{ status: "dismissed" }] });
    } finally {
      await close();
    }
  });

  it("detects, lists, confirms, delegates to Cardea, reconciles, and audits placeholders", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-15T10:00:00.000Z"), toFake: ["Date"] });
    const { client, close } = await connectedClient();
    try {
      const detected = (await callJson(client, "detect_unscheduled_call_placeholder", {
        text: "Expect a call from Boardy this afternoon about the fractional CTO intro.",
        channel: "mail",
        threadId: "mcp-thread-1",
        prepContext: "Boardy warm intro",
        receivedAt: "2026-12-15T10:00:00.000Z",
      })) as { action: string; placeholder: { id: string; contactName: string; status: string } };

      expect(detected.action).toBe("created");
      expect(detected.placeholder.contactName).toBe("Boardy");
      const id = detected.placeholder.id;

      const listed = (await callJson(client, "list_calendar_placeholders", { activeOnly: true })) as {
        placeholders: { id: string }[];
      };
      expect(listed.placeholders.map((p) => p.id)).toContain(id);

      const handed = (await callJson(client, "act_on_calendar_placeholder", {
        id,
        action: "hand_to_cardea",
      })) as { placeholder: { status: string }; event: { eventType: string } };
      expect(handed.placeholder.status).toBe("handed_to_cardea");
      expect(handed.event.eventType).toBe("gigradar.calendar_placeholder.handoff");

      const reconciled = (await callJson(client, "reconcile_calendar_placeholder", {
        uid: "mcp-invite-1@calendar.example",
        startsAt: "2026-12-15T14:00:00+00:00",
        summary: "Boardy Intro Call",
        threadId: "mcp-thread-1",
      })) as { reconciledCount: number };
      expect(reconciled.reconciledCount).toBe(1);

      const audit = (await callJson(client, "get_calendar_placeholder_audit_log", {
        placeholderId: id,
      })) as { auditLog: { action: string }[]; cardeaHandoffs: { eventType: string }[] };
      expect(audit.auditLog.length).toBeGreaterThanOrEqual(3);
      expect(audit.cardeaHandoffs.length).toBeGreaterThanOrEqual(2);
    } finally {
      await close();
    }
  });
});
