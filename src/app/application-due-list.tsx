import { ReviewActionControls } from "./weekly-review-actions";
import type { ApplicationDueItem } from "@/lib/store/application-due";

const labels: Record<ApplicationDueItem["kind"], string> = {
  assessment: "Assessment due",
  reply: "Reply due",
  scheduled: "Scheduled",
  "needs-reply": "Needs a reply",
  "networking-follow-up": "Networking follow-up",
  "weekly-review": "Weekly account review",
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
      {items.length === 0 ? <p className="mt-2 text-sm">Nothing is due.</p> : (
        <ul className="mt-2 divide-y">
          {items.map((item) => (
            <li key={item.requestId ?? JSON.stringify([item.gigKey, item.kind])} className="flex flex-wrap justify-between gap-x-4 py-2 text-sm">
              <span>
                <strong>{item.url ? <a className="underline" href={item.url}>{item.title}</a> : item.title}</strong>{item.platform && <> · {item.platform}</>}{item.company && <> · {item.company}</>}
                {" · "}{item.kind === "waiting" && item.stage === "ghosted" ? "Gone quiet" : item.quiet ? "Follow up" : item.briefing?.format ?? (item.briefing ? "Assessment request" : labels[item.kind])}
                {item.source && <> · {item.source === "mail" ? "Mail" : "Board"}</>}
                {(item.source || item.kind === "networking-follow-up") && item.kind !== "scheduled" && item.at && Date.parse(item.at) < now && <> · Overdue</>}
              </span>
              {item.at && <time dateTime={item.at} title={timezone ?? "UTC"}>{format.format(new Date(item.at))}</time>}
              {item.reviewAction && <div className="w-full">
                <p>{item.reviewAction.proposedText}</p>
                <p>{item.reviewAction.prep}</p>
                <span>Open</span>
                <ReviewActionControls id={item.reviewAction.id} />
              </div>}
              {item.briefing && <AssessmentBriefing briefing={item.briefing} />}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function AssessmentBriefing({ briefing }: { briefing: NonNullable<ApplicationDueItem["briefing"]> }) {
  const { platform, attemptLimit, minutes, tests, languages, proctoring, rules, provider, unknown, flags } = briefing;
  const facts = [
    ["Platform", platform], ["Attempts", attemptLimit], ["Stated length", minutes === null ? null : `${minutes} min`],
    ["Topics stated in the invite", tests], ["Languages stated in the invite", languages],
    ["Proctoring stated in the invite", proctoring], ["Rules stated in the invite", rules],
  ] as const;
  return (
    <details className="w-full pt-1">
      <summary className="cursor-pointer font-medium">Read briefing before starting</summary>
      <dl className="mt-2 space-y-1">
        {facts.map(([label, value]) => value !== null && (
          <div key={label}><dt className="inline font-medium">{label}</dt>{" · "}<dd className="inline">{value}</dd></div>
        ))}
      </dl>
      {provider && (
        <div className="mt-2 space-y-1">
          <p><strong>Typical format on {provider.name}</strong>{" · "}{provider.typicalFormat}</p>
          <p>{provider.terms}</p>
          <p>
            <a className="underline" href={provider.practice}>Public practice</a>
            {" · "}
            <a className="underline" href={provider.reference}>Provider guidance</a>
          </p>
        </div>
      )}
      {unknown.length > 0 && <p className="mt-2"><strong>Could not determine</strong>{" · "}{unknown.join(", ")}.</p>}
      {flags.length > 0 && (
        <ul className="mt-2 list-disc pl-5">
          {flags.map((flag) => <li key={flag}>{flag}</li>)}
        </ul>
      )}
    </details>
  );
}
