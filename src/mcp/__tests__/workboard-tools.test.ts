import { describe, expect, it } from "vitest";
import { MAX_WIDGET_HTML_BYTES } from "../../lib/store/workboard.js";
import { connectedClient, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

async function callJson(
  client: Awaited<ReturnType<typeof connectedClient>>["client"],
  name: string,
  args: Record<string, unknown>,
) {
  const res = await client.callTool({ name, arguments: args });
  expect(res.isError, `${name} returned error: ${JSON.stringify(res.content)}`).not.toBe(true);
  const text = (res.content as { type: string; text: string }[]).find((c) => c.type === "text")?.text ?? "{}";
  return JSON.parse(text);
}

describe("workboard MCP tools", () => {
  it("supports item upsert/list/status transitions, widget publish/list/delete, validation errors, and activity events", async () => {
    const { client, close } = await connectedClient();
    try {
      // 1. upsert_workboard_item (create + update by slug)
      const created = (await callJson(client, "upsert_workboard_item", {
        slug: "grant-texas-sbir",
        title: "Submit Texas SBIR Phase I summary",
        summary: "Finalize budget table and upload PDF.",
        detailsMd: "## Checklist\n- Verify EIN\n- Upload 1-pager",
        category: "grant",
        priority: "urgent",
        owner: "mathew",
      })) as { item: { id: number; slug: string; status: string }; summary: { openActions: number } };

      expect(created.item.slug).toBe("grant-texas-sbir");
      expect(created.item.status).toBe("open");
      expect(created.summary.openActions).toBe(1);

      const updated = (await callJson(client, "upsert_workboard_item", {
        slug: "grant-texas-sbir",
        title: "Submit Texas SBIR Phase I summary (v2)",
        note: "Updated after CFO check",
      })) as { item: { id: number; detailsMd: string } };
      expect(updated.item.id).toBe(created.item.id);
      expect(updated.item.detailsMd).toContain("Verify EIN");

      // 2. list_workboard_items
      const listedItems = (await callJson(client, "list_workboard_items", {
        category: "grant",
        owner: "mathew",
      })) as { count: number; items: Array<{ slug: string }> };
      expect(listedItems.count).toBe(1);
      expect(listedItems.items[0]?.slug).toBe("grant-texas-sbir");

      // 3. update_workboard_item_status
      const transitioned = (await callJson(client, "update_workboard_item_status", {
        slug: "grant-texas-sbir",
        status: "approved",
        note: "Mathew approved submission",
      })) as { item: { status: string } };
      expect(transitioned.item.status).toBe("approved");

      const missingRes = await client.callTool({
        name: "update_workboard_item_status",
        arguments: { slug: "nonexistent-slug", status: "done" },
      });
      expect(missingRes.isError).toBe(true);

      // 4. publish_workboard_widget (structured checklist + custom-html)
      const checklistWidget = (await callJson(client, "publish_workboard_widget", {
        slug: "launch-checklist",
        title: "Release Checklist",
        widgetType: "checklist",
        tabGroup: "custom",
        pinned: true,
        payload: {
          items: [
            { id: "1", label: "Run typecheck", checked: true },
            { id: "2", label: "Merge PR", checked: false },
          ],
        },
      })) as { widget: { slug: string; pinned: boolean } };
      expect(checklistWidget.widget.slug).toBe("launch-checklist");
      expect(checklistWidget.widget.pinned).toBe(true);

      const customWidget = (await callJson(client, "publish_workboard_widget", {
        slug: "rate-calculator",
        title: "Fractional Rate Calculator",
        widgetType: "custom-html",
        htmlContent: "<div id='calc'>Interactive tool</div><script>document.getElementById('calc').dataset.ready='1';</script>",
        heightPx: 50, // clamped to 120
      })) as { widget: { slug: string; heightPx: number; widgetType: string } };
      expect(customWidget.widget.heightPx).toBe(120);
      expect(customWidget.widget.widgetType).toBe("custom-html");

      // Reject oversized custom-html (>256KB)
      const oversizeRes = await client.callTool({
        name: "publish_workboard_widget",
        arguments: {
          slug: "too-large",
          title: "Oversized Tool",
          widgetType: "custom-html",
          htmlContent: "x".repeat(MAX_WIDGET_HTML_BYTES + 10),
        },
      });
      expect(oversizeRes.isError).toBe(true);

      // 5. list_workboard_widgets
      const widgets = (await callJson(client, "list_workboard_widgets", {
        pinnedOnly: true,
      })) as { count: number; widgets: Array<{ slug: string }> };
      expect(widgets.count).toBe(1);
      expect(widgets.widgets[0]?.slug).toBe("launch-checklist");

      // 6. delete_workboard_widget
      const deleted = (await callJson(client, "delete_workboard_widget", {
        slug: "rate-calculator",
        note: "Replaced by v2",
      })) as { deleted: boolean };
      expect(deleted.deleted).toBe(true);

      const deleteMissing = await client.callTool({
        name: "delete_workboard_widget",
        arguments: { slug: "rate-calculator" },
      });
      expect(deleteMissing.isError).toBe(true);

      // 7. list_workboard_events
      const events = (await callJson(client, "list_workboard_events", {
        limit: 50,
      })) as { count: number; events: Array<{ action: string; note: string }> };
      expect(events.count).toBeGreaterThanOrEqual(6);
      const actions = events.events.map((e) => e.action);
      expect(actions).toContain("item_created");
      expect(actions).toContain("item_updated");
      expect(actions).toContain("status_approved");
      expect(actions).toContain("widget_published");
      expect(actions).toContain("widget_deleted");
    } finally {
      await close();
    }
  });
});
