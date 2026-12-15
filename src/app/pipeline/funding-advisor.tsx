"use client";

import { useState } from "react";

export interface FundingOpportunity {
  id: string;
  title: string;
  provider: string;
  kind: "grant" | "loan";
  amountLabel: string;
  deadline?: string;
}

/**
 * Funding Advisor lane with strict Non-Dilutive Grants vs. Track-Only Loans separation (PANT-2597).
 *
 * Loans are TRACK-ONLY by default: Draft and Apply buttons are disabled until the operator
 * explicitly unlocks a specific loan item and acknowledges the debt obligation.
 */
export function FundingAdvisorPanel({
  opportunities,
}: {
  opportunities: FundingOpportunity[];
}) {
  const [unlockedLoanIds, setUnlockedLoanIds] = useState<Record<string, boolean>>({});

  const grants = opportunities.filter((o) => o.kind === "grant");
  const loans = opportunities.filter((o) => o.kind === "loan");

  const unlockLoan = (id: string) => {
    setUnlockedLoanIds((prev) => ({ ...prev, [id]: true }));
  };

  return (
    <section aria-label="Funding Advisor" className="grid gap-4 lg:grid-cols-2">
      <div className="rounded-lg border border-theme-surface-border bg-theme-surface p-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-theme-text">Non-Dilutive Grants</h2>
          <span className="rounded border border-theme-ok-border bg-theme-ok-bg px-2 py-0.5 text-xs font-medium text-theme-ok-fg">
            Full pipeline enabled
          </span>
        </div>
        <div className="mt-3 space-y-2">
          {grants.length === 0 ? (
            <p className="text-xs text-theme-text-dim">No non-dilutive grants queued.</p>
          ) : (
            grants.map((g) => (
              <div
                key={g.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-theme-surface-border bg-theme-surface-raised p-3 text-xs"
              >
                <div>
                  <div className="font-medium text-theme-text">{g.title}</div>
                  <div className="text-theme-text-dim">
                    {g.provider} · {g.amountLabel}
                    {g.deadline ? ` · Due ${g.deadline}` : ""}
                  </div>
                </div>
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    className="rounded bg-theme-accent px-2.5 py-1 font-medium text-theme-accent-ink"
                  >
                    Draft
                  </button>
                  <button
                    type="button"
                    className="rounded border border-theme-surface-border bg-theme-surface px-2.5 py-1 font-medium text-theme-text"
                  >
                    Apply
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="rounded-lg border border-theme-surface-border bg-theme-surface p-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-theme-text">Debt &amp; Loans</h2>
          <span className="rounded border border-theme-warn-border bg-theme-warn-bg px-2 py-0.5 text-xs font-semibold text-theme-warn-fg">
            TRACK-ONLY
          </span>
        </div>
        <p className="mt-1 text-xs text-theme-text-dim">
          Drafting and applying to debt/loan products is disabled by default. Explicit per-item
          opt-in is required.
        </p>
        <div className="mt-3 space-y-2">
          {loans.length === 0 ? (
            <p className="text-xs text-theme-text-dim">No debt/loan items tracked.</p>
          ) : (
            loans.map((loan) => {
              const unlocked = Boolean(unlockedLoanIds[loan.id]);
              return (
                <div
                  key={loan.id}
                  className="space-y-2 rounded border border-theme-surface-border bg-theme-surface-raised p-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-medium text-theme-text">{loan.title}</div>
                      <div className="text-theme-text-dim">
                        {loan.provider} · {loan.amountLabel}
                      </div>
                    </div>
                    <span className="rounded border border-theme-warn-border bg-theme-warn-bg px-2 py-0.5 font-medium text-theme-warn-fg">
                      {unlocked ? "Opted-in" : "TRACK-ONLY"}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={!unlocked}
                      className="rounded bg-theme-accent px-2.5 py-1 font-medium text-theme-accent-ink disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Draft
                    </button>
                    <button
                      type="button"
                      disabled={!unlocked}
                      className="rounded border border-theme-surface-border bg-theme-surface px-2.5 py-1 font-medium text-theme-text disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Apply
                    </button>
                    {!unlocked && (
                      <button
                        type="button"
                        onClick={() => unlockLoan(loan.id)}
                        className="rounded border border-theme-warn-border bg-theme-warn-bg px-2.5 py-1 font-medium text-theme-warn-fg hover:opacity-90"
                      >
                        Unlock loan drafting — acknowledge debt obligation
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </section>
  );
}
