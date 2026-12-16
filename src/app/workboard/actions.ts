"use server";

import { revalidatePath } from "next/cache";
import {
  deleteWorkboardItem,
  deleteWorkboardWidget,
  getWorkboardWidget,
  updateWorkboardItemStatus,
  upsertWorkboardItem,
  upsertWorkboardWidget,
  type StoredWorkboardItem,
  type StoredWorkboardWidget,
  type WorkboardCategory,
  type WorkboardOwner,
  type WorkboardPriority,
  type WorkboardStatus,
} from "@/lib/store/workboard";

function slugifyTaskTitle(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const stamp = Date.now().toString(36);
  return `${base || "task"}-${stamp}`;
}

export async function createQuickTaskAction(input: {
  title: string;
  summary?: string;
  detailsMd?: string;
  category?: WorkboardCategory;
  priority?: WorkboardPriority;
  owner?: WorkboardOwner;
  sourceLabel?: string | null;
  sourceUrl?: string | null;
}): Promise<{ ok: boolean; item?: StoredWorkboardItem; error?: string }> {
  try {
    const title = input.title.trim();
    if (!title) {
      return { ok: false, error: "Task title is required." };
    }
    const item = upsertWorkboardItem({
      slug: slugifyTaskTitle(title),
      title,
      summary: input.summary?.trim() ?? "",
      detailsMd: input.detailsMd?.trim() ?? "",
      category: input.category ?? "action",
      priority: input.priority ?? "normal",
      status: input.category === "completed" ? "done" : "open",
      owner: input.owner ?? "mathew",
      sourceLabel: input.sourceLabel?.trim() || null,
      sourceUrl: input.sourceUrl?.trim() || null,
      actor: "mathew",
      eventNote: `Quick-added "${title}" from Workboard`,
    });
    revalidatePath("/workboard");
    return { ok: true, item };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function updateWorkboardItemStatusAction(
  idOrSlug: number | string,
  status: WorkboardStatus,
  note?: string,
): Promise<{ ok: boolean; item?: StoredWorkboardItem; error?: string }> {
  try {
    const item = updateWorkboardItemStatus(idOrSlug, status, {
      actor: "mathew",
      note,
    });
    if (!item) {
      return { ok: false, error: `Workboard item not found: ${String(idOrSlug)}` };
    }
    revalidatePath("/workboard");
    return { ok: true, item };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function deleteWorkboardItemAction(
  idOrSlug: number | string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const deleted = deleteWorkboardItem(idOrSlug, { actor: "mathew" });
    if (!deleted) {
      return { ok: false, error: `Workboard item not found: ${String(idOrSlug)}` };
    }
    revalidatePath("/workboard");
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function updateWidgetPayloadAction(
  slug: string,
  payload: unknown,
  note?: string,
): Promise<{ ok: boolean; widget?: StoredWorkboardWidget; error?: string }> {
  try {
    const existing = getWorkboardWidget(slug);
    if (!existing) {
      return { ok: false, error: `Widget not found: ${slug}` };
    }
    const widget = upsertWorkboardWidget({
      slug: existing.slug,
      title: existing.title,
      widgetType: existing.widgetType,
      payload,
      actor: "mathew",
      eventNote: note ?? `Updated widget "${existing.title}"`,
    });
    revalidatePath("/workboard");
    return { ok: true, widget };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function toggleWidgetPinnedAction(
  slug: string,
  pinned: boolean,
): Promise<{ ok: boolean; widget?: StoredWorkboardWidget; error?: string }> {
  try {
    const existing = getWorkboardWidget(slug);
    if (!existing) {
      return { ok: false, error: `Widget not found: ${slug}` };
    }
    const widget = upsertWorkboardWidget({
      slug: existing.slug,
      title: existing.title,
      widgetType: existing.widgetType,
      pinned,
      actor: "mathew",
      eventNote: pinned ? `Pinned widget "${existing.title}"` : `Unpinned widget "${existing.title}"`,
    });
    revalidatePath("/workboard");
    return { ok: true, widget };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function deleteWorkboardWidgetAction(
  idOrSlug: number | string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const deleted = deleteWorkboardWidget(idOrSlug, { actor: "mathew" });
    if (!deleted) {
      return { ok: false, error: `Widget not found: ${String(idOrSlug)}` };
    }
    revalidatePath("/workboard");
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
