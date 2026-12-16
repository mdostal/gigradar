// MCP tools for the GigRadar AI Workboard & Custom Component Canvas.
// Allows AI agents to publish live tasks, approval drafts, shipped logs,
// structured interactive widgets, and sandboxed custom HTML/JS mini-tools
// instead of dumping raw markdown files.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  DEFAULT_WIDGET_HEIGHT_PX,
  MAX_SLUG_LENGTH,
  MAX_WIDGET_HEIGHT_PX,
  MAX_WIDGET_HTML_BYTES,
  MIN_WIDGET_HEIGHT_PX,
  WORKBOARD_CATEGORIES,
  WORKBOARD_OWNERS,
  WORKBOARD_PRIORITIES,
  WORKBOARD_STATUSES,
  WORKBOARD_TAB_GROUPS,
  WORKBOARD_WIDGET_TYPES,
  deleteWorkboardWidget,
  getWorkboardSummary,
  listWorkboardEvents,
  listWorkboardItems,
  listWorkboardWidgets,
  updateWorkboardItemStatus,
  upsertWorkboardItem,
  upsertWorkboardWidget,
} from "../../lib/store/workboard.js";
import { READ_ONLY, WRITE_IDEMPOTENT, notFound, runTool } from "../tool-kit.js";

const DESTRUCTIVE_IDEMPOTENT = { ...WRITE_IDEMPOTENT, destructiveHint: true };

export function registerWorkboardTools(server: McpServer): void {
  server.registerTool(
    "upsert_workboard_item",
    {
      title: "Upsert a workboard item",
      description:
        "Create or update a structured workboard task, approval draft, follow-up, grant, infra item, or shipped-log entry by `slug`. Automatically appends an audit row to `workboard_events`.",
      inputSchema: {
        slug: z
          .string()
          .trim()
          .min(1)
          .max(MAX_SLUG_LENGTH)
          .describe("Stable unique slug identifying this workboard item across updates."),
        title: z.string().trim().min(1).describe("Concise, scannable task or log title."),
        summary: z.string().optional().describe("Short one-line summary shown on the card."),
        detailsMd: z
          .string()
          .optional()
          .describe("Collapsible detail body rendered cleanly in the Details drawer."),
        category: z
          .enum(WORKBOARD_CATEGORIES)
          .optional()
          .describe("Item bucket: action, draft, follow_up, grant, infra, or completed."),
        priority: z
          .enum(WORKBOARD_PRIORITIES)
          .optional()
          .describe("Priority level: urgent, high, normal, or low."),
        status: z
          .enum(WORKBOARD_STATUSES)
          .optional()
          .describe("Lifecycle status: open, in_progress, waiting, approved, sent, done, or skipped."),
        owner: z
          .enum(WORKBOARD_OWNERS)
          .optional()
          .describe("Responsible owner: mathew, assistant, or agent."),
        sourceLabel: z.string().nullable().optional().describe("Optional human-readable source label."),
        sourceUrl: z.string().nullable().optional().describe("Optional http/https reference URL."),
        metadata: z
          .record(z.string(), z.unknown())
          .nullable()
          .optional()
          .describe("Optional structured metadata (e.g. email draft from/to/cc/subject/body/attachments)."),
        actor: z.string().trim().min(1).optional().describe("Actor recorded in workboard_events (default: owner/agent)."),
        note: z.string().optional().describe("Optional audit note recorded in workboard_events."),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    (args) =>
      runTool(() => {
        const item = upsertWorkboardItem({
          slug: args.slug,
          title: args.title,
          summary: args.summary,
          detailsMd: args.detailsMd,
          category: args.category,
          priority: args.priority,
          status: args.status,
          owner: args.owner,
          sourceLabel: args.sourceLabel,
          sourceUrl: args.sourceUrl,
          metadata: args.metadata,
          actor: args.actor ?? "agent",
          eventNote: args.note,
        });
        return { item, summary: getWorkboardSummary() };
      }),
  );

  server.registerTool(
    "list_workboard_items",
    {
      title: "List workboard items",
      description:
        "List workboard items ordered by priority (urgent -> low) and recency, optionally filtered by status, category, owner, priority, or search text.",
      inputSchema: {
        status: z.enum(WORKBOARD_STATUSES).optional().describe("Filter by item status."),
        category: z.enum(WORKBOARD_CATEGORIES).optional().describe("Filter by item category."),
        owner: z.enum(WORKBOARD_OWNERS).optional().describe("Filter by owner."),
        priority: z.enum(WORKBOARD_PRIORITIES).optional().describe("Filter by priority."),
        search: z.string().optional().describe("Substring match against title, summary, or slug."),
        limit: z.number().int().positive().max(200).optional().describe("Maximum rows to return."),
      },
      annotations: READ_ONLY,
    },
    ({ status, category, owner, priority, search, limit }) =>
      runTool(() => {
        const items = listWorkboardItems({ status, category, owner, priority, search, limit });
        return { count: items.length, items, summary: getWorkboardSummary() };
      }),
  );

  server.registerTool(
    "update_workboard_item_status",
    {
      title: "Update workboard item status",
      description:
        "Transition an existing workboard item (identified by `slug` or numeric `id`) to open, in_progress, waiting, approved, sent, done, or skipped, with an optional audit note.",
      inputSchema: {
        slug: z.string().trim().min(1).optional().describe("Workboard item slug."),
        id: z.number().int().positive().optional().describe("Workboard item numeric id (alternative to slug)."),
        status: z.enum(WORKBOARD_STATUSES).describe("New status for the item."),
        note: z.string().optional().describe("Optional audit note describing why the status changed."),
        actor: z.string().trim().min(1).optional().describe("Actor recorded in workboard_events."),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ slug, id, status, note, actor }) =>
      runTool(() => {
        const key = slug ?? id;
        if (key === undefined) {
          throw new Error("update_workboard_item_status: provide either `slug` or `id`");
        }
        const item = updateWorkboardItemStatus(key, status, {
          actor: actor ?? "agent",
          note,
        });
        if (!item) {
          throw notFound("update_workboard_item_status", "workboard item", String(key));
        }
        return { item, summary: getWorkboardSummary() };
      }),
  );

  server.registerTool(
    "publish_workboard_widget",
    {
      title: "Publish a workboard widget or custom AI component",
      description:
        "Create or update an interactive structured widget (`checklist`, `email-draft`, `calendar-strip`, `metric-grid`, `collapsible-doc`) or a sandboxed AI-authored HTML/JS mini-tool (`custom-html`, up to 256KB) by `slug`.",
      inputSchema: {
        slug: z
          .string()
          .trim()
          .min(1)
          .max(MAX_SLUG_LENGTH)
          .describe("Stable unique slug identifying this widget across updates."),
        title: z.string().trim().min(1).describe("Widget title shown in the card header."),
        description: z.string().optional().describe("Optional subtitle/context for the widget."),
        widgetType: z
          .enum(WORKBOARD_WIDGET_TYPES)
          .describe("Widget renderer type: checklist, email-draft, calendar-strip, metric-grid, collapsible-doc, or custom-html."),
        tabGroup: z
          .enum(WORKBOARD_TAB_GROUPS)
          .optional()
          .describe("Target tab group: queue, drafts, custom, or completed."),
        payload: z
          .unknown()
          .optional()
          .describe("Structured JSON payload for checklist, email-draft, calendar-strip, metric-grid, or collapsible-doc widgets."),
        htmlContent: z
          .string()
          .nullable()
          .optional()
          .describe(
            `HTML/CSS/JS source for \`custom-html\` widgets (rendered in a sandboxed iframe with GigRadar theme CSS variables injected; max ${MAX_WIDGET_HTML_BYTES} bytes).`,
          ),
        heightPx: z
          .number()
          .finite()
          .optional()
          .describe(
            `Preferred height in pixels for custom-html iframe (clamped to ${MIN_WIDGET_HEIGHT_PX}-${MAX_WIDGET_HEIGHT_PX}, default ${DEFAULT_WIDGET_HEIGHT_PX}).`,
          ),
        pinned: z.boolean().optional().describe("Pin widget to the top of the canvas."),
        sortOrder: z.number().int().optional().describe("Lower numbers render first (default 100)."),
        createdBy: z.string().trim().min(1).optional().describe("Author identifier (default: agent)."),
        note: z.string().optional().describe("Optional audit note recorded in workboard_events."),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    (args) =>
      runTool(() => {
        const widget = upsertWorkboardWidget({
          slug: args.slug,
          title: args.title,
          description: args.description,
          widgetType: args.widgetType,
          tabGroup: args.tabGroup,
          payload: args.payload,
          htmlContent: args.htmlContent,
          heightPx: args.heightPx,
          pinned: args.pinned,
          sortOrder: args.sortOrder,
          createdBy: args.createdBy ?? "agent",
          actor: args.createdBy ?? "agent",
          eventNote: args.note,
        });
        return { widget, summary: getWorkboardSummary() };
      }),
  );

  server.registerTool(
    "list_workboard_widgets",
    {
      title: "List workboard widgets",
      description:
        "List published structured widgets and custom AI HTML/JS canvas widgets, ordered by pinned status and sort order.",
      inputSchema: {
        tabGroup: z.enum(WORKBOARD_TAB_GROUPS).optional().describe("Filter by tab group."),
        widgetType: z.enum(WORKBOARD_WIDGET_TYPES).optional().describe("Filter by widget type."),
        pinnedOnly: z.boolean().optional().describe("If true, only return pinned widgets."),
        limit: z.number().int().positive().max(200).optional().describe("Maximum widgets to return."),
      },
      annotations: READ_ONLY,
    },
    ({ tabGroup, widgetType, pinnedOnly, limit }) =>
      runTool(() => {
        const widgets = listWorkboardWidgets({ tabGroup, widgetType, pinnedOnly, limit });
        return { count: widgets.length, widgets };
      }),
  );

  server.registerTool(
    "delete_workboard_widget",
    {
      title: "Delete a workboard widget",
      description:
        "Permanently delete a published workboard widget by `slug` or numeric `id`, recording a deletion audit event.",
      inputSchema: {
        slug: z.string().trim().min(1).optional().describe("Widget slug to delete."),
        id: z.number().int().positive().optional().describe("Widget numeric id (alternative to slug)."),
        note: z.string().optional().describe("Optional audit note for the deletion."),
        actor: z.string().trim().min(1).optional().describe("Actor recorded in workboard_events."),
      },
      annotations: DESTRUCTIVE_IDEMPOTENT,
    },
    ({ slug, id, note, actor }) =>
      runTool(() => {
        const key = slug ?? id;
        if (key === undefined) {
          throw new Error("delete_workboard_widget: provide either `slug` or `id`");
        }
        const deleted = deleteWorkboardWidget(key, { actor: actor ?? "agent", note });
        if (!deleted) {
          throw notFound("delete_workboard_widget", "workboard widget", String(key));
        }
        return { deleted: true, key, summary: getWorkboardSummary() };
      }),
  );

  server.registerTool(
    "list_workboard_events",
    {
      title: "List workboard activity events",
      description:
        "Read the append-only 'what was done' activity feed from `workboard_events`, newest first, with optional filters for itemId, widgetId, actor, and limit.",
      inputSchema: {
        itemId: z.number().int().positive().optional().describe("Filter events linked to a specific workboard item id."),
        widgetId: z.number().int().positive().optional().describe("Filter events linked to a specific widget id."),
        actor: z.string().trim().min(1).optional().describe("Filter events by actor name."),
        limit: z.number().int().positive().max(500).optional().describe("Maximum events to return (default 100)."),
      },
      annotations: READ_ONLY,
    },
    ({ itemId, widgetId, actor, limit }) =>
      runTool(() => {
        const events = listWorkboardEvents({ itemId, widgetId, actor, limit });
        return { count: events.length, events };
      }),
  );
}
