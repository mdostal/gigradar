import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { getDb, withTransaction } from "./db.js";
import { WORKBOARD_SCHEMA_SQL } from "./schema.js";

export const WORKBOARD_CATEGORIES = [
  "action",
  "draft",
  "follow_up",
  "grant",
  "infra",
  "completed",
] as const;
export type WorkboardCategory = (typeof WORKBOARD_CATEGORIES)[number];

export const WORKBOARD_PRIORITIES = ["urgent", "high", "normal", "low"] as const;
export type WorkboardPriority = (typeof WORKBOARD_PRIORITIES)[number];

export const WORKBOARD_STATUSES = [
  "open",
  "in_progress",
  "waiting",
  "approved",
  "sent",
  "done",
  "skipped",
] as const;
export type WorkboardStatus = (typeof WORKBOARD_STATUSES)[number];

export const WORKBOARD_OWNERS = ["mathew", "assistant", "agent"] as const;
export type WorkboardOwner = (typeof WORKBOARD_OWNERS)[number];

export const WORKBOARD_WIDGET_TYPES = [
  "checklist",
  "email-draft",
  "calendar-strip",
  "metric-grid",
  "collapsible-doc",
  "custom-html",
] as const;
export type WorkboardWidgetType = (typeof WORKBOARD_WIDGET_TYPES)[number];

export const WORKBOARD_TAB_GROUPS = ["queue", "drafts", "custom", "completed"] as const;
export type WorkboardTabGroup = (typeof WORKBOARD_TAB_GROUPS)[number];

export const MAX_WIDGET_HTML_BYTES = 256 * 1024;
export const MIN_WIDGET_HEIGHT_PX = 120;
export const MAX_WIDGET_HEIGHT_PX = 2000;
export const DEFAULT_WIDGET_HEIGHT_PX = 420;
export const MAX_SLUG_LENGTH = 160;

export interface WorkboardDbOptions {
  db?: DatabaseSyncType;
  now?: string;
  actor?: string;
}

export interface StoredWorkboardItem {
  id: number;
  slug: string;
  title: string;
  summary: string;
  detailsMd: string;
  category: WorkboardCategory;
  priority: WorkboardPriority;
  status: WorkboardStatus;
  owner: WorkboardOwner;
  sourceLabel: string | null;
  sourceUrl: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface StoredWorkboardWidget {
  id: number;
  slug: string;
  title: string;
  description: string;
  widgetType: WorkboardWidgetType;
  tabGroup: WorkboardTabGroup;
  payload: unknown;
  htmlContent: string | null;
  heightPx: number;
  pinned: boolean;
  sortOrder: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoredWorkboardEvent {
  id: number;
  itemId: number | null;
  widgetId: number | null;
  actor: string;
  action: string;
  note: string;
  createdAt: string;
  itemSlug: string | null;
  itemTitle: string | null;
  widgetSlug: string | null;
  widgetTitle: string | null;
}

export interface WorkboardSummary {
  openActions: number;
  holdingDrafts: number;
  customWidgets: number;
  customHtmlWidgets: number;
  completedToday: number;
  totalItems: number;
  totalWidgets: number;
  totalCompleted: number;
}

export interface UpsertWorkboardItemInput {
  slug: string;
  title: string;
  summary?: string;
  detailsMd?: string;
  category?: WorkboardCategory;
  priority?: WorkboardPriority;
  status?: WorkboardStatus;
  owner?: WorkboardOwner;
  sourceLabel?: string | null;
  sourceUrl?: string | null;
  metadata?: Record<string, unknown> | null;
  actor?: string;
  eventNote?: string;
  recordEvent?: boolean;
}

export interface WorkboardItemFilter {
  status?: WorkboardStatus | readonly WorkboardStatus[];
  category?: WorkboardCategory | readonly WorkboardCategory[];
  owner?: WorkboardOwner;
  priority?: WorkboardPriority;
  search?: string;
  limit?: number;
}

export interface UpsertWorkboardWidgetInput {
  slug: string;
  title: string;
  description?: string;
  widgetType: WorkboardWidgetType;
  tabGroup?: WorkboardTabGroup;
  payload?: unknown;
  htmlContent?: string | null;
  heightPx?: number;
  pinned?: boolean;
  sortOrder?: number;
  createdBy?: string;
  actor?: string;
  eventNote?: string;
  recordEvent?: boolean;
}

export interface WorkboardWidgetFilter {
  tabGroup?: WorkboardTabGroup;
  widgetType?: WorkboardWidgetType;
  pinnedOnly?: boolean;
  limit?: number;
}

export interface RecordWorkboardEventInput {
  itemId?: number | null;
  widgetId?: number | null;
  actor?: string;
  action: string;
  note?: string;
}

export interface WorkboardEventFilter {
  itemId?: number;
  widgetId?: number;
  actor?: string;
  limit?: number;
}

interface WorkboardItemRow {
  id: number;
  slug: string;
  title: string;
  summary: string;
  details_md: string;
  category: WorkboardCategory;
  priority: WorkboardPriority;
  status: WorkboardStatus;
  owner: WorkboardOwner;
  source_label: string | null;
  source_url: string | null;
  metadata_json: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface WorkboardWidgetRow {
  id: number;
  slug: string;
  title: string;
  description: string;
  widget_type: WorkboardWidgetType;
  tab_group: WorkboardTabGroup;
  payload_json: string | null;
  html_content: string | null;
  height_px: number;
  pinned: number;
  sort_order: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface WorkboardEventRow {
  id: number;
  item_id: number | null;
  widget_id: number | null;
  actor: string;
  action: string;
  note: string;
  created_at: string;
  item_slug: string | null;
  item_title: string | null;
  widget_slug: string | null;
  widget_title: string | null;
}

function nowIso(opts?: WorkboardDbOptions): string {
  return opts?.now ?? new Date().toISOString();
}

function resolveDb(opts?: WorkboardDbOptions): DatabaseSyncType {
  return opts?.db ?? getDb();
}

function assertNonEmptyText(value: string, field: string, maxLength?: number): string {
  if (typeof value !== "string") {
    throw new Error(`workboard: ${field} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`workboard: ${field} must not be empty`);
  }
  if (maxLength !== undefined && trimmed.length > maxLength) {
    throw new Error(`workboard: ${field} exceeds maximum length of ${maxLength} characters`);
  }
  return trimmed;
}

function assertEnum<T extends string>(value: string, allowed: readonly T[], field: string): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`workboard: invalid ${field} "${value}" (expected one of: ${allowed.join(", ")})`);
  }
  return value as T;
}

function clampHeightPx(value: number | undefined, fallback = DEFAULT_WIDGET_HEIGHT_PX): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error("workboard: heightPx must be a finite number");
  }
  return Math.min(MAX_WIDGET_HEIGHT_PX, Math.max(MIN_WIDGET_HEIGHT_PX, Math.round(value)));
}

function validateHtmlContent(html: string | null | undefined): string | null {
  if (html === undefined || html === null) return null;
  if (typeof html !== "string") {
    throw new Error("workboard: htmlContent must be a string");
  }
  const byteLength = Buffer.byteLength(html, "utf8");
  if (byteLength > MAX_WIDGET_HTML_BYTES) {
    throw new Error(
      `workboard: htmlContent exceeds maximum size of ${MAX_WIDGET_HTML_BYTES} bytes (got ${byteLength} bytes)`,
    );
  }
  return html;
}

function safeJsonParse<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function isCompletedStatus(status: WorkboardStatus): boolean {
  return status === "done" || status === "sent" || status === "skipped";
}

function mapItemRow(row: WorkboardItemRow): StoredWorkboardItem {
  const parsed = safeJsonParse<unknown>(row.metadata_json);
  const metadata =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  return {
    id: Number(row.id),
    slug: row.slug,
    title: row.title,
    summary: row.summary,
    detailsMd: row.details_md,
    category: row.category,
    priority: row.priority,
    status: row.status,
    owner: row.owner,
    sourceLabel: row.source_label,
    sourceUrl: row.source_url,
    metadata,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function mapWidgetRow(row: WorkboardWidgetRow): StoredWorkboardWidget {
  return {
    id: Number(row.id),
    slug: row.slug,
    title: row.title,
    description: row.description,
    widgetType: row.widget_type,
    tabGroup: row.tab_group,
    payload: safeJsonParse<unknown>(row.payload_json),
    htmlContent: row.html_content,
    heightPx: Number(row.height_px),
    pinned: row.pinned === 1,
    sortOrder: Number(row.sort_order),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEventRow(row: WorkboardEventRow): StoredWorkboardEvent {
  return {
    id: Number(row.id),
    itemId: row.item_id === null ? null : Number(row.item_id),
    widgetId: row.widget_id === null ? null : Number(row.widget_id),
    actor: row.actor,
    action: row.action,
    note: row.note,
    createdAt: row.created_at,
    itemSlug: row.item_slug ?? null,
    itemTitle: row.item_title ?? null,
    widgetSlug: row.widget_slug ?? null,
    widgetTitle: row.widget_title ?? null,
  };
}

/** Idempotently installs the workboard tables and indexes on `db`. */
export function ensureWorkboardSchema(db: DatabaseSyncType = getDb()): void {
  db.exec(WORKBOARD_SCHEMA_SQL);
}

/** Fetches a single workboard item by numeric id or slug. */
export function getWorkboardItem(
  idOrSlug: number | string,
  opts?: WorkboardDbOptions,
): StoredWorkboardItem | null {
  const db = resolveDb(opts);
  const row =
    typeof idOrSlug === "number"
      ? (db.prepare("SELECT * FROM workboard_items WHERE id = ?").get(idOrSlug) as WorkboardItemRow | undefined)
      : (db.prepare("SELECT * FROM workboard_items WHERE slug = ?").get(idOrSlug.trim()) as
          | WorkboardItemRow
          | undefined);
  return row ? mapItemRow(row) : null;
}

/** Creates or updates a workboard item by `slug`, recording an audit event by default. */
export function upsertWorkboardItem(
  input: UpsertWorkboardItemInput,
  opts?: WorkboardDbOptions,
): StoredWorkboardItem {
  const db = resolveDb(opts);
  const ts = nowIso(opts);
  const slug = assertNonEmptyText(input.slug, "slug", MAX_SLUG_LENGTH);
  const title = assertNonEmptyText(input.title, "title");

  return withTransaction(db, () => {
    const existingRow = db
      .prepare("SELECT * FROM workboard_items WHERE slug = ?")
      .get(slug) as WorkboardItemRow | undefined;
    const existing = existingRow ? mapItemRow(existingRow) : null;

    const category = assertEnum(
      input.category ?? existing?.category ?? "action",
      WORKBOARD_CATEGORIES,
      "category",
    );
    const priority = assertEnum(
      input.priority ?? existing?.priority ?? "normal",
      WORKBOARD_PRIORITIES,
      "priority",
    );
    const defaultStatus: WorkboardStatus = category === "completed" ? "done" : "open";
    const status = assertEnum(
      input.status ?? existing?.status ?? defaultStatus,
      WORKBOARD_STATUSES,
      "status",
    );
    const owner = assertEnum(
      input.owner ?? existing?.owner ?? "mathew",
      WORKBOARD_OWNERS,
      "owner",
    );

    const summary = input.summary !== undefined ? input.summary : (existing?.summary ?? "");
    const detailsMd = input.detailsMd !== undefined ? input.detailsMd : (existing?.detailsMd ?? "");
    const sourceLabel =
      input.sourceLabel !== undefined ? input.sourceLabel : (existing?.sourceLabel ?? null);
    const sourceUrl =
      input.sourceUrl !== undefined ? input.sourceUrl : (existing?.sourceUrl ?? null);
    const metadataJson =
      input.metadata !== undefined
        ? input.metadata === null
          ? null
          : JSON.stringify(input.metadata)
        : existing?.metadata !== null && existing?.metadata !== undefined
          ? JSON.stringify(existing.metadata)
          : null;

    const completedAt = isCompletedStatus(status)
      ? (existing?.completedAt ?? ts)
      : null;

    let itemId: number;
    if (existing) {
      db.prepare(
        `UPDATE workboard_items
         SET title = ?, summary = ?, details_md = ?, category = ?, priority = ?,
             status = ?, owner = ?, source_label = ?, source_url = ?,
             metadata_json = ?, updated_at = ?, completed_at = ?
         WHERE id = ?`,
      ).run(
        title,
        summary,
        detailsMd,
        category,
        priority,
        status,
        owner,
        sourceLabel,
        sourceUrl,
        metadataJson,
        ts,
        completedAt,
        existing.id,
      );
      itemId = existing.id;
    } else {
      const res = db
        .prepare(
          `INSERT INTO workboard_items
             (slug, title, summary, details_md, category, priority, status, owner,
              source_label, source_url, metadata_json, created_at, updated_at, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          slug,
          title,
          summary,
          detailsMd,
          category,
          priority,
          status,
          owner,
          sourceLabel,
          sourceUrl,
          metadataJson,
          ts,
          ts,
          completedAt,
        );
      itemId = Number(res.lastInsertRowid);
    }

    if (input.recordEvent !== false) {
      const actor = (input.actor ?? opts?.actor ?? owner).trim() || "agent";
      const action = existing ? "item_updated" : "item_created";
      const note =
        input.eventNote?.trim() ||
        (existing
          ? `Updated "${title}" (${status})`
          : `Created "${title}" [${category}/${priority}]`);
      recordWorkboardEvent({ itemId, actor, action, note }, { db, now: ts });
    }

    const updated = db
      .prepare("SELECT * FROM workboard_items WHERE id = ?")
      .get(itemId) as unknown as WorkboardItemRow;
    return mapItemRow(updated);
  });
}

/** Lists workboard items ordered by priority (urgent -> low) then most recently updated. */
export function listWorkboardItems(
  filter: WorkboardItemFilter = {},
  opts?: WorkboardDbOptions,
): StoredWorkboardItem[] {
  const db = resolveDb(opts);
  const where: string[] = [];
  const params: (string | number)[] = [];

  if (filter.status !== undefined) {
    const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
    if (statuses.length > 0) {
      const validated = statuses.map((s) => assertEnum(s, WORKBOARD_STATUSES, "status"));
      where.push(`status IN (${validated.map(() => "?").join(", ")})`);
      params.push(...validated);
    }
  }

  if (filter.category !== undefined) {
    const categories = Array.isArray(filter.category) ? filter.category : [filter.category];
    if (categories.length > 0) {
      const validated = categories.map((c) => assertEnum(c, WORKBOARD_CATEGORIES, "category"));
      where.push(`category IN (${validated.map(() => "?").join(", ")})`);
      params.push(...validated);
    }
  }

  if (filter.owner !== undefined) {
    where.push("owner = ?");
    params.push(assertEnum(filter.owner, WORKBOARD_OWNERS, "owner"));
  }

  if (filter.priority !== undefined) {
    where.push("priority = ?");
    params.push(assertEnum(filter.priority, WORKBOARD_PRIORITIES, "priority"));
  }

  if (filter.search && filter.search.trim().length > 0) {
    const pattern = `%${filter.search.trim()}%`;
    where.push("(title LIKE ? OR summary LIKE ? OR slug LIKE ?)");
    params.push(pattern, pattern, pattern);
  }

  const limitClause =
    filter.limit !== undefined && Number.isFinite(filter.limit) && filter.limit > 0
      ? `LIMIT ${Math.floor(filter.limit)}`
      : "";

  const sql = `
    SELECT * FROM workboard_items
    ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY
      CASE priority
        WHEN 'urgent' THEN 0
        WHEN 'high' THEN 1
        WHEN 'normal' THEN 2
        WHEN 'low' THEN 3
        ELSE 4
      END ASC,
      updated_at DESC,
      id DESC
    ${limitClause}
  `;

  const rows = db.prepare(sql).all(...params) as unknown as WorkboardItemRow[];
  return rows.map(mapItemRow);
}

/** Transitions a workboard item's status by id or slug and records an audit event. */
export function updateWorkboardItemStatus(
  idOrSlug: number | string,
  status: WorkboardStatus,
  opts?: WorkboardDbOptions & { note?: string },
): StoredWorkboardItem | null {
  const db = resolveDb(opts);
  const ts = nowIso(opts);
  const validStatus = assertEnum(status, WORKBOARD_STATUSES, "status");

  return withTransaction(db, () => {
    const existing = getWorkboardItem(idOrSlug, { db });
    if (!existing) return null;

    const completedAt = isCompletedStatus(validStatus)
      ? (existing.completedAt ?? ts)
      : null;

    db.prepare(
      `UPDATE workboard_items
       SET status = ?, updated_at = ?, completed_at = ?
       WHERE id = ?`,
    ).run(validStatus, ts, completedAt, existing.id);

    const actor = (opts?.actor ?? "mathew").trim() || "mathew";
    const note =
      opts?.note?.trim() ||
      `Marked "${existing.title}" as ${validStatus} (was ${existing.status})`;
    recordWorkboardEvent(
      { itemId: existing.id, actor, action: `status_${validStatus}`, note },
      { db, now: ts },
    );

    const row = db
      .prepare("SELECT * FROM workboard_items WHERE id = ?")
      .get(existing.id) as unknown as WorkboardItemRow;
    return mapItemRow(row);
  });
}

/** Deletes a workboard item by id or slug, leaving an audit event in workboard_events. */
export function deleteWorkboardItem(
  idOrSlug: number | string,
  opts?: WorkboardDbOptions & { note?: string },
): boolean {
  const db = resolveDb(opts);
  const ts = nowIso(opts);

  return withTransaction(db, () => {
    const existing = getWorkboardItem(idOrSlug, { db });
    if (!existing) return false;

    const actor = (opts?.actor ?? "mathew").trim() || "mathew";
    const note = opts?.note?.trim() || `Deleted item "${existing.title}" (${existing.slug})`;
    recordWorkboardEvent(
      { itemId: null, actor, action: "item_deleted", note },
      { db, now: ts },
    );
    const res = db.prepare("DELETE FROM workboard_items WHERE id = ?").run(existing.id);
    return Number(res.changes) > 0;
  });
}

/** Fetches a single workboard widget by numeric id or slug. */
export function getWorkboardWidget(
  idOrSlug: number | string,
  opts?: WorkboardDbOptions,
): StoredWorkboardWidget | null {
  const db = resolveDb(opts);
  const row =
    typeof idOrSlug === "number"
      ? (db.prepare("SELECT * FROM workboard_widgets WHERE id = ?").get(idOrSlug) as
          | WorkboardWidgetRow
          | undefined)
      : (db.prepare("SELECT * FROM workboard_widgets WHERE slug = ?").get(idOrSlug.trim()) as
          | WorkboardWidgetRow
          | undefined);
  return row ? mapWidgetRow(row) : null;
}

/** Creates or updates a structured or custom-HTML workboard widget by `slug`. */
export function upsertWorkboardWidget(
  input: UpsertWorkboardWidgetInput,
  opts?: WorkboardDbOptions,
): StoredWorkboardWidget {
  const db = resolveDb(opts);
  const ts = nowIso(opts);
  const slug = assertNonEmptyText(input.slug, "slug", MAX_SLUG_LENGTH);
  const title = assertNonEmptyText(input.title, "title");
  const widgetType = assertEnum(input.widgetType, WORKBOARD_WIDGET_TYPES, "widgetType");

  if (input.htmlContent !== undefined) {
    validateHtmlContent(input.htmlContent);
  }

  return withTransaction(db, () => {
    const existingRow = db
      .prepare("SELECT * FROM workboard_widgets WHERE slug = ?")
      .get(slug) as WorkboardWidgetRow | undefined;
    const existing = existingRow ? mapWidgetRow(existingRow) : null;

    const defaultTab: WorkboardTabGroup = widgetType === "email-draft" ? "drafts" : "custom";
    const tabGroup = assertEnum(
      input.tabGroup ?? existing?.tabGroup ?? defaultTab,
      WORKBOARD_TAB_GROUPS,
      "tabGroup",
    );
    const description =
      input.description !== undefined ? input.description : (existing?.description ?? "");
    const payloadJson =
      input.payload !== undefined
        ? input.payload === null
          ? null
          : JSON.stringify(input.payload)
        : existingRow?.payload_json ?? null;
    const htmlContent =
      input.htmlContent !== undefined
        ? validateHtmlContent(input.htmlContent)
        : (existing?.htmlContent ?? null);

    if (widgetType === "custom-html" && (!htmlContent || htmlContent.trim().length === 0)) {
      throw new Error("workboard: custom-html widgets require non-empty htmlContent");
    }

    const heightPx = clampHeightPx(
      input.heightPx,
      existing?.heightPx ?? DEFAULT_WIDGET_HEIGHT_PX,
    );
    const pinned = input.pinned !== undefined ? (input.pinned ? 1 : 0) : existing?.pinned ? 1 : 0;
    const sortOrder =
      input.sortOrder !== undefined && Number.isFinite(input.sortOrder)
        ? Math.round(input.sortOrder)
        : (existing?.sortOrder ?? 100);
    const createdBy = (input.createdBy ?? existing?.createdBy ?? opts?.actor ?? "agent").trim() || "agent";

    let widgetId: number;
    if (existing) {
      db.prepare(
        `UPDATE workboard_widgets
         SET title = ?, description = ?, widget_type = ?, tab_group = ?,
             payload_json = ?, html_content = ?, height_px = ?, pinned = ?,
             sort_order = ?, created_by = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        title,
        description,
        widgetType,
        tabGroup,
        payloadJson,
        htmlContent,
        heightPx,
        pinned,
        sortOrder,
        createdBy,
        ts,
        existing.id,
      );
      widgetId = existing.id;
    } else {
      const res = db
        .prepare(
          `INSERT INTO workboard_widgets
             (slug, title, description, widget_type, tab_group, payload_json,
              html_content, height_px, pinned, sort_order, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          slug,
          title,
          description,
          widgetType,
          tabGroup,
          payloadJson,
          htmlContent,
          heightPx,
          pinned,
          sortOrder,
          createdBy,
          ts,
          ts,
        );
      widgetId = Number(res.lastInsertRowid);
    }

    if (input.recordEvent !== false) {
      const actor = (input.actor ?? opts?.actor ?? createdBy).trim() || "agent";
      const action = existing ? "widget_updated" : "widget_published";
      const note =
        input.eventNote?.trim() ||
        (existing
          ? `Updated widget "${title}" (${widgetType})`
          : `Published widget "${title}" (${widgetType} -> ${tabGroup})`);
      recordWorkboardEvent({ widgetId, actor, action, note }, { db, now: ts });
    }

    const row = db
      .prepare("SELECT * FROM workboard_widgets WHERE id = ?")
      .get(widgetId) as unknown as WorkboardWidgetRow;
    return mapWidgetRow(row);
  });
}

/** Lists workboard widgets ordered by pinned DESC, sort_order ASC, updated_at DESC. */
export function listWorkboardWidgets(
  filter: WorkboardWidgetFilter = {},
  opts?: WorkboardDbOptions,
): StoredWorkboardWidget[] {
  const db = resolveDb(opts);
  const where: string[] = [];
  const params: (string | number)[] = [];

  if (filter.tabGroup !== undefined) {
    where.push("tab_group = ?");
    params.push(assertEnum(filter.tabGroup, WORKBOARD_TAB_GROUPS, "tabGroup"));
  }

  if (filter.widgetType !== undefined) {
    where.push("widget_type = ?");
    params.push(assertEnum(filter.widgetType, WORKBOARD_WIDGET_TYPES, "widgetType"));
  }

  if (filter.pinnedOnly) {
    where.push("pinned = 1");
  }

  const limitClause =
    filter.limit !== undefined && Number.isFinite(filter.limit) && filter.limit > 0
      ? `LIMIT ${Math.floor(filter.limit)}`
      : "";

  const sql = `
    SELECT * FROM workboard_widgets
    ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY pinned DESC, sort_order ASC, updated_at DESC, id DESC
    ${limitClause}
  `;

  const rows = db.prepare(sql).all(...params) as unknown as WorkboardWidgetRow[];
  return rows.map(mapWidgetRow);
}

/** Deletes a workboard widget by id or slug and records an audit event. */
export function deleteWorkboardWidget(
  idOrSlug: number | string,
  opts?: WorkboardDbOptions & { note?: string },
): boolean {
  const db = resolveDb(opts);
  const ts = nowIso(opts);

  return withTransaction(db, () => {
    const existing = getWorkboardWidget(idOrSlug, { db });
    if (!existing) return false;

    const actor = (opts?.actor ?? "mathew").trim() || "mathew";
    const note = opts?.note?.trim() || `Deleted widget "${existing.title}" (${existing.slug})`;
    recordWorkboardEvent(
      { widgetId: null, actor, action: "widget_deleted", note },
      { db, now: ts },
    );
    const res = db.prepare("DELETE FROM workboard_widgets WHERE id = ?").run(existing.id);
    return Number(res.changes) > 0;
  });
}

/** Appends a single audit event row to `workboard_events`. */
export function recordWorkboardEvent(
  input: RecordWorkboardEventInput,
  opts?: WorkboardDbOptions,
): StoredWorkboardEvent {
  const db = resolveDb(opts);
  const ts = nowIso(opts);
  const action = assertNonEmptyText(input.action, "action", 120);
  const actor = (input.actor ?? opts?.actor ?? "agent").trim() || "agent";
  const note = input.note ?? "";
  const itemId = input.itemId ?? null;
  const widgetId = input.widgetId ?? null;

  const res = db
    .prepare(
      `INSERT INTO workboard_events (item_id, widget_id, actor, action, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(itemId, widgetId, actor, action, note, ts);

  const id = Number(res.lastInsertRowid);
  const row = db
    .prepare(
      `SELECT e.*, i.slug AS item_slug, i.title AS item_title,
              w.slug AS widget_slug, w.title AS widget_title
       FROM workboard_events e
       LEFT JOIN workboard_items i ON i.id = e.item_id
       LEFT JOIN workboard_widgets w ON w.id = e.widget_id
       WHERE e.id = ?`,
    )
    .get(id) as unknown as WorkboardEventRow;
  return mapEventRow(row);
}

/** Lists recent audit events newest-first. */
export function listWorkboardEvents(
  filter: WorkboardEventFilter = {},
  opts?: WorkboardDbOptions,
): StoredWorkboardEvent[] {
  const db = resolveDb(opts);
  const where: string[] = [];
  const params: (string | number)[] = [];

  if (filter.itemId !== undefined) {
    where.push("e.item_id = ?");
    params.push(filter.itemId);
  }
  if (filter.widgetId !== undefined) {
    where.push("e.widget_id = ?");
    params.push(filter.widgetId);
  }
  if (filter.actor && filter.actor.trim().length > 0) {
    where.push("e.actor = ?");
    params.push(filter.actor.trim());
  }

  const limit =
    filter.limit !== undefined && Number.isFinite(filter.limit) && filter.limit > 0
      ? Math.min(500, Math.floor(filter.limit))
      : 100;

  const sql = `
    SELECT e.*, i.slug AS item_slug, i.title AS item_title,
           w.slug AS widget_slug, w.title AS widget_title
    FROM workboard_events e
    LEFT JOIN workboard_items i ON i.id = e.item_id
    LEFT JOIN workboard_widgets w ON w.id = e.widget_id
    ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY e.created_at DESC, e.id DESC
    LIMIT ${limit}
  `;

  const rows = db.prepare(sql).all(...params) as unknown as WorkboardEventRow[];
  return rows.map(mapEventRow);
}

/** Computes live KPI summary counts for the Workboard header strip. */
export function getWorkboardSummary(opts?: WorkboardDbOptions): WorkboardSummary {
  const db = resolveDb(opts);
  const todayPrefix = `${nowIso(opts).slice(0, 10)}%`;

  const itemCounts = db
    .prepare(
      `SELECT
         COUNT(*) AS total_items,
         SUM(CASE WHEN category <> 'draft' AND status IN ('open', 'in_progress', 'waiting') THEN 1 ELSE 0 END) AS open_actions,
         SUM(CASE WHEN category = 'draft' AND status IN ('open', 'in_progress', 'waiting', 'approved') THEN 1 ELSE 0 END) AS holding_draft_items,
         SUM(CASE WHEN status IN ('done', 'sent') OR category = 'completed' THEN 1 ELSE 0 END) AS total_completed,
         SUM(CASE WHEN status IN ('done', 'sent') AND completed_at LIKE ? THEN 1 ELSE 0 END) AS completed_today
       FROM workboard_items`,
    )
    .get(todayPrefix) as {
    total_items: number | null;
    open_actions: number | null;
    holding_draft_items: number | null;
    total_completed: number | null;
    completed_today: number | null;
  };

  const widgetRows = db
    .prepare("SELECT widget_type, payload_json FROM workboard_widgets")
    .all() as unknown as Array<{ widget_type: WorkboardWidgetType; payload_json: string | null }>;

  let holdingDraftWidgets = 0;
  let customHtmlWidgets = 0;
  for (const w of widgetRows) {
    if (w.widget_type === "custom-html") customHtmlWidgets += 1;
    if (w.widget_type === "email-draft") {
      const payload = safeJsonParse<Record<string, unknown>>(w.payload_json);
      const status = typeof payload?.status === "string" ? payload.status : "open";
      if (status !== "sent" && status !== "skipped" && status !== "done") {
        holdingDraftWidgets += 1;
      }
    }
  }

  return {
    openActions: Number(itemCounts.open_actions ?? 0),
    holdingDrafts: Number(itemCounts.holding_draft_items ?? 0) + holdingDraftWidgets,
    customWidgets: widgetRows.length,
    customHtmlWidgets,
    completedToday: Number(itemCounts.completed_today ?? 0),
    totalItems: Number(itemCounts.total_items ?? 0),
    totalWidgets: widgetRows.length,
    totalCompleted: Number(itemCounts.total_completed ?? 0),
  };
}
