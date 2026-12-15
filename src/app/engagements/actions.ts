"use server";

import { revalidatePath } from "next/cache";
import {
  logTimeEntry,
  updateContractObligation,
  type TimeEntryCategory,
  type BillableMode,
  type ObligationStatus,
} from "@/lib/store/engagements";
import { draftMonthlyInvoiceForEngagement } from "@/lib/contracts/invoice-sync";

export async function logEngagementTimeAction(input: {
  engagementId: string;
  periodYm: string;
  hours: number;
  category: TimeEntryCategory;
  billableMode: BillableMode;
  summary: string;
}): Promise<{ ok: boolean; error?: string }> {
  try {
    if (!input.engagementId) return { ok: false, error: "Engagement ID is required." };
    if (!Number.isFinite(input.hours) || input.hours <= 0) {
      return { ok: false, error: "Hours must be greater than 0." };
    }
    logTimeEntry({
      engagementId: input.engagementId,
      periodYm: input.periodYm,
      hours: input.hours,
      category: input.category,
      billableMode: input.billableMode,
      summary: input.summary.trim() || "Retainer work",
      source: "manual",
    });
    revalidatePath("/engagements");
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function toggleObligationStatusAction(
  obligationId: string,
  status: ObligationStatus,
): Promise<{ ok: boolean; error?: string }> {
  try {
    updateContractObligation(obligationId, { status });
    revalidatePath("/engagements");
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function draftMonthlyInvoiceAction(
  engagementId: string,
  periodYm: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    draftMonthlyInvoiceForEngagement(engagementId, { periodYm, force: true });
    revalidatePath("/engagements");
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
