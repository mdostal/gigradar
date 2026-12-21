import { incidentCounts, type Incident } from "@/lib/store/incident-log";

export function IncidentChart({ rows }: { rows: Incident[] }) {
  if (!rows.length) return null;
  const counts = incidentCounts(rows);
  const groups = [
    ["Type", counts.type], ["Channel", counts.channel],
    ["Week starting (UTC)", counts.week], ["Exposed to scammers", counts.exposure],
  ] as const;
  return (
    <section aria-label="Scam incidents">
      <h2 className="font-theme-heading text-xl font-bold">Scam incidents ({rows.length})</h2>
      <div className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {groups.map(([title, values]) => (
          <div key={title}>
            <h3 className="mb-2 text-sm font-semibold">{title}</h3>
            <ul className="max-h-52 space-y-2 overflow-auto text-sm">
              {[...values].map(([label, n]) => (
                <li key={label}>
                  <div className="flex justify-between gap-2"><span className="break-all">{label}</span><strong>{n}</strong></div>
                  <div className="h-1 rounded bg-current opacity-60" style={{ width: (100 * n / rows.length) + "%" }} />
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}
