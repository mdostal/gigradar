import { getRecordingAdapterStatuses, type RecordingItem } from "@/lib/recordings/adapters";
import { listEpisodes } from "@/lib/store/episodes";
import { getEvaluation } from "@/lib/store/interview-evaluations";
import { listInterviewRounds } from "@/lib/store/interview-rounds";
import { RecordingsInbox } from "./recordings-inbox";
import { readProfile } from "@/lib/profile-ingestion/profile-store";
import { summarize } from "./branch-data";
import { ProfileTree } from "./profile-tree";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

export const dynamic = "force-dynamic";

export default async function ProfilePage() {
  const recordings = listEpisodes().reverse().flatMap<RecordingItem>(episode => {
    const { source, metadata } = episode;
    if (source !== "manual" && source !== "fathom" && source !== "loom" && source !== "circleback") return [];
    if (source === "manual" && !metadata.transcript && !metadata.ownerAuthored) return [];
    return [{
      id: String(episode.id), provider: source, title: episode.title, recordedAt: episode.occurredAt,
      participants: episode.participants.map(p => p.name),
      durationMinutes: Math.round(Number(metadata.durationSeconds ?? 0) / 60),
      url: typeof metadata.url === "string" && /^https?:\/\//i.test(metadata.url) ? metadata.url : undefined,
    }];
  });
  const rounds = listInterviewRounds().map(r => ({
    id: r.id, label: `#${r.id} · ${r.gigKey} · ${r.type} · ${r.startsAt ?? "Unscheduled"}`,
  }));
  const snapshot = await readProfile();
  const groups = {
    people: snapshot ? snapshot.tree.people.map(summarize) : [],
    employers: snapshot ? snapshot.tree.employers.map(summarize) : [],
    other: snapshot ? snapshot.tree.other.map(summarize) : [],
  };
  return (
    <>
      <RenderedProfileMarker />
      <main className="mx-auto max-w-4xl p-4 sm:p-6">
        <h1 className="font-theme-heading text-2xl font-bold tracking-tight text-theme-text">Career profile</h1>
        <p className="my-2">
          <a href="/profile/interview" className="inline-block py-0.5 underline">
            Deepen it with a career interview
          </a>
          {" · "}
          <a href="/profile/review" className="inline-block py-0.5 underline">
            Review what episodes added
          </a>
          {" · "}
          <a href="/profile/growth" className="inline-block py-0.5 underline">
            Career growth
          </a>
        </p>
        <RecordingsInbox adapters={getRecordingAdapterStatuses()} recordings={recordings} rounds={rounds}
          evaluations={Object.fromEntries(recordings.map(r => [r.id, getEvaluation(Number(r.id))]))} />
        {!snapshot && <p>Import career documents with <code>npm run profile:ingest -- /path/to/corpus</code>.</p>}
        {!!snapshot?.failures.length && (
          <details className="my-4">
            <summary>{snapshot.failures.length} documents could not be imported</summary>
            <ul>{snapshot.failures.map(({ source, stage, reason }, index) => <li key={index}>{source} ({stage}{reason ? `: ${reason}` : ""})</li>)}</ul>
          </details>
        )}
        {!!snapshot?.rules.length && (
          <details className="my-4">
            <summary>{snapshot.rules.length} of your rules applied on top of the documents</summary>
            <ul>
              {snapshot.rules.map(({ topic, statement, matched, problem }) => (
                <li key={topic} className="my-1">
                  {statement}{" "}
                  <span className="text-sm opacity-75">
                    ({problem ? `not applied: ${problem}` : matched ? `changed ${matched}` : "matched nothing in the tree"})
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}
        {snapshot && <ProfileTree groups={groups} />}
      </main>
    </>
  );
}
