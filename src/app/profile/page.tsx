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
          {node.dates.length > 1 && <p>Multiple reported date ranges</p>}
          {node.dates.map(({ start, end, evidence }, index) => (
            <p key={index}>{start ?? "Unknown start"} – {end ?? "Unknown end"} ({evidence.length} sources)</p>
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
  const snapshot = await readProfile();
  const branches = snapshot ? [...snapshot.tree.people, ...snapshot.tree.employers, ...snapshot.tree.other] : [];
  return (
    <main className="mx-auto max-w-4xl p-6">
      <h1 className="text-2xl font-semibold">Career profile</h1>
      {!snapshot && <p>Import career documents with <code>npm run profile:ingest -- /path/to/corpus</code>.</p>}
      {!!snapshot?.failures.length && (
        <details className="my-4">
          <summary>{snapshot.failures.length} documents could not be imported</summary>
          <ul>{snapshot.failures.map(({ source, stage }, index) => <li key={index}>{source} ({stage})</li>)}</ul>
        </details>
      )}
      <ul>{branches.map((node) => <ProfileBranch key={`${node.kind}:${node.name}`} node={node} />)}</ul>
    </main>
  );
}
