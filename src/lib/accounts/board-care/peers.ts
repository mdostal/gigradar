// Board care peer comparison (#661): how the owner's profile compares with
// similar members the board itself shows. Only counts cross this module:
// a peer's text is reduced to numbers before anything is kept, so no
// wording can be copied into a fix or a report.
import type { ProfileFields } from "../profile-snapshot.js";

export interface PeerMetrics {
  /** Characters in the introduction (summary). */
  introLength?: number;
  roles?: number;
  images?: number;
  testimonials?: number;
  /** Words in the offer. */
  offerWords?: number;
  /** Whether the offer names a price. */
  offerNamesPrice?: boolean;
}

export interface PeerDifference {
  metric: keyof PeerMetrics;
  own: number | boolean | null;
  /** Median of the peers (share of peers for a yes/no metric). */
  peers: number;
  peerCount: number;
  note: string;
}

const words = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;
const PRICE = /[$€£]\s?\d|\d\s?(?:usd|eur|gbp)\b|\bper (?:hour|day|month|project)\b|\/\s?(?:hr|hour|day)\b/i;

/** Numbers only, from fields the board shows for a member (the owner or a peer). */
export function peerMetrics(fields: Partial<ProfileFields> & { offer?: string }): PeerMetrics {
  const m: PeerMetrics = {};
  if (fields.summary !== undefined) m.introLength = fields.summary.trim().length;
  if (fields.employment !== undefined) m.roles = fields.employment.length;
  if (fields.imageCount !== undefined) m.images = fields.imageCount;
  if (fields.testimonialCount !== undefined) m.testimonials = fields.testimonialCount;
  if (fields.offer !== undefined) {
    m.offerWords = words(fields.offer);
    m.offerNamesPrice = PRICE.test(fields.offer);
  }
  return m;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const LABELS: Record<Exclude<keyof PeerMetrics, "offerNamesPrice">, string> = {
  introLength: "introduction length (characters)",
  roles: "roles listed",
  images: "images",
  testimonials: "testimonials",
  offerWords: "offer length (words)",
};

/**
 * Where the owner sits below the peers' median (needs at least `minPeers`
 * peers with the metric). Reported as differences; nothing is proposed.
 */
export function comparePeers(own: PeerMetrics, peers: readonly PeerMetrics[], minPeers = 3): PeerDifference[] {
  const out: PeerDifference[] = [];
  for (const metric of Object.keys(LABELS) as (keyof typeof LABELS)[]) {
    const values = peers.map((p) => p[metric]).filter((v): v is number => typeof v === "number");
    if (values.length < minPeers) continue;
    const mid = median(values);
    const mine = own[metric];
    if (mine !== undefined && mine >= mid) continue;
    out.push({ metric, own: mine ?? null, peers: mid, peerCount: values.length,
      note: `Similar members: median ${mid} ${LABELS[metric]}; yours: ${mine ?? "not read"}.` });
  }
  const priced = peers.map((p) => p.offerNamesPrice).filter((v): v is boolean => typeof v === "boolean");
  if (priced.length >= minPeers && own.offerNamesPrice === false) {
    const share = priced.filter(Boolean).length / priced.length;
    if (share > 0.5) out.push({ metric: "offerNamesPrice", own: false, peers: share, peerCount: priced.length,
      note: `${Math.round(share * 100)}% of similar members name a price in their offer; yours does not.` });
  }
  return out;
}
