import { listAvoidedDraftPhrases } from "@/lib/store/draft-learning";
import { listContent } from "@/lib/store/content";
import { listDrafts } from "@/lib/store";
import { ContentForm } from "./content-form";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

export const dynamic = "force-dynamic";

const field = "block w-full rounded border border-theme-surface-border-strong p-2 text-sm";

export default function ContentPage() {
  const items = listContent();
  const avoidedPhrases = listAvoidedDraftPhrases();
  const usage = new Map<string, number>();
  for (const draft of listDrafts()) {
    const review = draft.content.grounding;
    if (!review) continue;
    for (const id of new Set([...review.evidenceIds, ...review.voiceIds])) {
      usage.set(id, (usage.get(id) ?? 0) + 1);
    }
  }

  return (
    <>
      <RenderedProfileMarker />
      <main className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6">
        <header>
          <h1 className="text-2xl font-bold tracking-tight">Content</h1>
          <p className="mt-2 text-sm text-theme-text-dim">
            Your library stays in your local data directory. At draft time, gigradar sends selected excerpts and style
            statistics to your configured LLM provider. Add only material you want to use in applications.
          </p>
        </header>
        <section aria-label="Add content" className="grid gap-4 md:grid-cols-3">
          <div className="rounded-md border border-theme-surface-border p-4">
            <h2 className="mb-3 font-semibold">Paste writing</h2>
            <ContentForm action="paste" label="Save text">
              <label className="w-full text-sm">Title<input name="title" className={field} maxLength={200} required /></label>
              <label className="w-full text-sm">Text<textarea name="text" rows={4} className={field} required /></label>
            </ContentForm>
          </div>
          <div className="rounded-md border border-theme-surface-border p-4">
            <h2 className="mb-3 font-semibold">Upload a document</h2>
            <ContentForm action="upload" label="Upload">
              <label className="w-full text-sm">File up to 1 MiB
                <input type="file" name="file" className="mt-2 block w-full text-sm" accept=".txt,.md,.csv,.htm,.html,.pdf,.doc,.docx,.odt,.rtf" required />
              </label>
            </ContentForm>
          </div>
          <div className="rounded-md border border-theme-surface-border p-4">
            <h2 className="mb-3 font-semibold">Import a site</h2>
            <ContentForm action="crawl" label="Crawl site">
              <label className="w-full text-sm">Public page or sitemap URL
                <input name="url" type="url" className={field} maxLength={2048} required />
              </label>
            </ContentForm>
          </div>
        </section>
        <ContentForm action="refresh" label="Refresh configured folders and URLs" />
        <section className="space-y-2" aria-labelledby="avoid-phrases">
          <h2 id="avoid-phrases" className="font-semibold">Phrases to avoid</h2>
          <p className="text-sm text-theme-text-dim">Drafts try to avoid three-word phrases you removed from at least two applications.</p>
          {avoidedPhrases.length > 0 ? (
            <ul className="list-disc pl-5 text-sm">
              {avoidedPhrases.map((phrase) => <li key={phrase}>{phrase}</li>)}
            </ul>
          ) : <p className="text-sm text-theme-text-dim">No repeated removals yet.</p>}
        </section>
        <section className="space-y-3" aria-label="Library items">
          {items.length === 0 && <p className="text-sm text-theme-text-dim">Your library is empty.</p>}
          {items.map((item) => (
            <article id={item.id} key={item.id} className="rounded-md border border-theme-surface-border p-4">
              <h2 className="break-words font-semibold">{item.title}</h2>
              <p className="break-words text-sm text-theme-text-dim">{item.kind} · {item.date} · {item.source}</p>
              <p className="mb-3 text-sm text-theme-text-dim">Drafts using this item · {usage.get(item.id) ?? 0}</p>
              <details className="mb-3 text-sm">
                <summary className="cursor-pointer">Preview text</summary>
                <p className="mt-2 whitespace-pre-wrap break-words text-theme-text">{item.text.slice(0, 1500)}{item.text.length > 1500 ? "…" : ""}</p>
              </details>
              <ContentForm action="edit" label="Save controls">
                <input type="hidden" name="id" value={item.id} />
                <label className="text-sm">Role tags (comma-separated)
                  <input name="tags" defaultValue={item.tags.join(", ")} className={field} />
                </label>
                <label className="text-sm">Use for
                  <select name="useFor" defaultValue={item.useFor} className={field}>
                    <option value="both">Voice and evidence</option>
                    <option value="voice">Voice</option>
                    <option value="evidence">Evidence</option>
                  </select>
                </label>
                <label className="text-sm"><input name="enabled" type="checkbox" defaultChecked={item.enabled} /> Enabled</label>
                <label className="text-sm"><input name="neverQuote" type="checkbox" defaultChecked={item.neverQuote} /> Never quote</label>
              </ContentForm>
              <div className="mt-3">
                <ContentForm action="delete" label="Delete item"><input type="hidden" name="id" value={item.id} /></ContentForm>
              </div>
            </article>
          ))}
        </section>
      </main>
    </>
  );
}
