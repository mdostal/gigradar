// The interview pipeline (#298): every active conversation with its next
// step and date. A round's time is shown in the zone it was scheduled in.
import { PIPELINE_LINKS, SubNav } from "@/app/sub-nav";
import Link from "next/link";
import { redirect } from "next/navigation";
import { NextStep, STAGE_LABEL } from "./next-step";
import { ImportStatus } from "@/app/import-status";
import { interviewNotesHref } from "@/lib/apply/interview-notes-links";
import { listPipeline, type PipelineEntry } from "@/lib/apply/interview-rounds";
import { formatInZone } from "@/lib/apply/zoned-time";
import { ROUND_TYPE_LABELS } from "@/lib/store/round-types";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

// Same reasoning as every other data-reading route: the scheduler and the
// MCP server write rounds with no Next.js request context.
export const dynamic = "force-dynamic";

const day = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });

function StepDate({ step }: { step: PipelineEntry["nextStep"] }) {
  if (!step.at) return <>No date</>;
  if (step.timeZone) return <time dateTime={step.at}>{formatInZone(step.at, step.timeZone)}</time>;
  return <>Since <time dateTime={step.at}>{day.format(new Date(step.at))}</time></>;
}

export default async function PipelinePage({ searchParams }: { searchParams?: Promise<{ tab?: string }> }) {
  // Older links (and the status strip before the sub-nav existed) used ?tab=apply for the apply queue.
  if ((await searchParams)?.tab === "apply") redirect("/apply");
  const pipeline = listPipeline();
  return (
    <>
      <RenderedProfileMarker />
      <main className="mx-auto max-w-6xl p-4 sm:p-6">
        <h1 className="font-theme-heading text-2xl font-bold tracking-tight text-theme-text">Pipeline</h1>
        <SubNav label="Pipeline views" links={PIPELINE_LINKS} />
        <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-brand-text-dim">
            Every application in conversation, with what happens next. Your own steps come first.
          </p>
          <ImportStatus />
        </div>
        {pipeline.length === 0 ? (
          <p className="mt-6 text-brand-text-dim">
            No active conversations. An application shows up here when it reaches a screen or interview, or when a round is added to it.
          </p>
        ) : (
          <div className="mt-6 sm:overflow-x-auto">
            <table className="w-full text-left text-sm max-sm:block">
              <thead className="max-sm:sr-only">
                <tr className="border-b border-brand-border">
                  <th scope="col" className="p-2">Application</th>
                  <th scope="col" className="p-2">Stage</th>
                  <th scope="col" className="p-2">Next step</th>
                  <th scope="col" className="p-2">Date</th>
                  <th scope="col" className="p-2">Rounds &amp; cheatsheets</th>
                </tr>
              </thead>
              <tbody className="max-sm:flex max-sm:flex-col max-sm:gap-3">
                {pipeline.map((entry) => (
                  <tr id={`application-${entry.gigKey}`} key={entry.gigKey} className="border-b border-brand-border align-top max-sm:grid max-sm:grid-cols-[auto_1fr] max-sm:gap-x-3 max-sm:gap-y-1.5 max-sm:rounded-lg max-sm:border max-sm:bg-theme-surface max-sm:p-3">
                    <th scope="row" className="p-2 font-normal max-sm:col-span-2 max-sm:p-0 max-sm:pb-1">
                      <Link className="font-semibold text-brand-accent hover:underline" href={`/gigs/${encodeURIComponent(entry.gigKey)}/interview`}>
                        {entry.title}
                      </Link>
                      {entry.company && <p className="text-brand-text-dim">{entry.company}</p>}
                    </th>
                    <td className="p-2 max-sm:contents"><span className="sm:hidden text-xs text-brand-text-dim">Stage</span><span>{STAGE_LABEL[entry.stage] ?? entry.stage}</span></td>
                    <td className="p-2 max-sm:contents"><span className="sm:hidden text-xs text-brand-text-dim">Next</span><div><NextStep entry={entry} /></div></td>
                    <td className="p-2 whitespace-nowrap max-sm:contents"><span className="sm:hidden text-xs text-brand-text-dim">Date</span><span><StepDate step={entry.nextStep} /></span></td>
                    <td className="p-2 max-sm:contents">
                      <span className="sm:hidden text-xs text-brand-text-dim">Rounds</span>
                      {entry.rounds.length === 0 ? <span>None on file</span> : (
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
    </>
  );
}
