import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { closeDb, getDb, openIsolatedDb } from "../db.js";
import {
  DEFAULT_WIDGET_HEIGHT_PX,
  MAX_WIDGET_HEIGHT_PX,
  MAX_WIDGET_HTML_BYTES,
  MIN_WIDGET_HEIGHT_PX,
  deleteWorkboardItem,
  deleteWorkboardWidget,
  ensureWorkboardSchema,
  getWorkboardItem,
  getWorkboardSummary,
  getWorkboardWidget,
  listWorkboardEvents,
  listWorkboardItems,
  listWorkboardWidgets,
  recordWorkboardEvent,
  updateWorkboardItemStatus,
  upsertWorkboardItem,
  upsertWorkboardWidget,
} from "../workboard.js";
import {
  buildSandboxedWidgetSrcDoc,
  parseDetailsBlocks,
  safeExternalUrl,
} from "../../../app/workboard/widget-sandbox.js";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");

function memDb(): DatabaseSyncType {
  return openIsolatedDb(":memory:");
}

describe("workboard SQLite store", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    closeDb();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates idempotently onto an existing DB without workboard tables and preserves data on reopen", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-workboard-mig-"));
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, "gigs.db");

    // Pre-existing SQLite file with no workboard tables
    const seed = new DatabaseSync(dbPath);
    seed.exec("CREATE TABLE legacy_marker (id INTEGER PRIMARY KEY) STRICT;");
    seed.exec("INSERT INTO legacy_marker (id) VALUES (1);");
    seed.close();

    const db1 = getDb({ path: dbPath });
    const tables = db1
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'workboard_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toEqual([
      "workboard_events",
      "workboard_items",
      "workboard_widgets",
    ]);

    const indexes = db1
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_workboard_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    expect(indexes.map((idx) => idx.name)).toEqual([
      "idx_workboard_events_created_at",
      "idx_workboard_items_status_priority",
      "idx_workboard_widgets_tab_sort",
    ]);

    upsertWorkboardItem(
      { slug: "persist-check", title: "Survives reopen" },
      { db: db1, now: "2026-12-15T10:00:00.000Z" },
    );

    // Calling ensureWorkboardSchema again and reopening connection must be idempotent
    ensureWorkboardSchema(db1);
    closeDb();
    const db2 = getDb({ path: dbPath });
    expect(getWorkboardItem("persist-check", { db: db2 })?.title).toBe("Survives reopen");
  });

  it("supports item CRUD, slug upsert preserving omitted fields, priority ordering, and status transitions", () => {
    const db = memDb();
    try {
      const low = upsertWorkboardItem(
        {
          slug: "low-task",
          title: "Low priority infra cleanup",
          category: "infra",
          priority: "low",
          owner: "agent",
          summary: "Prune old logs",
          detailsMd: "## Plan\n- Rotate logs\n- Verify disk usage",
        },
        { db, now: "2026-12-15T09:00:00.000Z" },
      );
      const urgent = upsertWorkboardItem(
        {
          slug: "urgent-grant",
          title: "Sign SBIR grant letter",
          category: "grant",
          priority: "urgent",
          owner: "mathew",
          sourceLabel: "Grant Portal",
          sourceUrl: "https://grants.example/sbir",
          metadata: { deadline: "2026-12-20" },
        },
        { db, now: "2026-12-15T09:05:00.000Z" },
      );

      expect(low.status).toBe("open");
      expect(urgent.completedAt).toBeNull();
      expect(urgent.metadata).toEqual({ deadline: "2026-12-20" });

      // Update by slug without supplying detailsMd — preserves existing detailsMd
      const updatedLow = upsertWorkboardItem(
        {
          slug: "low-task",
          title: "Low priority infra cleanup (revised)",
          priority: "high",
        },
        { db, now: "2026-12-15T09:10:00.000Z" },
      );
      expect(updatedLow.id).toBe(low.id);
      expect(updatedLow.detailsMd).toContain("Rotate logs");
      expect(updatedLow.priority).toBe("high");

      // Priority ordering: urgent before high
      const ordered = listWorkboardItems({}, { db });
      expect(ordered.map((i) => i.slug)).toEqual(["urgent-grant", "low-task"]);

      // Filters
      expect(listWorkboardItems({ category: "grant" }, { db })).toHaveLength(1);
      expect(listWorkboardItems({ owner: "agent" }, { db })).toHaveLength(1);
      expect(listWorkboardItems({ search: "SBIR" }, { db })).toHaveLength(1);

      // Status transition sets completed_at on done, clears on reopen
      const done = updateWorkboardItemStatus("urgent-grant", "done", {
        db,
        now: "2026-12-15T11:00:00.000Z",
        actor: "mathew",
        note: "Signed and uploaded",
      });
      expect(done?.status).toBe("done");
      expect(done?.completedAt).toBe("2026-12-15T11:00:00.000Z");

      const reopened = updateWorkboardItemStatus(urgent.id, "open", {
        db,
        now: "2026-12-15T11:05:00.000Z",
      });
      expect(reopened?.status).toBe("open");
      expect(reopened?.completedAt).toBeNull();

      // Unknown item returns null
      expect(updateWorkboardItemStatus("does-not-exist", "done", { db })).toBeNull();

      // Delete item leaves audit event intact (item_id set NULL via ON DELETE SET NULL)
      expect(deleteWorkboardItem("low-task", { db, now: "2026-12-15T11:10:00.000Z" })).toBe(true);
      expect(deleteWorkboardItem("low-task", { db })).toBe(false);
      expect(getWorkboardItem("low-task", { db })).toBeNull();

      const events = listWorkboardEvents({}, { db });
      expect(events.some((e) => e.action === "item_deleted")).toBe(true);
      expect(events.some((e) => e.action === "status_done" && e.note === "Signed and uploaded")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("publishes structured and custom-html widgets, clamps height, validates size/empty fields, and computes KPI summary", () => {
    const db = memDb();
    try {
      // Validation checks
      expect(() => upsertWorkboardItem({ slug: "   ", title: "Valid" }, { db })).toThrow(/slug/i);
      expect(() => upsertWorkboardItem({ slug: "valid", title: "" }, { db })).toThrow(/title/i);
      expect(() =>
        upsertWorkboardWidget({ slug: "", title: "Bad", widgetType: "checklist" }, { db }),
      ).toThrow(/slug/i);
      expect(() =>
        upsertWorkboardWidget({ slug: "empty-html", title: "Empty", widgetType: "custom-html" }, { db }),
      ).toThrow(/htmlContent/i);

      const oversizedHtml = "<div>" + "a".repeat(MAX_WIDGET_HTML_BYTES + 1) + "</div>";
      expect(() =>
        upsertWorkboardWidget(
          {
            slug: "too-big",
            title: "Oversized",
            widgetType: "custom-html",
            htmlContent: oversizedHtml,
          },
          { db },
        ),
      ).toThrow(/exceeds maximum size/i);

      // Height clamping: below min -> 120, above max -> 2000, default -> 420
      const shortWidget = upsertWorkboardWidget(
        {
          slug: "mini-calc",
          title: "Mini Retainer Calc",
          widgetType: "custom-html",
          htmlContent: "<div id='app'>Calc</div>",
          heightPx: 40,
          sortOrder: 20,
        },
        { db, now: "2026-12-15T12:00:00.000Z" },
      );
      expect(shortWidget.heightPx).toBe(MIN_WIDGET_HEIGHT_PX);

      const tallWidget = upsertWorkboardWidget(
        {
          slug: "big-board",
          title: "Big Board",
          widgetType: "custom-html",
          htmlContent: "<section>Big</section>",
          heightPx: 9999,
          pinned: true,
          sortOrder: 50,
        },
        { db, now: "2026-12-15T12:01:00.000Z" },
      );
      expect(tallWidget.heightPx).toBe(MAX_WIDGET_HEIGHT_PX);
      expect(tallWidget.pinned).toBe(true);

      const draftWidget = upsertWorkboardWidget(
        {
          slug: "email-boardy",
          title: "Follow-up to Boardy",
          widgetType: "email-draft",
          payload: {
            from: "mathew@example.com",
            to: ["intro@boardy.ai"],
            subject: "Re: Fractional CTO intro",
            body: "Thanks for connecting us!",
          },
        },
        { db, now: "2026-12-15T12:02:00.000Z" },
      );
      expect(draftWidget.tabGroup).toBe("drafts");
      expect(draftWidget.heightPx).toBe(DEFAULT_WIDGET_HEIGHT_PX);

      // Ordering: pinned first, then sortOrder ASC
      const allWidgets = listWorkboardWidgets({}, { db });
      expect(allWidgets.map((w) => w.slug)).toEqual(["big-board", "mini-calc", "email-boardy"]);

      // Seed items to test KPI summary
      upsertWorkboardItem(
        { slug: "open-1", title: "Open action", category: "action", status: "open" },
        { db, now: "2026-12-15T12:05:00.000Z" },
      );
      upsertWorkboardItem(
        { slug: "draft-1", title: "Holding draft", category: "draft", status: "open" },
        { db, now: "2026-12-15T12:06:00.000Z" },
      );
      upsertWorkboardItem(
        { slug: "done-today", title: "Shipped today", category: "action", status: "done" },
        { db, now: "2026-12-15T12:07:00.000Z" },
      );
      upsertWorkboardItem(
        { slug: "done-yesterday", title: "Shipped yesterday", category: "action", status: "done" },
        { db, now: "2026-12-14T12:07:00.000Z" },
      );

      const summary = getWorkboardSummary({ db, now: "2026-12-15T15:00:00.000Z" });
      expect(summary.openActions).toBe(1);
      expect(summary.holdingDrafts).toBe(2); // 1 draft item + 1 open email-draft widget
      expect(summary.customWidgets).toBe(3);
      expect(summary.customHtmlWidgets).toBe(2);
      expect(summary.completedToday).toBe(1);
      expect(summary.totalCompleted).toBe(2);

      // Explicit event recording + deletion
      const ev = recordWorkboardEvent(
        { widgetId: shortWidget.id, actor: "mathew", action: "inspected", note: "Looks good" },
        { db, now: "2026-12-15T12:10:00.000Z" },
      );
      expect(ev.widgetSlug).toBe("mini-calc");
      expect(deleteWorkboardWidget("mini-calc", { db, now: "2026-12-15T12:11:00.000Z" })).toBe(true);
      expect(getWorkboardWidget("mini-calc", { db })).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("workboard sandbox & formatting helpers", () => {
  it("injects theme CSS variables and CSP into HTML fragments and full documents", () => {
    const fragment = buildSandboxedWidgetSrcDoc("<button>Click</button><script>console.log(1)</script>", {
      "--accent": "#ff00aa",
    });
    expect(fragment).toContain("<!DOCTYPE html>");
    expect(fragment).toContain("--accent: #ff00aa;");
    expect(fragment).toContain("Content-Security-Policy");
    expect(fragment).toContain("<button>Click</button>");

    const fullDoc = buildSandboxedWidgetSrcDoc("<html><head><title>Tool</title></head><body>Hi</body></html>", {
      "--surface-bg": "#112233",
    });
    expect(fullDoc).toContain("--surface-bg: #112233;");
    expect(fullDoc).toContain("<title>Tool</title>");
  });

  it("allows only http/https external URLs and parses structured details cleanly", () => {
    expect(safeExternalUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("data:text/html,hi")).toBeNull();

    const blocks = parseDetailsBlocks(
      "## Summary\n**Owner**: Mathew\nStatus: Ready\n- First bullet\n- Second bullet\n```\ncode line\n```",
    );
    expect(blocks.map((b) => b.kind)).toEqual(["heading", "kv", "list", "code"]);
  });
});
