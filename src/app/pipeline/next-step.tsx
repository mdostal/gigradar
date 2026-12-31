import Link from "next/link";
import type { PipelineEntry } from "@/lib/apply/interview-rounds";
import { interviewNotesHref, roundActionLink } from "@/lib/apply/interview-notes-links";

export const STAGE_LABEL: Partial<Record<PipelineEntry["stage"], string>> = {
  applied: "Applied", viewed: "Viewed", assessment: "Assessment", screen: "Screen", interview: "Interview", offer: "Offer", ghosted: "No reply",
};

export function NextStep({ entry }: { entry: PipelineEntry }) {
  const round = entry.rounds.find(({ id }) => id === entry.nextStep.roundId);
  const link = roundActionLink(round?.link ?? null);
  const workspace = `/gigs/${encodeURIComponent(entry.gigKey)}/interview`;
  return (
    <>
      <p>{entry.nextStep.label}</p>
      {entry.agreedNext && (
        <p className="text-sm">
          Agreed on the call{entry.agreedNext.by === "them" ? " (they do this)" : ""}: {entry.agreedNext.text}
          {entry.agreedNext.dueAt && ` by ${entry.agreedNext.dueAt.slice(0, 10)}`}
          {entry.agreedNext.sourceUrl && <> <a href={entry.agreedNext.sourceUrl} target="_blank" rel="noreferrer" className="underline">Source</a></>}
        </p>
      )}
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 [&_a]:inline-block [&_a]:py-1 pointer-fine:[&_a]:py-0">
        {link && <a href={link} target="_blank" rel="noreferrer" className="underline">Open scheduled step</a>}
        {round
          ? <Link href={interviewNotesHref(entry.gigKey, round.id)} className="underline">Notes sheet</Link>
          : <Link href={workspace} className="underline">Open workspace</Link>}
        {!round?.prep && <span className="text-theme-warn-fg">▲ Prep missing</span>}
      </div>
    </>
  );
}
