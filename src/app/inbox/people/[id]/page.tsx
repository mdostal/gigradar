import Link from "next/link";
import { notFound } from "next/navigation";
import { getPerson } from "@/lib/store/people";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

export const dynamic = "force-dynamic";

export default async function PersonPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const person = /^\d+$/.test(id) && getPerson(Number(id));
  if (!person) notFound();
  return (
    <>
      <RenderedProfileMarker />
      <main className="mx-auto max-w-3xl space-y-4 p-6 text-theme-text">
        <Link className="underline" href="/inbox">Inbox</Link>
        <h1 className="text-2xl font-bold">{person.name}</h1>
        <p>{[person.role, person.company?.name].filter(Boolean).join(" · ")}</p>
        <ul>{person.handles.map(({ channel, handle }) =>
          <li key={channel + handle}>{channel} · {handle}</li>)}</ul>
        {person.lastContact && <p>Last contact {person.lastContact}</p>}
      </main>
    </>
  );
}
