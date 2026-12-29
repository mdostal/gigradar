import { KNOWN_APPLY_PLATFORMS, platformForUrl } from "../apply/platform-url.js";
import { getPlatform, platformForSource, platformForTracker, resolveBoardId, type PlatformAliases } from "./platforms.js";

// Where an application was found and where it was sent (PANT-3110, #510).
// `applications.channel` is free text ("linkedin-feed", "tracker:<id>",
// "applied-<x>", "a>b", "a/b", hosts, case variants), so this reads it once,
// at record time or in the backfill, into fixed vocabularies:
// `discoveryBoard` is a PlatformDescriptor id (or `unknown`) and
// `applyPlatforms` are platformForUrl() ids, entry hop first. Pure: it reads
// the platform registry and nothing else. The channel itself is never changed.

export const TAGS_PROVENANCES = ["recorded", "backfill-channel", "backfill-url", "backfill-source", "unknown"] as const;
export type TagsProvenance = (typeof TAGS_PROVENANCES)[number];

export interface ApplicationTags {
  /** A PlatformDescriptor id, or `unknown`. */
  discoveryBoard: string;
  /** platformForUrl() ids, entry hop first. Empty when nothing says. */
  applyPlatforms: string[];
  /** What the tags were read from; `recorded` is set by the write path, never here. */
  provenance: Exclude<TagsProvenance, "recorded">;
}

/** What derivation reads of an application row. */
export interface TagSourceRow {
  channel: string;
  atsUrl?: string | null;
  boardUrl?: string | null;
}

/** What derivation reads of the application's gig, when there is one. */
export interface TagSourceGig {
  url?: string | null;
  sourceId?: string | null;
}

/** Channels that say how the row got here, not which platform. */
const GENERIC_CHANNELS = new Set(["", "manual", "browser", "unknown", "import", "email-alerts", "mail", "email", "gmail-digest", "direct"]);

/** A channel token as an apply-platform id: hosts go through platformForUrl(). */
function applyId(token: string): string {
  return token.includes(".") ? platformForUrl(token.includes("://") ? token : `https://${token}`) : token;
}

/** True when a token names a way of applying rather than only a board. */
const isApplyToken = (token: string) => token.includes(".") || KNOWN_APPLY_PLATFORMS.has(token);

function fromChannel(channel: string, aliases?: PlatformAliases): { discovery?: string; apply: string[] } {
  const text = channel.trim().toLowerCase();
  if (GENERIC_CHANNELS.has(text)) return { apply: [] };
  const tracker = /^tracker:(.+)$/.exec(text);
  if (tracker) {
    const id = platformForTracker(tracker[1]!.trim()).id;
    return { discovery: getPlatform(id) ? id : resolveBoardId(id, aliases), apply: [] };
  }
  const applied = /^applied-(.+)$/.exec(text);
  if (applied) return { apply: [applyId(applied[1]!.trim())] };
  // A URL is one hop; otherwise `a>b` and `a/b` are hops in the order taken.
  const hops = (text.includes("://") ? [text] : text.split(/[>/]/))
    .map((hop) => hop.trim())
    .filter((hop) => !GENERIC_CHANNELS.has(hop));
  if (hops.length === 0) return { apply: [] };
  const discovery = resolveBoardId(hops[0]!, aliases);
  // The first hop is the board it was found on; it is also an apply hop only
  // when it names a way of applying (Indeed Apply, LinkedIn Easy Apply, an
  // ATS host). A first hop that names nothing known says nothing.
  const first = isApplyToken(hops[0]!) ? [applyId(hops[0]!)] : [];
  return { discovery, apply: [...first, ...hops.slice(1).map(applyId)] };
}

/**
 * The tags `row` carries: the channel first, then the ATS or gig URL for
 * the apply hop and the board URL or gig URL for the board, then the gig's
 * source for the board. Never throws; what nothing says is `unknown` / [].
 */
export function deriveApplicationTags(
  row: TagSourceRow,
  gig?: TagSourceGig | null,
  opts: { aliases?: PlatformAliases } = {},
): ApplicationTags {
  const channel = fromChannel(row.channel ?? "", opts.aliases);
  let provenance: ApplicationTags["provenance"] = channel.discovery || channel.apply.length ? "backfill-channel" : "unknown";
  const evidence = (found: boolean, kind: ApplicationTags["provenance"]) => {
    if (found && provenance === "unknown") provenance = kind;
  };

  let applyPlatforms = [...new Set(channel.apply.filter((p) => p && p !== "unknown"))];
  if (applyPlatforms.length === 0) {
    const url = row.atsUrl || gig?.url;
    const platform = url ? platformForUrl(url) : "unknown";
    if (platform !== "unknown") applyPlatforms = [platform];
    evidence(applyPlatforms.length > 0, "backfill-url");
  }

  let discoveryBoard = channel.discovery;
  if (!discoveryBoard) {
    discoveryBoard = [row.boardUrl, gig?.url].map((url) => (url ? resolveBoardId(url, opts.aliases) : undefined)).find(Boolean);
    evidence(discoveryBoard !== undefined, "backfill-url");
  }
  if (!discoveryBoard && gig?.sourceId) {
    const source = gig.sourceId.trim().toLowerCase();
    const platform = platformForSource(source).id;
    discoveryBoard = getPlatform(platform) ? platform : resolveBoardId(source, opts.aliases);
    evidence(discoveryBoard !== undefined, "backfill-source");
  }
  return { discoveryBoard: discoveryBoard ?? "unknown", applyPlatforms, provenance };
}
