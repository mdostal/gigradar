import { getRecordingAdapterStatuses, type RecordingItem } from "@/lib/recordings/adapters";
import { listEpisodes } from "@/lib/store/episodes";
import { getEvaluation } from "@/lib/store/interview-evaluations";
import { listInterviewRounds } from "@/lib/store/interview-rounds";
import { RecordingsInbox } from "./recordings-inbox";
import { readProfile } from "@/lib/profile-ingestion/profile-store";
import type { ProfileNode } from "@/lib/profile-ingestion/tree";

export const dynamic = "force-dynamic";

function ProfileBranch({ node }: { node: ProfileNode }) {
  return (
    <li className="my-2">
      <details>
        <summary className="cursor-pointer">
          {node.name} <span className="text-sm opacity-75">({node.kind})</span>
        </summary>
        <div className="border-l pl-4">
          {node.overrides?.map(({ topic, statement }) => (
            <p key={topic} className="text-sm font-medium">Your rule: {statement}</p>
          ))}
          {node.dates.length > 1 && <p>Multiple reported date ranges</p>}
          {node.dates.map(({ start, end, evidence, override }, index) => (
            <p key={index}>
              {start ?? "Unknown start"} – {end ?? "Unknown end"} ({override ? "your rule" : `${evidence.length} sources`})
            </p>
          ))}
          {node.supersededDates?.map(({ start, end, evidence }, index) => (
            <p key={index} className="text-sm line-through opacity-75">
              {start ?? "Unknown start"} – {end ?? "Unknown end"} ({evidence.length} sources, replaced by your rule)
            </p>
          ))}
          <ul>
            {node.evidence.map(({ source, offset, passage }, index) => (
              <li key={index} className="my-2">
                <p className="break-all text-sm">{source} · offset {offset}</p>
                <blockquote className="whitespace-pre-wrap">{passage}</blockquote>
              </li>
            ))}
          </ul>
          <ul>{node.children.map((child) => <ProfileBranch key={`${child.kind}:${child.name}`} node={child} />)}</ul>
        </div>
      </details>
    </li>
  );
}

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
  const branches = snapshot ? [...snapshot.tree.people, ...snapshot.tree.employers, ...snapshot.tree.other] : [];
  return (
    <main className="mx-auto max-w-4xl p-6">
      <h1 className="text-2xl font-semibold">Career profile</h1>
      <p className="my-2">
        <a href="/profile/interview" className="underline">
          Deepen it with a career interview
        </a>
        {" · "}
        <a href="/profile/review" className="underline">
          Review what episodes added
        </a>
        {" · "}
        <a href="/profile/growth" className="underline">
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
      <ul>{branches.map((node) => <ProfileBranch key={`${node.kind}:${node.name}`} node={node} />)}</ul>
    </main>
  );
}
