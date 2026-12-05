import type { ApplicationDueItem } from "@/lib/store/application-due";

const labels: Record<ApplicationDueItem["kind"], string> = {
  assessment: "Assessment due",
  reply: "Reply due",
  scheduled: "Scheduled",
  "needs-reply": "Needs a reply",
  waiting: "Waiting for a response",
};

export function ApplicationDueList({ items, now, timezone }: {
  items: ApplicationDueItem[];
  now: number;
  timezone?: string;
}) {
  const format = new Intl.DateTimeFormat("en", {
    dateStyle: "medium", timeStyle: "short", timeZone: timezone ?? "UTC",
  });
  return (
    <section aria-labelledby="application-due-heading" className="mt-6 rounded-lg border p-4">
      <h2 id="application-due-heading" className="text-lg font-semibold">Application due list</h2>
      {items.length === 0 ? <p className="mt-2 text-sm">No active applications.</p> : (
        <ul className="mt-2 divide-y">
          {items.map((item) => (
            <li key={JSON.stringify([item.gigKey, item.kind])} className="flex flex-wrap justify-between gap-x-4 py-2 text-sm">
              <span>
                <strong>{item.title}</strong>{item.company && <> · {item.company}</>}
                {" · "}{item.kind === "waiting" && item.stage === "ghosted" ? "Gone quiet" : item.quiet ? "Follow up" : labels[item.kind]}
                {item.source && <> · {item.source === "mail" ? "Mail" : "Board"}</>}
                {item.source && item.kind !== "scheduled" && Date.parse(item.at) < now && <> · Overdue</>}
              </span>
              <time dateTime={item.at} title={timezone ?? "UTC"}>{format.format(new Date(item.at))}</time>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
