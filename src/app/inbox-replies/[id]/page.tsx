import { notFound } from "next/navigation";
import { readInboxDraft, threadDestination } from "@/lib/store/inbox-actions";
import { listUnifiedInbox } from "@/lib/store/unified-inbox";
import { CopyReply } from "./copy-reply";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

export const dynamic = "force-dynamic";

export default async function ReviewReply({ params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  if (!Number.isSafeInteger(id) || id <= 0) notFound();
  const [thread] = listUnifiedInbox({ id });
  const body = readInboxDraft(id);
  if (!thread || !body) notFound();
  const destination = threadDestination(thread);
  return (
    <>
      <RenderedProfileMarker />
      <main className="mx-auto max-w-2xl space-y-4 p-6">
        <h1 className="text-xl font-semibold">Review reply</h1>
        <p>{thread.source} · {thread.sender} · {thread.subject}</p>
        <blockquote className="border-l-2 pl-4">{thread.messages.at(-1)?.excerpt}</blockquote>
        <textarea aria-label="Draft reply" className="w-full rounded border bg-transparent p-3"
          rows={10} readOnly value={body} />
        <p>Check the recipient and message. You choose when to paste and send.</p>
        <CopyReply body={body} destination={destination} />
        {!destination && <p>No verified web link. Find this conversation in your account manually.</p>}
      </main>
    </>
  );
}
