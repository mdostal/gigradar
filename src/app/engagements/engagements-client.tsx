"use client";

import { useState, useTransition } from "react";
import type {
  StoredContract,
  StoredEngagement,
  StoredInvoice,
  StoredContractObligation,
  StoredTimeEntry,
  RetainerBurnSummary,
  TimeEntryCategory,
  BillableMode,
} from "@/lib/store/engagements";
import type { DriftFinding } from "@/lib/contracts/drift-detector";
import {
  draftMonthlyInvoiceAction,
  logEngagementTimeAction,
  toggleObligationStatusAction,
} from "./actions";
import { t3PromptLink } from "@/lib/t3/prompt-link";
import { InsideT3, OutsideT3 } from "../t3-mode";

export interface EngagementBundle {
  engagement: StoredEngagement;
  contracts: StoredContract[];
  obligations: StoredContractObligation[];
  timeEntries: StoredTimeEntry[];
  invoices: StoredInvoice[];
  burn: RetainerBurnSummary;
  driftFindings: DriftFinding[];
  periodYm: string;
}

type DetailTab = "contracts" | "time" | "invoices" | "obligations";

function formatMoney(cents: number): string {
  return `$${(cents / 100).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

export function EngagementsClient({
  bundles,
  initialAlertsOnly = false,
}: {
  bundles: EngagementBundle[];
  initialAlertsOnly?: boolean;
}) {
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [alertsOnly, setAlertsOnly] = useState<boolean>(initialAlertsOnly);
  const [selectedId, setSelectedId] = useState<string>(bundles[0]?.engagement.id ?? "");
  const [activeTab, setActiveTab] = useState<DetailTab>("contracts");
  const [isPending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<string | null>(null);

  // Quick-log time form state
  const [hours, setHours] = useState("1");
  const [category, setCategory] = useState<TimeEntryCategory>("maintenance");
  const [billableMode, setBillableMode] = useState<BillableMode>("included");
  const [summary, setSummary] = useState("");

  const filtered = bundles.filter((b) => {
    if (statusFilter !== "all" && b.engagement.status !== statusFilter) return false;
    if (alertsOnly && b.driftFindings.length === 0 && b.burn.warningLevel === "none") {
      return false;
    }
    return true;
  });

  const selected =
    filtered.find((b) => b.engagement.id === selectedId) ?? filtered[0] ?? null;

  const handleLogTime = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await logEngagementTimeAction({
        engagementId: selected.engagement.id,
        periodYm: selected.periodYm,
        hours: Number(hours),
        category,
        billableMode,
        summary,
      });
      if (res.ok) {
        setSummary("");
        setFeedback("Time entry logged.");
      } else {
        setFeedback(res.error ?? "Failed to log time.");
      }
    });
  };

  return (
    <main className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-theme-heading text-2xl font-bold tracking-tight text-theme-text">
            Engagements, Contracts &amp; Invoices
          </h1>
          <p className="text-sm text-theme-text-dim">
            Active retainers, versioned contracts, hour-cap guardrails, and invoice reconciliation.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="engagement-status-filter" className="sr-only">
            Filter engagements by status
          </label>
          <select
            id="engagement-status-filter"
            data-shortcut-filter
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded border border-theme-surface-border bg-theme-surface px-2.5 py-1.5 text-xs text-theme-text"
          >
            <option value="all">All statuses</option>
            <option value="active">Active</option>
            <option value="month_to_month">Month-to-month</option>
            <option value="prospect">Prospect</option>
            <option value="paused">Paused</option>
            <option value="ended">Ended</option>
          </select>

          <label className="inline-flex items-center gap-1.5 rounded border border-theme-surface-border bg-theme-surface px-2.5 py-1.5 text-xs text-theme-text">
            <input
              type="checkbox"
              checked={alertsOnly}
              onChange={(e) => setAlertsOnly(e.target.checked)}
            />
            <span>Alerts only</span>
          </label>
        </div>
      </div>

      {filtered.length === 0 ? (
        bundles.length > 0 ? (
          <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-theme-surface-border bg-theme-surface p-6 text-sm text-theme-text-dim">
            <p>
              None of your {bundles.length} engagement{bundles.length === 1 ? "" : "s"} match these filters.
            </p>
            <button
              type="button"
              onClick={() => {
                setStatusFilter("all");
                setAlertsOnly(false);
              }}
              className="rounded-md border border-theme-surface-border-strong bg-theme-surface-raised px-3 py-1.5 font-medium text-theme-text hover:border-theme-accent"
            >
              Show all engagements
            </button>
          </section>
        ) : (
          <section aria-labelledby="engagements-empty" className="rounded-lg border border-dashed border-theme-surface-border-strong bg-theme-surface p-6 text-sm text-theme-text-dim">
            <h2 id="engagements-empty" className="font-theme-heading text-base font-semibold text-theme-text">
              No engagements yet
            </h2>
            <p className="mt-1 max-w-prose">
              When a gig turns into paid work, track it here: the contract, the monthly hour cap,
              time you log and the invoices you send. Gigradar warns you at 75% and 95% of the cap.
            </p>
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <OutsideT3>
                <a
                  href={t3PromptLink("Use gigradar's draft_contract tool to set up a new engagement. Ask me for the client, the rate, the monthly hour cap and the start date first.")}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="rounded-md bg-brand-accent px-3 py-1.5 font-medium text-theme-accent-ink hover:opacity-90"
                >
                  Set up an engagement in T3
                </a>
              </OutsideT3>
              <span className="text-xs">
                <OutsideT3>or ask</OutsideT3><InsideT3>Ask</InsideT3> any MCP client to run <code className="font-theme-mono text-theme-text">draft_contract</code>
              </span>
            </div>
          </section>
        )
      ) : (
        <div className="grid gap-6 lg:grid-cols-12">
          {/* Engagement Cards */}
          <div className="space-y-3 lg:col-span-5">
            {filtered.map((b) => {
              const isSelected = selected?.engagement.id === b.engagement.id;
              const pct = b.burn.percentUsed ?? 0;
              const barColor =
                b.burn.warningLevel === "critical_95" || b.burn.warningLevel === "over_cap"
                  ? "bg-red-600"
                  : b.burn.warningLevel === "warning_75"
                    ? "bg-amber-600"
                    : "bg-emerald-600";
              const latestContract = b.contracts[0];

              return (
                <button
                  key={b.engagement.id}
                  type="button"
                  onClick={() => setSelectedId(b.engagement.id)}
                  className={[
                    "w-full rounded-lg border p-4 text-left transition-colors",
                    isSelected
                      ? "border-theme-accent bg-theme-surface-raised"
                      : "border-theme-surface-border bg-theme-surface hover:border-theme-surface-border-strong",
                  ].join(" ")}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <h2 className="font-semibold text-theme-text">{b.engagement.clientName}</h2>
                      <p className="text-xs text-theme-text-dim">
                        {formatMoney(b.engagement.monthlyFeeCents)}/mo ·{" "}
                        {b.engagement.billingCadence}
                      </p>
                    </div>
                    <span className="rounded border border-theme-muted-border bg-theme-muted-bg px-2 py-0.5 text-xs font-medium text-theme-muted-fg">
                      {b.engagement.status.replace(/_/g, " ")}
                    </span>
                  </div>

                  {b.engagement.monthlyHoursCap !== null && (
                    <div className="mt-3 space-y-1">
                      <div className="flex justify-between text-xs">
                        <span className="text-theme-text-dim">Retainer cap ({b.periodYm})</span>
                        <span className="font-theme-mono font-medium text-theme-text">
                          {b.burn.includedHours.toFixed(1)} / {b.engagement.monthlyHoursCap} hrs (
                          {Math.round(pct)}%)
                        </span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-theme-surface-border">
                        <div
                          className={`h-full ${barColor}`}
                          style={{ width: `${Math.min(100, Math.round(pct))}%` }}
                        />
                      </div>
                    </div>
                  )}

                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {latestContract && (
                      <span className="rounded border border-theme-info-border bg-theme-info-bg px-2 py-0.5 text-xs font-medium text-theme-info-fg">
                        {latestContract.kind.replace(/_/g, " ")} · {latestContract.status}
                      </span>
                    )}
                    {b.driftFindings.map((f, idx) => (
                      <span
                        key={`${f.code}-${idx}`}
                        className={[
                          "rounded border px-2 py-0.5 text-xs font-medium",
                          f.severity === "critical"
                            ? "border-theme-err-border bg-theme-err-bg text-theme-err-fg"
                            : "border-theme-warn-border bg-theme-warn-bg text-theme-warn-fg",
                        ].join(" ")}
                      >
                        {f.code.replace(/_/g, " ")}
                      </span>
                    ))}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Detail Workspace */}
          {selected && (
            <section className="rounded-lg border border-theme-surface-border bg-theme-surface p-4 lg:col-span-7">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-theme-surface-border pb-3">
                <div>
                  <h2 className="text-lg font-semibold text-theme-text">
                    {selected.engagement.clientName}
                  </h2>
                  <p className="text-xs text-theme-text-dim">
                    Period {selected.periodYm} · {selected.contracts.length} contract(s) ·{" "}
                    {selected.invoices.length} invoice(s)
                  </p>
                </div>
                <div role="tablist" aria-label="Engagement workspace tabs" className="flex gap-1">
                  {(
                    [
                      ["contracts", "Contracts"],
                      ["time", "Time & Cap"],
                      ["invoices", "Invoices"],
                      ["obligations", "Obligations"],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={activeTab === id}
                      onClick={() => setActiveTab(id)}
                      className={[
                        "rounded px-2.5 py-1 text-xs font-medium",
                        activeTab === id
                          ? "bg-theme-accent text-theme-accent-ink"
                          : "bg-theme-surface-raised text-theme-text hover:opacity-90",
                      ].join(" ")}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {feedback && (
                <div className="mt-3 rounded border border-theme-info-border bg-theme-info-bg px-3 py-2 text-xs text-theme-info-fg">
                  {feedback}
                </div>
              )}

              {activeTab === "contracts" && (
                <div className="mt-4 space-y-3">
                  {selected.contracts.length === 0 ? (
                    <p className="text-sm text-theme-text-dim">No contracts recorded yet.</p>
                  ) : (
                    selected.contracts.map((c) => (
                      <div
                        key={c.id}
                        className="rounded border border-theme-surface-border bg-theme-surface-raised p-3 text-sm"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium text-theme-text">
                            {c.title} (v{c.version})
                          </span>
                          <span className="rounded border border-theme-info-border bg-theme-info-bg px-2 py-0.5 text-xs font-medium text-theme-info-fg">
                            {c.status}
                          </span>
                        </div>
                        <p className="mt-1 text-xs text-theme-text-dim">
                          Kind: {c.kind.replace(/_/g, " ")}
                          {c.effectiveDate ? ` · Effective ${c.effectiveDate}` : ""}
                          {c.esignProvider ? ` · E-Sign: ${c.esignProvider}` : ""}
                        </p>
                      </div>
                    ))
                  )}
                  <p className="rounded border border-theme-warn-border bg-theme-warn-bg p-2.5 text-xs text-theme-warn-fg">
                    <strong>Fail-Closed E-Sign Gate:</strong> Rendering and sending contracts for
                    signature refuses unresolved <code className="font-theme-mono">{"{{brackets}}"}</code>{" "}
                    and requires explicit Votum/Consus operator approval.
                  </p>
                </div>
              )}

              {activeTab === "time" && (
                <div className="mt-4 space-y-4">
                  <form onSubmit={handleLogTime} className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <label htmlFor="time-hours" className="block text-xs font-medium text-theme-text">
                        Hours
                      </label>
                      <input
                        id="time-hours"
                        type="number"
                        step="0.25"
                        min="0.25"
                        value={hours}
                        onChange={(e) => setHours(e.target.value)}
                        className="mt-1 w-full rounded border border-theme-surface-border bg-theme-surface px-2.5 py-1.5 text-sm text-theme-text"
                      />
                    </div>
                    <div>
                      <label htmlFor="time-category" className="block text-xs font-medium text-theme-text">
                        Category
                      </label>
                      <select
                        id="time-category"
                        value={category}
                        onChange={(e) => setCategory(e.target.value as TimeEntryCategory)}
                        className="mt-1 w-full rounded border border-theme-surface-border bg-theme-surface px-2.5 py-1.5 text-sm text-theme-text"
                      >
                        <option value="maintenance">Maintenance</option>
                        <option value="bugfix">Bugfix</option>
                        <option value="feature">Feature</option>
                        <option value="advisory">Advisory</option>
                      </select>
                    </div>
                    <div>
                      <label htmlFor="time-billable" className="block text-xs font-medium text-theme-text">
                        Billable mode
                      </label>
                      <select
                        id="time-billable"
                        value={billableMode}
                        onChange={(e) => setBillableMode(e.target.value as BillableMode)}
                        className="mt-1 w-full rounded border border-theme-surface-border bg-theme-surface px-2.5 py-1.5 text-sm text-theme-text"
                      >
                        <option value="included">Included in retainer</option>
                        <option value="change_order">Change order</option>
                        <option value="overage">Overage</option>
                      </select>
                    </div>
                    <div>
                      <label htmlFor="time-summary" className="block text-xs font-medium text-theme-text">
                        Summary
                      </label>
                      <input
                        id="time-summary"
                        type="text"
                        value={summary}
                        onChange={(e) => setSummary(e.target.value)}
                        placeholder="What was delivered?"
                        className="mt-1 w-full rounded border border-theme-surface-border bg-theme-surface px-2.5 py-1.5 text-sm text-theme-text"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <button
                        type="submit"
                        disabled={isPending}
                        className="rounded bg-theme-accent px-3 py-1.5 text-xs font-medium text-theme-accent-ink hover:opacity-90 disabled:opacity-50"
                      >
                        {isPending ? "Logging..." : "Log retainer time"}
                      </button>
                    </div>
                  </form>

                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-theme-text-dim">
                      Recent Entries ({selected.timeEntries.length})
                    </h3>
                    {selected.timeEntries.slice(0, 15).map((t) => (
                      <div
                        key={t.id}
                        className="flex items-center justify-between rounded border border-theme-surface-border bg-theme-surface-raised px-3 py-2 text-xs"
                      >
                        <div>
                          <span className="font-medium text-theme-text">{t.summary}</span>
                          <span className="ml-2 text-theme-text-dim">
                            {t.category} · {t.billableMode}
                          </span>
                        </div>
                        <span className="font-theme-mono font-medium text-theme-text">
                          {t.hours}h
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {activeTab === "invoices" && (
                <div className="mt-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <p className="text-xs text-theme-text-dim">
                      Draft invoices never auto-send without explicit operator approval.
                    </p>
                    <button
                      type="button"
                      disabled={isPending}
                      onClick={() =>
                        startTransition(async () => {
                          const res = await draftMonthlyInvoiceAction(
                            selected.engagement.id,
                            selected.periodYm,
                          );
                          setFeedback(
                            res.ok
                              ? "Monthly draft invoice staged."
                              : (res.error ?? "Failed to draft invoice."),
                          );
                        })
                      }
                      className="rounded bg-theme-accent px-3 py-1.5 text-xs font-medium text-theme-accent-ink hover:opacity-90 disabled:opacity-50"
                    >
                      Stage Monthly Draft
                    </button>
                  </div>

                  {selected.invoices.length === 0 ? (
                    <p className="text-sm text-theme-text-dim">No invoices synced yet.</p>
                  ) : (
                    <div className="space-y-2">
                      {selected.invoices.map((inv) => (
                        <div
                          key={inv.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded border border-theme-surface-border bg-theme-surface-raised px-3 py-2 text-xs"
                        >
                          <div>
                            <span className="font-theme-mono font-medium text-theme-text">
                              {inv.invoiceNumber}
                            </span>
                            <span className="ml-2 text-theme-text-dim">
                              {inv.periodYm} · {inv.provider}
                            </span>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="font-theme-mono font-semibold text-theme-text">
                              {formatMoney(inv.amountCents)}
                            </span>
                            <span className="rounded border border-theme-muted-border bg-theme-muted-bg px-2 py-0.5 font-medium text-theme-muted-fg">
                              {inv.status}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {activeTab === "obligations" && (
                <div className="mt-4 space-y-2">
                  {selected.obligations.length === 0 ? (
                    <p className="text-sm text-theme-text-dim">
                      No non-cash or portfolio-exchange obligations recorded.
                    </p>
                  ) : (
                    selected.obligations.map((ob) => (
                      <div
                        key={ob.id}
                        className="flex items-center justify-between gap-2 rounded border border-theme-surface-border bg-theme-surface-raised px-3 py-2 text-xs"
                      >
                        <div>
                          <span className="font-medium text-theme-text">
                            {ob.kind.replace(/_/g, " ")}
                          </span>
                          {ob.dueDate && (
                            <span className="ml-2 text-theme-text-dim">Due {ob.dueDate}</span>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={isPending}
                          onClick={() =>
                            startTransition(async () => {
                              const next = ob.status === "completed" ? "pending" : "completed";
                              await toggleObligationStatusAction(ob.id, next);
                            })
                          }
                          className="rounded border border-theme-surface-border bg-theme-surface px-2 py-0.5 font-medium text-theme-text hover:border-theme-accent"
                        >
                          {ob.status}
                        </button>
                      </div>
                    ))
                  )}
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </main>
  );
}
