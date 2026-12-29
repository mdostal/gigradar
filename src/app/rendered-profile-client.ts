// Search profiles (#660), in the browser: which profile the page on screen
// was rendered for. Every page renders a RenderedProfileMarker, which sets
// it here on each navigation and refresh (layouts are not re-rendered on a
// link click, so the header switcher cannot be the source). Requests this
// tab sends to its own server carry it as RENDERED_PROFILE_HEADER, so
// server actions run for the profile the page shows (profile-binding.ts).

// The same name as RENDERED_PROFILE_HEADER in profile-binding.ts, a server
// module this browser code cannot import.
const RENDERED_PROFILE_HEADER = "x-gigradar-profile";

let renderedProfileId: string | null = null;
let fetchWrapped = false;
const listeners = new Set<() => void>();

function wrapFetch(): void {
  if (fetchWrapped || typeof window === "undefined") return;
  fetchWrapped = true;
  const original = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (!renderedProfileId) return original(input, init);
    try {
      const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
      if (url.origin !== window.location.origin) return original(input, init);
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.set(RENDERED_PROFILE_HEADER, renderedProfileId);
      return original(input, { ...init, headers });
    } catch {
      return original(input, init);
    }
  };
}

export function setRenderedProfile(id: string | null): void {
  wrapFetch();
  if (renderedProfileId === id) return;
  renderedProfileId = id;
  for (const listener of listeners) listener();
}

export function getRenderedProfile(): string | null {
  return renderedProfileId;
}

export function subscribeRenderedProfile(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
