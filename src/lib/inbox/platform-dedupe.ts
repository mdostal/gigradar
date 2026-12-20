// Email-vs-portal dedupe for the unified inbox (PANT-3193, #601). Most
// portals mail a notification when a message, invite or status change lands
// on the platform. The portal item is the thread; its notification email is
// linked to it and never shown as a second item. Pure: no store, no clock.

/** A mail the owner received, as much of it as the rule reads. */
export interface NotificationEmail {
  id: string;
  /** The From header as written ("Example Board <notify@mail.example.test>"). */
  sender: string;
  subject: string;
  /** Milliseconds since the epoch. */
  receivedAt: number;
  /** The http(s) links in the mail's own text. */
  links: readonly string[];
}

/** A platform thread the mail might be the notification of. */
export interface PlatformThreadRef {
  /** The store's key for the thread; returned on a match. */
  key: string;
  platformId: string;
  externalThreadId: string;
  deepLink: string;
  subject?: string;
  /** Who the thread is with ("Jordan Example"). */
  sender: string;
  /** When each of the thread's messages arrived (ms since the epoch). */
  messageTimes: readonly number[];
}

export type NotificationMatch = "deep-link" | "subject-sender";

export interface NotificationDedupeOptions {
  /** Mail and web domains per platform id. A thread's own deep-link host always counts too. */
  platformDomains?: Readonly<Record<string, readonly string[]>>;
  /** How far apart the mail and a thread message may be for a subject/sender match. Default 48 hours. */
  windowMs?: number;
}

export const DEFAULT_NOTIFICATION_WINDOW_MS = 48 * 60 * 60 * 1000;

/** The registrable part of a host: `mail.app.example.test` -> `example.test`, `x.example.co.uk` -> `example.co.uk`. */
export function baseDomain(host: string): string {
  const labels = host.toLowerCase().replace(/\.$/, "").split(".");
  if (labels.length <= 2) return labels.join(".");
  const [second, last] = labels.slice(-2) as [string, string];
  const take = last.length === 2 && second.length <= 3 ? 3 : 2;
  return labels.slice(-take).join(".");
}

function hostOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

function onDomain(host: string, domains: ReadonlySet<string>): boolean {
  for (const domain of domains) if (host === domain || host.endsWith(`.${domain}`)) return true;
  return false;
}

function senderAddress(sender: string): string {
  return sender.trim().match(/<([^<>]+)>$/)?.[1] ?? sender.trim();
}

function senderDisplayName(sender: string): string {
  return sender.trim().match(/^"?([^"<]*?)"?\s*<[^<>]+>$/)?.[1]?.trim() ?? "";
}

function domainsFor(thread: PlatformThreadRef, options: NotificationDedupeOptions): Set<string> {
  const domains = new Set((options.platformDomains?.[thread.platformId] ?? []).map((domain) => domain.toLowerCase()));
  const host = hostOf(thread.deepLink);
  if (host) domains.add(baseDomain(host));
  return domains;
}

/**
 * Every URL a link stands for: the link itself and any http(s) URL carried
 * in its query string (click-tracking redirects wrap the real address).
 */
function unwrapLinks(link: string, depth = 0): URL[] {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return [];
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return [];
  const out = [url];
  if (depth < 2) {
    for (const value of url.searchParams.values()) {
      if (/^https?:\/\//i.test(value)) out.push(...unwrapLinks(value, depth + 1));
    }
  }
  return out;
}

function samePage(a: URL, b: URL): boolean {
  const path = (url: URL) => url.pathname.replace(/\/+$/, "").toLowerCase();
  return a.hostname.replace(/^www\./, "") === b.hostname.replace(/^www\./, "") && path(a) === path(b) && path(a) !== "";
}

/** The link opens this thread: the thread's own page, or a platform page naming its id. */
function linksToThread(links: readonly string[], thread: PlatformThreadRef, domains: ReadonlySet<string>): boolean {
  let deep: URL | undefined;
  try {
    deep = new URL(thread.deepLink);
  } catch {
    deep = undefined;
  }
  const id = thread.externalThreadId.toLowerCase();
  // A very short id ("12") appears in too many unrelated links to identify a thread.
  const idUsable = id.length >= 4;
  for (const link of links) {
    for (const url of unwrapLinks(link)) {
      if (!onDomain(url.hostname.toLowerCase(), domains)) continue;
      if (deep && samePage(url, deep)) return true;
      if (!idUsable) continue;
      const segments = url.pathname.toLowerCase().split("/").map(safeDecode);
      if (segments.includes(id)) return true;
      for (const value of url.searchParams.values()) if (value.toLowerCase() === id) return true;
    }
  }
  return false;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function words(value: string): string {
  return ` ${value.toLowerCase().replace(/^(?:(?:re|fw|fwd):\s*)+/i, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
}

function mentions(haystack: string, needle: string | undefined, minLength: number): boolean {
  if (!needle) return false;
  const n = words(needle);
  return n.trim().length >= minLength && words(haystack).includes(n);
}

/**
 * Which platform thread a mail is the notification of, and how that was
 * decided. First by a link in the mail that opens the thread (its deep link,
 * or a platform page naming the thread id, also behind a click-tracking
 * redirect). Otherwise by platform + subject + sender: the mail comes from
 * the platform's domain, within the window of one of the thread's messages,
 * and names the thread's subject or the person the thread is with.
 * Undefined when nothing matches, or when more than one thread does (two
 * items is better than a wrong link).
 */
export function matchNotificationEmail(
  email: NotificationEmail,
  threads: readonly PlatformThreadRef[],
  options: NotificationDedupeOptions = {},
): { threadKey: string; match: NotificationMatch } | undefined {
  const withDomains = threads.map((thread) => ({ thread, domains: domainsFor(thread, options) }));

  const byLink = withDomains.filter(({ thread, domains }) => linksToThread(email.links, thread, domains));
  if (byLink.length === 1) return { threadKey: byLink[0]!.thread.key, match: "deep-link" };
  if (byLink.length > 1) return undefined;

  // The store may know only the sender's domain ("mail.example.test").
  const address = senderAddress(email.sender);
  const domain = (address.includes("@") ? address.match(/@([^@\s>]+)$/)?.[1] : /^[a-z\d-]+(?:\.[a-z\d-]+)+$/i.test(address) ? address : undefined)?.toLowerCase();
  if (!domain) return undefined;
  const windowMs = options.windowMs ?? DEFAULT_NOTIFICATION_WINDOW_MS;
  const named = `${email.subject}\n${senderDisplayName(email.sender)}`;
  const bySubject = withDomains.filter(({ thread, domains }) =>
    onDomain(domain, domains) &&
    thread.messageTimes.some((time) => Math.abs(time - email.receivedAt) <= windowMs) &&
    (mentions(email.subject, thread.subject, 4) || mentions(named, thread.sender, 3)));
  return bySubject.length === 1 ? { threadKey: bySubject[0]!.thread.key, match: "subject-sender" } : undefined;
}
