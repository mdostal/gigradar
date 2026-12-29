import Link from "next/link";
import { redirect } from "next/navigation";
import { saveInboxDraft } from "@/lib/store/inbox-actions";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

export function Reply({ id, saved, destination }: { id: number; saved?: string; destination?: string }) {
  async function draft(form: FormData) {
    "use server";
    enterProfile(await renderedProfile());
    const body = String(form.get("body") ?? "").trim();
    try {
      saveInboxDraft(id, body);
    } catch {
      redirect(`/inbox?draftError=${id}#reply-${id}`);
    }
    redirect(`/inbox-replies/${id}`);
  }

  return (
    <div className="space-y-2" id={`reply-${id}`}>
      <div className="flex flex-wrap gap-4">
        {destination
          ? <a className="underline" href={destination} target="_blank" rel="noopener noreferrer">Open thread</a>
          : <span>No verified link. Open manually in your account.</span>}
        {saved && <Link className="underline" href={`/inbox-replies/${id}`}>Review draft</Link>}
      </div>
      <details>
        <summary className="cursor-pointer font-semibold text-brand-accent">{saved ? "Edit draft" : "Draft reply"}</summary>
        <form action={draft} className="mt-2 space-y-2">
          <textarea name="body" aria-label="Reply text" required maxLength={20000} rows={4}
            defaultValue={saved} className="w-full rounded border border-brand-border bg-transparent p-3" />
          <button className="rounded border border-brand-accent px-3 py-2">Save for review</button>
          <p>Only you can paste and send the reply.</p>
        </form>
      </details>
    </div>
  );
}
