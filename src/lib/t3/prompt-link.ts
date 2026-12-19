// "Open in T3" prompt links (PANT-1559, docs/t3-integration.md). The
// back-and-forth with the user lives in a T3 Code thread now, so the local
// pages link out to a prefilled T3 draft instead of running their own chat.
// A prompt link only opens a draft: T3 never sends it on its own
// (t3code docs/user/prompt-links.md). Prompts carry gig keys, titles and
// source ids only, never a secret or a config value.
export const T3_REPO = "mdostal/gigradar";

// T3 caps the prompt parameter at 8,000 characters.
const MAX_PROMPT_LENGTH = 8000;

export function t3PromptLink(prompt: string): string {
  const link = new URL("https://app.t3.codes/new");
  link.searchParams.set("repo", T3_REPO);
  link.searchParams.set("prompt", prompt.slice(0, MAX_PROMPT_LENGTH));
  return link.href;
}

export type T3PromptSubject = { kind: "gig" | "draft" | "source"; key: string; label: string };

export function t3PromptFor({ kind, key, label }: T3PromptSubject): string {
  switch (kind) {
    case "gig":
      return `Use GigRadar: call get_gig for "${key}" (${label}) and explain why it matched or what the gate said, then ask me what to do next.`;
    case "draft":
      return `Use GigRadar: call get_draft for gig "${key}" (${label}), show me the draft and help me review or edit it.`;
    case "source":
      return `Use GigRadar: call get_source_health and list_sources for source "${key}" and tell me how it is doing and what I could change.`;
  }
}
