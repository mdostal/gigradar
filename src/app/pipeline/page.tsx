// The interview pipeline (#298): every active conversation with its next
// step and date. A round's time is shown in the zone it was scheduled in.
import Link from "next/link";
import { NextStep, STAGE_LABEL } from "./next-step";
import { interviewNotesHref } from "@/lib/apply/interview-notes-links";
import { listPipeline, type PipelineEntry } from "@/lib/apply/interview-rounds";
import { formatInZone } from "@/lib/apply/zoned-time";
import { ROUND_TYPE_LABELS } from "@/lib/store/round-types";

// Same reasoning as every other data-reading route: the scheduler and the
// MCP server write rounds with no Next.js request context.
export const dynamic = "force-dynamic";

const day = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });

function StepDate({ step }: { step: PipelineEntry["nextStep"] }) {
  if (!step.at) return <>No date</>;
  if (step.timeZone) return <time dateTime={step.at}>{formatInZone(step.at, step.timeZone)}</time>;
  return <>Since <time dateTime={step.at}>{day.format(new Date(step.at))}</time></>;
}

export default function PipelinePage() {
  const pipeline = listPipeline();
  return (
    <main className="mx-auto max-w-6xl p-6">
      <h1 className="text-2xl font-bold tracking-tight">Pipeline</h1>
      <p className="mt-1 text-sm text-brand-text-dim">
        Every application in conversation, with what happens next. Your own steps come first.
      </p>
      {pipeline.length === 0 ? (
        <p className="mt-6 text-brand-text-dim">
          No active conversations. An application shows up here when it reaches a screen or interview, or when a round is added to it.
        </p>
      ) : (
        <div className="mt-6 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-brand-border">
                <th scope="col" className="p-2">Application</th>
                <th scope="col" className="p-2">Stage</th>
                <th scope="col" className="p-2">Next step</th>
                <th scope="col" className="p-2">Date</th>
                <th scope="col" className="p-2">Rounds &amp; cheatsheets</th>
              </tr>
            </thead>
            <tbody>
              {pipeline.map((entry) => (
                <tr key={entry.gigKey} className="border-b border-brand-border align-top">
                  <th scope="row" className="p-2 font-normal">
                    <Link className="font-semibold text-brand-accent hover:underline" href={`/gigs/${encodeURIComponent(entry.gigKey)}/interview`}>
                      {entry.title}
                    </Link>
                    {entry.company && <p className="text-brand-text-dim">{entry.company}</p>}
                  </th>
                  <td className="p-2">{STAGE_LABEL[entry.stage] ?? entry.stage}</td>
                  <td className="p-2"><NextStep entry={entry} /></td>
                  <td className="p-2 whitespace-nowrap"><StepDate step={entry.nextStep} /></td>
                  <td className="p-2">
                    {entry.rounds.length === 0 ? "None on file" : (
                      <div className="flex flex-wrap gap-x-2 gap-y-1">
                        {entry.rounds.map((r) => (
                          <Link
                            key={r.id}
                            href={interviewNotesHref(entry.gigKey, r.id)}
                            className="underline hover:text-brand-accent"
                            title="Open call openers & cheatsheet"
                          >
                            {ROUND_TYPE_LABELS[r.type]}
                          </Link>
                        ))}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
