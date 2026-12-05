import { ReviewActionControls } from "./weekly-review-actions";
import type { ApplicationDueItem } from "@/lib/store/application-due";
import { ASSESSMENT_KIND_LABELS } from "@/lib/assessments/kinds";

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
              {item.verdict && <AssessmentVerdictNote verdict={item.verdict} reply={item.assessmentReply} />}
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

const VERDICT_LABELS = { take: "Take it", decline: "Decline", ask: "Your call" } as const;

/** The verdict under the owner's assessment policy (PANT-1966), its reasons, and the drafted reply. */
function AssessmentVerdictNote({ verdict, reply }: {
  verdict: NonNullable<ApplicationDueItem["verdict"]>;
  reply: ApplicationDueItem["assessmentReply"];
}) {
  return (
    <div className="w-full pt-1">
      <p><strong>Policy verdict: {VERDICT_LABELS[verdict.verdict]}</strong>{" · "}{verdict.reasons.join(" ")}</p>
      {reply && (
        <details className="pt-1">
          <summary className="cursor-pointer">Drafted reply{reply.state === "check-send" ? " (check Sent before replying again)" : ""}</summary>
          <pre className="mt-1 whitespace-pre-wrap font-sans">{reply.draft}</pre>
          <p className="mt-1">Sent only under the reply approval policy; approve it on Today.</p>
        </details>
      )}
    </div>
  );
}

function AssessmentBriefing({ briefing }: { briefing: NonNullable<ApplicationDueItem["briefing"]> }) {
  const { platform, attemptLimit, minutes, tests, languages, proctoring, rules, provider, unknown, flags } = briefing;
  const { kind, timeCapMinutes, typicalMinutes, sections, oneSitting, skipRules, antiCheat, humanContact } = briefing;
  const yesNo = (value: boolean | null | undefined) => value == null ? null : value ? "Yes" : "No";
  const facts = [
    ["Platform", platform], ["Kind", kind ? ASSESSMENT_KIND_LABELS[kind] : null], ["Attempts", attemptLimit], ["Stated length", minutes === null ? null : `${minutes} min`],
    ["Time cap", timeCapMinutes == null ? null : `${timeCapMinutes} min`], ["Stated typical time", typicalMinutes == null ? null : `${typicalMinutes} min`],
    ["Sections", sections ?? null], ["One sitting", yesNo(oneSitting)], ["Skip rules", skipRules ?? null],
    ["Anti-cheat", yesNo(antiCheat)], ["Spoken with a person yet", yesNo(humanContact)],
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
