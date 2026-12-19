import { getGig, listDrafts } from "@/lib/store";
import { DraftEditor } from "./draft-editor";

export const dynamic = "force-dynamic";

export default function DraftsPage() {
  const drafts = listDrafts({ status: "draft" });
  return (
    <main className="mx-auto max-w-3xl space-y-4 p-4">
      <h1 className="text-2xl font-bold">Drafts</h1>
      <p>Save edits before approving. Approval may send immediately under your submit policy.</p>
      {!drafts.length && <p>No drafts awaiting review.</p>}
      {drafts.map(({ gigKey, content }) => (
        <section key={gigKey} className="space-y-3 break-words rounded-lg border border-theme-surface-border p-4">
          <h2 className="text-lg font-semibold">{getGig(gigKey)?.title ?? gigKey}</h2>
          {content.warnings?.map(warning => <p key={warning}>{warning}</p>)}
          <DraftEditor gigKey={gigKey} coverText={content.coverText} answers={content.answers} />
        </section>
      ))}
    </main>
  );
}
