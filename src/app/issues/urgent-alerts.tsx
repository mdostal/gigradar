import type { UrgentAlert } from "@/lib/store/urgent-alerts";

const STATUS: Record<UrgentAlert["status"], string> = { pending: "Pending", sent: "Sent", skipped: "Not sent", cancelled: "Cancelled" };

function Row({ alert }: { alert: UrgentAlert }) {
  return (
    <li className="space-y-1 rounded border p-3" data-testid="urgent-alert">
      <p>
        <span className="font-medium">{STATUS[alert.status]}</span>
        {alert.kind && <span className="text-theme-text-dim"> · {alert.kind}</span>}
        <span className="text-sm text-theme-text-dim"> · {alert.decidedAt}</span>
      </p>
      {alert.text && <p>{alert.text}</p>}
      <p className="text-sm text-theme-text-dim">{alert.reason}</p>
      {alert.status === "pending" && alert.notBefore && <p className="text-sm">Goes out from {alert.notBefore}.</p>}
      {alert.status === "pending" && alert.lastError && <p className="text-sm text-theme-err-fg">Not reached Cardea after {alert.attempts} tries: {alert.lastError}</p>}
    </li>
  );
}

/**
 * Urgent texts (PANT-4904): what waits to reach the owner, and the most
 * recent decisions with why, sent or not. Read-only.
 */
export function UrgentAlerts({ pending, recent }: { pending: UrgentAlert[]; recent: UrgentAlert[] }) {
  if (pending.length === 0 && recent.length === 0) return null;
  const earlier = recent.filter((a) => a.status !== "pending");
  return (
    <section aria-labelledby="urgent-alerts" className="space-y-3">
      <h2 id="urgent-alerts" className="font-theme-heading text-lg">Urgent texts</h2>
      {pending.length > 0 ? <ul className="space-y-2">{pending.map((a) => <Row key={a.id} alert={a} />)}</ul> : <p className="text-theme-text-dim">Nothing waiting to go out.</p>}
      {earlier.length > 0 && (
        <details>
          <summary className="cursor-pointer">Recent decisions ({earlier.length})</summary>
          <ul className="mt-2 space-y-2">{earlier.map((a) => <Row key={a.id} alert={a} />)}</ul>
        </details>
      )}
    </section>
  );
}
