import Link from "next/link";
import type { ReactNode } from "react";
import type { StoredInboxThread } from "@/lib/store/unified-inbox";
import type { UnifiedInboxCategory } from "@/lib/types";

const categories: Record<UnifiedInboxCategory, string> = {
  "interview-scheduling": "Interview",
  "direct-message": "Direct message",
  "project-invite": "Project invite",
  "board-listing": "Listing",
  "status-update": "Status update",
  fyi: "FYI",
};
const statuses = {
  unread: "Unread", "needs-action": "Needs action", waiting: "Waiting", snoozed: "Snoozed", done: "Done",
};
const rank: Record<UnifiedInboxCategory, number> = {
  "interview-scheduling": 0, "direct-message": 1, "project-invite": 2,
  "board-listing": 3, "status-update": 4, fyi: 4,
};

type Filters = Partial<Record<"source" | "category" | "status", string>>;

function Pills({ field, options, filters }: {
  field: keyof Filters;
  options: Record<string, string>;
  filters: Filters;
}) {
  return (
    <nav aria-label={field} className="flex flex-wrap items-center gap-2 text-sm">
      <span className="w-20 text-brand-text-dim capitalize">{field}</span>
      {[["", "All"], ...Object.entries(options)].map(([value, label]) => {
        const params = new URLSearchParams(filters);
        if (value) params.set(field, value);
        else params.delete(field);
        const active = (filters[field] || "") === value;
        return (
          <Link key={value} scroll={false} prefetch={false} href={`/inbox?${params}`}
            aria-current={active ? "true" : undefined}
            className={`rounded-full border px-3 py-1 hover:border-brand-accent ${active
              ? "border-brand-accent text-brand-accent font-semibold" : "border-brand-border"}`}>
            {label}
          </Link>
        );
      })}
    </nav>
  );
}

export function Queue({ threads, filters, now, context }: {
  threads: StoredInboxThread[];
  filters: Filters;
  now: number;
  context: (thread: StoredInboxThread) => ReactNode;
}) {
  const sources = Object.fromEntries(["email", ...threads.map(t => t.source)].map(s => [s, s === "email" ? "Email" : s]));
  // Preserve the store's urgency and recency order within each band.
  const visible = threads.filter(t =>
    (!filters.source || t.source === filters.source) &&
    (!filters.category || t.category === filters.category) &&
    (!filters.status || (filters.status === "unread" ? t.unread : t.triage === filters.status))
  ).sort((a, b) => rank[a.category] - rank[b.category]);

  return (
    <main className="mx-auto max-w-5xl space-y-5 p-4 sm:p-6 text-theme-text">
      <h1 className="font-theme-heading text-2xl font-bold">Inbox</h1>
      <div className="space-y-2">
        <Pills field="source" options={sources} filters={filters} />
        <Pills field="category" options={categories} filters={filters} />
        <Pills field="status" options={statuses} filters={filters} />
      </div>
      <p className="text-sm text-brand-text-dim">{visible.length} of {threads.length} threads · Highest priority first</p>
      {!visible.length && (threads.length
        ? <Link className="underline" href="/inbox">No matches. Clear filters</Link>
        : <p>No messages yet.</p>)}
      <ol className="space-y-3">
        {visible.map(t => {
          const latest = t.messages.at(-1);
          const overdue = (t.category === "direct-message" || t.category === "interview-scheduling") &&
            t.triage === "needs-action" && latest?.direction === "inbound" &&
            now - Date.parse(latest.sentAt) > 86400000;
          return (
            <li key={t.id} className={`space-y-2 rounded-lg border bg-theme-surface p-4 text-sm [overflow-wrap:anywhere] ${overdue ? "border-amber-500" : "border-brand-border"}`}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <strong>{categories[t.category]}</strong>
                {t.unread && <span className="text-brand-accent">Unread</span>}
                <span>{statuses[t.triage]}</span>
                {overdue && <strong className="text-theme-warn-fg">Unanswered over 24h</strong>}
                <time className="sm:ml-auto text-brand-text-dim" dateTime={t.lastMessageAt}>
                  {t.lastMessageAt.slice(0, 16).replace("T", " ")} UTC
                </time>
              </div>
              <h2 className="text-base font-semibold">{t.sender}{t.subject && ` · ${t.subject}`}</h2>
              {latest?.excerpt && <p className="text-brand-text-dim">{latest.excerpt}</p>}
              {context(t)}
            </li>
          );
        })}
      </ol>
    </main>
  );
}
