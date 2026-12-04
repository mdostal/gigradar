import Link from "next/link";
import { listConsentLog } from "@/lib/store/consent-log";

export const dynamic = "force-dynamic";

const pageSize = 50;
const dateTime = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

export default async function ConsentsPage({ searchParams }: {
  searchParams: Promise<{ before?: string | string[] }>;
}) {
  const { before } = await searchParams;
  const cursor = typeof before === "string" && /^\d+$/.test(before) ? Number(before) : 0;
  const beforeId = Number.isSafeInteger(cursor) && cursor > 0 ? cursor : undefined;
  const entries = listConsentLog({ beforeId, limit: pageSize + 1 });
  const page = entries.slice(0, pageSize);

  return (
    <main className="mx-auto max-w-6xl p-6">
      <Link className="text-brand-accent hover:underline" href="/applied">Back to Applied</Link>
      <h1 className="mt-2 text-2xl font-bold tracking-tight">Consent log</h1>
      {page.length === 0 && <p className="mt-3 text-brand-text-dim">No consent decisions recorded on this page.</p>}
      <ul className="mt-4 space-y-3">
        {page.map((entry) => (
          <li key={entry.id} className="rounded-lg border border-brand-border p-4">
            <p className="whitespace-pre-wrap break-words font-medium">{entry.text}</p>
            <dl className="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
              <dt>Decision</dt><dd>{entry.decision === "given" ? "Given" : "Declined"}</dd>
              <dt>Source</dt><dd>{entry.source === "saved-answer" ? "Saved answer" : "Engine rule"}</dd>
              <dt>Gig</dt><dd className="break-words">{entry.gigKey}</dd>
              <dt>Channel</dt><dd>{entry.channel}</dd>
              <dt>Recorded</dt><dd><time dateTime={entry.recordedAt}>{dateTime.format(new Date(entry.recordedAt))} UTC</time></dd>
            </dl>
          </li>
        ))}
      </ul>
      <nav aria-label="Consent log pages" className="mt-4 flex gap-4">
        {beforeId && <Link className="text-brand-accent hover:underline" href="/applied/consents">Newest decisions</Link>}
        {entries.length > pageSize && (
          <Link className="text-brand-accent hover:underline" href={`/applied/consents?before=${page.at(-1)!.id}`}>Older decisions</Link>
        )}
      </nav>
    </main>
  );
}
