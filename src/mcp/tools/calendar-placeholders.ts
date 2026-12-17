import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readRawConfig } from "../../lib/config/save.js";
import {
  confirmCalendarPlaceholder,
  createOrUpdateCalendarPlaceholder,
  dismissStaleCalendarPlaceholders,
  handPlaceholderToCardea,
  listCalendarPlaceholderAuditLog,
  listCalendarPlaceholders,
  listCardeaHandoffEvents,
  reconcileCalendarInvite,
  removeCalendarPlaceholder,
} from "../../lib/scheduling/calendar-placeholders.js";
import type { Config } from "../../lib/types.js";
import { READ_ONLY, WRITE_IDEMPOTENT, runTool } from "../tool-kit.js";

export function registerCalendarPlaceholderTools(server: McpServer): void {
  server.registerTool(
    "list_calendar_placeholders",
    {
      title: "List calendar placeholders",
      description:
        "List unscheduled call/message calendar placeholders and busy holds. By default only the live ones: proposed, active, confirmed or Cardea-delegated, not over yet, and not proposed from an automated sender. Set activeOnly to false for every stored placeholder.",
      inputSchema: {
        activeOnly: z.boolean().optional(),
        gigKey: z.string().min(1).optional(),
        limit: z.number().int().positive().max(200).optional(),
      },
      annotations: READ_ONLY,
    },
    ({ activeOnly, gigKey, limit }) =>
      runTool(() => ({
        placeholders: listCalendarPlaceholders({ activeOnly: activeOnly ?? true, gigKey, limit }),
      })),
  );

  server.registerTool(
    "get_calendar_placeholder_audit_log",
    {
      title: "Get calendar placeholder audit log",
      description:
        "Read the append-only audit log and Cardea handoff events for calendar placeholders (including dry-runs, syncs, reconciliations, and undos).",
      inputSchema: {
        placeholderId: z.string().min(1).optional(),
        limit: z.number().int().positive().max(200).optional(),
      },
      annotations: READ_ONLY,
    },
    ({ placeholderId, limit }) =>
      runTool(() => ({
        auditLog: listCalendarPlaceholderAuditLog(placeholderId, { limit }),
        cardeaHandoffs: listCardeaHandoffEvents(placeholderId),
      })),
  );

  server.registerTool(
    "detect_unscheduled_call_placeholder",
    {
      title: "Detect and record an unscheduled call placeholder",
      description:
        "Scan incoming email, DM, tracker, or interview text for an expected call or message without a formal calendar invite, cross-check the calendar, and create a deduped [GigRadar Hold] placeholder. Mail from a no-reply, notification or newsletter sender is ignored, and so is a call window that is already over.",
      inputSchema: {
        text: z.string().min(1).max(16_384),
        subject: z.string().max(500).optional(),
        contactName: z.string().max(200).optional(),
        contactHandle: z.string().max(200).optional(),
        organization: z.string().max(200).optional(),
        channel: z.enum(["mail", "dm", "tracker", "interview", "manual"]).optional(),
        threadId: z.string().max(256).optional(),
        messageId: z.string().max(256).optional(),
        sourceUrl: z.string().max(1024).optional(),
        gigKey: z.string().max(256).optional(),
        prepContext: z.string().max(1000).optional(),
        opener: z.string().max(1000).optional(),
        receivedAt: z.string().optional(),
        timeZone: z.string().max(100).optional(),
        dryRun: z.boolean().optional(),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    (args) =>
      runTool(() => {
        const raw = readRawConfig() as Partial<Config>;
        return createOrUpdateCalendarPlaceholder(
          {
            ...args,
            channel: args.channel ?? "manual",
          },
          {
            config: {
              calendarWritePolicy: raw.calendarWritePolicy,
              autoFire: raw.autoFire,
            },
            dryRun: args.dryRun,
            actor: "mcp",
          },
        );
      }),
  );

  server.registerTool(
    "reconcile_calendar_placeholder",
    {
      title: "Reconcile a formal calendar invite against placeholders",
      description:
        "Match a subsequent formal calendar invite against active GigRadar placeholders for the same contact/time window or gig and replace them without leaving duplicate busy blocks.",
      inputSchema: {
        uid: z.string().min(1).max(256),
        startsAt: z.iso.datetime({ offset: true }),
        endsAt: z.iso.datetime({ offset: true }).optional(),
        summary: z.string().max(500).optional(),
        organizer: z.string().max(256).optional(),
        attendees: z.array(z.string().max(256)).optional(),
        gigKey: z.string().max(256).optional(),
        threadId: z.string().max(256).optional(),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    (invite) =>
      runTool(async () => {
        const reconciled = await reconcileCalendarInvite(invite, { actor: "mcp" });
        return { reconciledCount: reconciled.length, reconciled };
      }),
  );

  server.registerTool(
    "act_on_calendar_placeholder",
    {
      title: "Confirm, clear, or delegate a calendar placeholder to Cardea",
      description:
        "Take action on an active GigRadar calendar placeholder: confirm the hold, clear/undo it (only ever removing GigRadar-managed events), or emit a structured handoff to Cardea.",
      inputSchema: {
        id: z.string().min(1),
        action: z.enum(["confirm", "clear", "hand_to_cardea"]),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ id, action }) =>
      runTool(async () => {
        if (action === "confirm") {
          return { placeholder: await confirmCalendarPlaceholder(id, { actor: "mcp" }) };
        }
        if (action === "clear") {
          return { placeholder: await removeCalendarPlaceholder(id, { actor: "mcp" }) };
        }
        return handPlaceholderToCardea(id, { actor: "mcp" });
      }),
  );

  server.registerTool(
    "dismiss_stale_calendar_placeholders",
    {
      title: "Dismiss stale and newsletter calendar holds",
      description:
        "Dismiss every proposed hold whose window is over or that came from an automated sender, and return how many of each. Confirmed, calendar-synced and Cardea-delegated holds are never touched, and no external calendar is written.",
      inputSchema: {},
      annotations: WRITE_IDEMPOTENT,
    },
    () => runTool(() => ({ dismissed: dismissStaleCalendarPlaceholders({ actor: "mcp" }) })),
  );
}
