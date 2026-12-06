// Replaces the in-app contextual chat (PANT-1559): a row's small link opens
// a prefilled T3 Code draft about that gig, draft or source. Nothing is sent
// until the user sends it from T3.
import { t3PromptFor, t3PromptLink, type T3PromptSubject } from "@/lib/t3/prompt-link";

export function OpenInT3Link({ kind, itemKey, label }: { kind: T3PromptSubject["kind"]; itemKey: string; label: string }) {
  return (
    <a
      href={t3PromptLink(t3PromptFor({ kind, key: itemKey, label }))}
      target="_blank"
      rel="noopener noreferrer"
      title={`Open ${label} in T3`}
      aria-label={`Open ${label} in T3`}
      className="rounded-md border border-theme-surface-border px-1.5 py-1 text-xs text-theme-text-dim opacity-0 transition-opacity hover:bg-theme-surface-raised hover:text-theme-text group-hover:opacity-100 focus-visible:opacity-100"
    >
      T3
    </a>
  );
}
