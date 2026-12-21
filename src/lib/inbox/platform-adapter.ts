import type { Page } from "playwright";
import type { StorageState } from "../auth/browser-session.js";
import type { PlatformInvite, UnifiedInboxThread } from "../types.js";

// The plugin contract for reading one platform's inbox (PANT-3193, #601),
// next to `Source` and `StatusTracker`. An adapter knows one portal: where
// its messages and invites live and how to read them into the unified shape.
// Storing, deduping against notification email and triage are the unified
// inbox store's job (src/lib/store/unified-inbox.ts), never the adapter's.
//
// READ-ONLY BY CONTRACT. An adapter only reads. It never sends a message,
// clicks a submit/accept/decline/apply button, marks anything read on the
// platform's side, or edits a profile. Replies are drafted elsewhere and sent
// only after the owner approves them. The contract has exactly one method,
// and `registerPlatformInboxAdapter()` refuses an adapter that carries any
// other function, so a write path cannot be slipped in beside `fetchInbox`.

/** Whether the session the adapter read with was still signed in. */
export type PlatformInboxAuthState = "ok" | "expired" | "challenge";

/**
 * What an adapter reads with: a page the caller already opened inside the
 * platform's allowed origins, or the storageState to open one with. The
 * session is the caller's; the adapter must not copy any cookie, token or
 * storage value into its result.
 */
export type PlatformInboxContext = {
  accountId?: string;
  /** Owner-facing integration (T3 preview or visible Chrome). */
  onHandoff?: (request: InboxHandoff) => Promise<void>;
} & (
  | { page: Page; storageState?: never; cursor?: string }
  | { storageState: StorageState; page?: never; cursor?: string });

export interface InboxHandoff {
  platformId: string;
  url: string;
  browser: "real-chrome" | "t3-preview";
  reason: "unsupported" | "layout" | "real-chrome-required";
}

/** One read of a platform's inbox. Threads and invites are the platform's own, unfiltered. */
export interface PlatformInboxResult {
  /** Threads, each with the messages this read saw. `source` must equal the adapter's `platformId`. */
  /** Incomplete read. Surface this to the owner even when no rows were found. */
  handoff?: InboxHandoff;
  threads: UnifiedInboxThread[];
  invites: PlatformInvite[];
  /** Opaque position to resume from on the next read (a page number or the platform's own paging id). Never a token. */
  nextCursor?: string;
  authState: PlatformInboxAuthState;
}

export interface PlatformInboxAdapter {
  /** The `PlatformDescriptor.id` this adapter reads. */
  readonly platformId: string;
  fetchInbox(ctx: PlatformInboxContext): Promise<PlatformInboxResult>;
}

/** The only keys an adapter object may carry. Anything callable besides `fetchInbox` is refused. */
const ALLOWED_KEYS = new Set(["platformId", "fetchInbox", "label"]);

/**
 * Throws unless `adapter` is a read-only inbox adapter: a non-empty
 * `platformId`, a `fetchInbox` function, and no other method (own or
 * inherited from a class).
 */
export function assertReadOnlyInboxAdapter(adapter: PlatformInboxAdapter): void {
  if (typeof adapter.platformId !== "string" || adapter.platformId.trim() === "") {
    throw new Error("platform inbox adapter: platformId is required");
  }
  if (typeof adapter.fetchInbox !== "function") {
    throw new Error(`platform inbox adapter ${adapter.platformId}: fetchInbox is required`);
  }
  const keys = new Set<string>();
  for (let proto: object | null = adapter; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const key of Object.getOwnPropertyNames(proto)) if (key !== "constructor") keys.add(key);
  }
  const extra = [...keys].filter((key) => !ALLOWED_KEYS.has(key) &&
    typeof (adapter as unknown as Record<string, unknown>)[key] === "function");
  if (extra.length > 0) {
    throw new Error(
      `platform inbox adapter ${adapter.platformId} is read-only by contract; it may not carry ${extra.sort().join(", ")}`,
    );
  }
}

const adapters = new Map<string, PlatformInboxAdapter>();

/** Registers an inbox adapter (built in, or from the user layer). The last registration for a platform wins. */
export function registerPlatformInboxAdapter(adapter: PlatformInboxAdapter): void {
  assertReadOnlyInboxAdapter(adapter);
  adapters.set(adapter.platformId, adapter);
}

export function getPlatformInboxAdapter(platformId: string): PlatformInboxAdapter | undefined {
  return adapters.get(platformId);
}

export function listPlatformInboxAdapters(): PlatformInboxAdapter[] {
  return [...adapters.values()];
}

export function resetPlatformInboxAdaptersForTests(): void {
  adapters.clear();
}
