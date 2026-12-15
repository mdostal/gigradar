import { describe, expect, it } from "vitest";

import { upsertEngagement } from "../../lib/store/engagements.js";
import { connectedClient, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

function parseToolJson(result: Awaited<ReturnType<Awaited<ReturnType<typeof connectedClient>>["client"]["callTool"]>>) {
  const block = (result.content as Array<{ type: string; text?: string }>)[0];
  return JSON.parse(block?.text ?? "{}");
}

describe("MCP engagements, contracts, e-sign, retainer burn, and invoice sync tools", () => {
  it("runs the full engagement -> contract -> PDF -> manual e-sign -> time -> invoice sync loop", async () => {
    const engagement = upsertEngagement({
      clientName: "MCP Test Client",
      status: "active",
      billingDay: 15,
      monthlyFeeCents: 600000,
      monthlyHoursCap: 20,
    });

    const { client, close } = await connectedClient();
    try {
      // 1. list_engagements
      const listed = parseToolJson(await client.callTool({ name: "list_engagements", arguments: {} }));
      expect(listed.count).toBe(1);
      expect(listed.engagements[0].id).toBe(engagement.id);

      // 2. get_engagement
      const fetched = parseToolJson(
        await client.callTool({ name: "get_engagement", arguments: { engagementId: engagement.id, periodYm: "2026-12" } }),
      );
      expect(fetched.engagement.clientName).toBe("MCP Test Client");

      // 3. draft_contract
      const drafted = parseToolJson(
        await client.callTool({
          name: "draft_contract",
          arguments: {
            engagementId: engagement.id,
            kind: "retainer_continuation",
            title: "2027 Retainer Continuation",
            sourceMd: "# Continuation\n\nClient: {{client_name}}, Cap: {{hours_cap}} hrs.",
            brackets: { client_name: "MCP Test Client", hours_cap: "20" },
            monthlyFeeCents: 600000,
            monthlyHoursCap: 20,
          },
        }),
      );
      const contractId = drafted.contract.id as string;
      expect(contractId).toBeTruthy();

      // 4. render_contract_pdf
      const rendered = parseToolJson(
        await client.callTool({ name: "render_contract_pdf", arguments: { contractId } }),
      );
      expect(rendered.pdfPath).toMatch(/\.pdf$/);
      expect(rendered.byteLength).toBeGreaterThan(100);

      // 5. send_contract_for_signature (manual fallback)
      const sent = parseToolJson(
        await client.callTool({
          name: "send_contract_for_signature",
          arguments: {
            contractId,
            provider: "manual",
            signers: [{ name: "Client Owner", email: "owner@client.example" }],
          },
        }),
      );
      expect(sent.contract.status).toBe("sent");
      expect(sent.envelope.provider).toBe("manual");

      // 6. log_engagement_time
      const logged = parseToolJson(
        await client.callTool({
          name: "log_engagement_time",
          arguments: {
            engagementId: engagement.id,
            periodYm: "2026-12",
            hours: 16,
            category: "maintenance",
            summary: "Database indexing and security patches",
          },
        }),
      );
      expect(logged.entry.hours).toBe(16);
      expect(logged.retainerBurn.warningLevel).toBe("warning_75");

      // 7. check_retainer_burn
      const burn = parseToolJson(
        await client.callTool({
          name: "check_retainer_burn",
          arguments: { engagementId: engagement.id, periodYm: "2026-12" },
        }),
      );
      expect(burn.burn.includedHours).toBe(16);
      expect(burn.burn.warningLevel).toBe("warning_75");

      // 8. sync_invoices (manual + forceDraft -> human-gated draft)
      const synced = parseToolJson(
        await client.callTool({
          name: "sync_invoices",
          arguments: {
            engagementId: engagement.id,
            provider: "manual",
            periodYm: "2026-12",
            forceDraft: true,
          },
        }),
      );
      expect(synced.draftedInvoice.status).toBe("draft");
      expect(synced.draftedInvoice.amountCents).toBe(600000);

      // 9. list_invoices
      const invoices = parseToolJson(
        await client.callTool({
          name: "list_invoices",
          arguments: { engagementId: engagement.id, periodYm: "2026-12" },
        }),
      );
      expect(invoices.count).toBe(1);
      expect(invoices.invoices[0].status).toBe("draft");
    } finally {
      await close();
    }
  });
});
