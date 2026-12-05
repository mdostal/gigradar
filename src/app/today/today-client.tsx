"use client";
import type { listInboxFollowups, listInboxLeads, listInboxOutcomes } from "@/lib/store/inbox-followups";

// gigradar-command-center epic, daily-shortlist-page story. The fast
// daily check-in counterpart to Dashboard's full working view (Signal
// Deck) -- ships the verified, bug-free Daily Shortlist concept's IA
// "as is" per the owner's own words, reusing the SAME real data/actions
// dashboard-client.tsx already uses (never a second, parallel data model).
import { useEffect, useMemo, useState, useTransition, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Fraunces, IBM_Plex_Mono, Libre_Franklin } from "next/font/google";
import type { GigStatus, OutcomeReason, StoredGig } from "@/lib/store";
import type { MatchBand, RankBucketAssignment } from "@/lib/types";
import type { PrepPacketContent } from "@/lib/apply/prep";
import { confirmRankBucketAction, generateDraftAction, generatePrepPacketAction, updateGigStatusAction } from "../actions";
import { canGenerateDraft, draftButtonLabel } from "../dashboard-draft";
import { useOpenExternalLink } from "@/lib/tauri/use-open-external-link";
import { ExternalLinkFeedbackToast } from "@/lib/tauri/external-link-feedback-toast";
import {
  BAND_LABEL,
  distinctSources,
  isWithinSeenWindow,
  passesBandFilter,
  passesRankBucketFilter,
  resolveDisplayBand,
  resolveDisplayRankBucket,
  SEEN_WINDOW_OPTIONS,
  shortProfileLabel,
  type BandFilter,
  type SeenWindow,
} from "../dashboard-filter";
import { ALL_STATUSES, formatDate, formatRate, OUTCOME_LABEL, STATUS_LABEL } from "../dashboard-client";
import { comparePicksRank } from "../dashboard-sort";
import { ContextualChatTrigger } from "../contextual-chat/contextual-chat-trigger";
import { GigDetailPanel } from "../gig-detail-panel";
import styles from "./today.module.css";

/**
 * consistent-gig-detail-access epic, today-page-gig-detail-panel story.
 * Owner's own real complaint from Today's Picks: "where is the link, where
 * is the extension, where is seeing it? a modal, SOMETHING!" -- Today's
 * Picks and Full Roster are two SEPARATE lists (unlike dashboard-client.tsx,
 * which has exactly one `rows` array to page through), so a single
 * `selectedGigKey` isn't enough to know which list Prev/Next should walk --
 * this resolves the gig/index/total the SAME way dashboard-client.tsx's own
 * `selectedIndex`/`selectedGig` derivation does (lines ~1239-1248 there),
 * except parameterized by which list the click came from. Exported as a
 * pure function (this repo's own established convention for testing
 * extracted logic without a React Testing Library/jsdom dependency -- see
 * dashboard-client.test.ts's signalStrength()/resolveProfileMismatchTooltip()
 * header comments) rather than inlined, so the "which list, right position"
 * logic is covered by a real unit test independent of full-tree rendering.
 */
export function resolveGigDetailSelection(
  selectedKey: string | null,
  selectedSource: "picks" | "roster",
  picks: StoredGig[],
  rosterFlat: StoredGig[],
): { gig: StoredGig | null; index: number; total: number; list: StoredGig[] } {
  const list = selectedSource === "picks" ? picks : rosterFlat;
  const index = selectedKey == null ? -1 : list.findIndex((g) => g.key === selectedKey);
  return { gig: index >= 0 ? (list[index] ?? null) : null, index, total: list.length, list };
}

type TierFilterValue = "all" | "green" | "yellow" | "red";

const TIER_CHIPS: { value: TierFilterValue; label: string }[] = [
  { value: "all", label: "All" },
  { value: "green", label: "Strong fit" },
  { value: "yellow", label: "Maybe" },
  { value: "red", label: "Pass" },
];

const TIER_STAMP_CLASS: Record<string, string | undefined> = {
  green: styles.stampGreen,
  yellow: styles.stampYellow,
  red: styles.stampRed,
};

function tierWord(tier: string | undefined): string {
  return tier === "green" ? "Strong fit" : tier === "yellow" ? "Maybe" : "Pass";
}

function TierStamp({ tier }: { tier: StoredGig["tier"] }) {
  if (!tier) return null;
  return <span className={`${styles.stamp} ${TIER_STAMP_CLASS[tier] ?? ""}`}>{tierWord(tier)}</span>;
}

// rate-band-match-quality epic, band-filter-everywhere story. Orthogonal
// to TierStamp above -- tier answers "right kind of role," this answers
// "is the rate actually in range." No badge for "in-band" -- it's the
// unsurprising default, same "don't clutter for the normal case"
// precedent the sources-needing-login row (config-sections.ts) already
// established.
const BAND_CHIPS: { value: BandFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "in-band", label: BAND_LABEL["in-band"] },
  { value: "near-band", label: BAND_LABEL["near-band"] },
  { value: "out-of-band", label: BAND_LABEL["out-of-band"] },
];

const BAND_STAMP_CLASS: Record<MatchBand, string | undefined> = {
  "in-band": undefined,
  "near-band": styles.stampYellow,
  "out-of-band": styles.stampRed,
};

function BandStamp({ band }: { band: MatchBand }) {
  const cls = BAND_STAMP_CLASS[band];
  if (!cls) return null;
  return <span className={`${styles.stamp} ${cls}`}>{BAND_LABEL[band]}</span>;
}

// rank-buckets epic, rank-bucket-filter-and-confirm-everywhere story. The
// FIRST real confirm/override control in this codebase (ai-verify's own
// aiFlags is read-only today) -- a plain <select> is the lowest-risk,
// dependency-light choice, matching this app's existing status-change
// control (handleStatusChange, below) rather than a richer widget.
// Renders nothing at all when this group has no rankBuckets configured
// (bucketLabels.length === 0) -- same "opt-in feature, zero UI when
// unused" convention aiVerify/matchQuality/rankBuckets settings already
// establish.
function RankBucketControl({
  gigKey,
  groupId,
  assignment,
  bucketLabels,
}: {
  gigKey: string;
  /** The real, config-order primary group's id (resolveDisplayRankBucket()'s own `groupId`, resolved server-side and threaded down from TodayClient's `rankBucketGroupId` prop) -- undefined means no group is configured at all, so there's nothing to confirm/override yet. */
  groupId: string | undefined;
  assignment: RankBucketAssignment | undefined;
  bucketLabels: string[];
}) {
  const [isPending, startTransition] = useTransition();
  if (bucketLabels.length === 0 || !groupId) return null;

  const isPendingConfirmation = assignment?.source === "ai" && !assignment.confirmed;

  function handleChange(next: string) {
    startTransition(async () => {
      await confirmRankBucketAction(gigKey, groupId!, next === "" ? null : next);
    });
  }

  return (
    <span className={styles.profileChips} title={assignment?.reason} style={isPendingConfirmation ? { borderStyle: "dashed" } : undefined}>
      <select
        value={assignment?.bucket ?? ""}
        disabled={isPending}
        onChange={(e) => handleChange(e.target.value)}
        aria-label="Rank bucket"
        className={styles.tbSelect}
      >
        <option value="">Unassigned</option>
        {bucketLabels.map((label) => (
          <option key={label} value={label}>
            {isPendingConfirmation && label === assignment?.bucket ? `🤖 ${label}?` : label}
          </option>
        ))}
      </select>
    </span>
  );
}

function ProfileChips({ ids, profiles }: { ids: string[] | undefined; profiles: { id: string; label: string }[] }) {
  if (!ids || ids.length === 0) return null;
  return (
    <span className={styles.profileChips}>
      {ids.map((id) => {
        const profile = profiles.find((p) => p.id === id);
        return (
          <span key={id} className={styles.profileChip} title={profile?.label ?? id}>
            {profile ? shortProfileLabel(profile.label) : id}
          </span>
        );
      })}
    </span>
  );
}

function CompanyLine({ company, cls }: { company: string | undefined; cls: string | undefined }) {
  return company ? <span className={cls}>{company}</span> : <span className={`${cls} ${styles.unlisted}`}>Company not listed</span>;
}

// today-picks-analyze-feedback story (real-usability-verification-and-fixes
// epic). The ONE rendering of a gig's prepByKey result, shared verbatim by
// BOTH the Today's Picks card and the Full Roster row -- extracted so the
// two places can never silently drift into two different summaries of the
// identical PrepPacketContent (the same "no second, divergent display
// format" reasoning this story's own design_decisions call out). Before
// this story, only the Full Roster read prepByKey at all -- clicking
// "Analyze" on a Picks card genuinely fetched and stored a real result, but
// that card itself never rendered it, so the button appeared to do nothing.
export function PrepSummary({ prep }: { prep: PrepPacketContent }) {
  return (
    <p className={styles.detailPrep}>
      Fit score: {prep.score}/100 — {prep.recommendation}
    </p>
  );
}

/**
 * Self-hosted at build time via next/font/google, never a runtime request
 * to Google's CDN -- same reasoning as Signal Deck's own font loading
 * (see layout.tsx's header comment on that). Scoped to just this page's
 * component tree (unlike Signal Deck's, which are loaded app-wide in
 * layout.tsx since they back the default theme) -- these three typefaces
 * only ever render on /today.
 */
const shortlistDisplayFont = Fraunces({ subsets: ["latin"], weight: ["600", "700"], style: ["normal", "italic"], variable: "--font-shortlist-display" });
const shortlistBodyFont = Libre_Franklin({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--font-shortlist-body" });
const shortlistMonoFont = IBM_Plex_Mono({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-shortlist-mono" });

export function TodayClient({
  gigs,
  interviewActions,
  inboxFollowups = [],
  inboxMailOutcomes = [],
  inboxLeads = [],
  draftedGigKeys = new Set(),
  initialPrepByGigKey = {},
  engagementProfiles = [],
  hideOutOfBandDefault = true,
  rankBucketLabels = [],
  rankBucketGroupId,
}: {
  gigs: StoredGig[];
  interviewActions?: ReactNode;
  inboxFollowups?: ReturnType<typeof listInboxFollowups>;
  inboxMailOutcomes?: ReturnType<typeof listInboxOutcomes>;
  inboxLeads?: ReturnType<typeof listInboxLeads>;
  draftedGigKeys?: ReadonlySet<string>;
  initialPrepByGigKey?: Readonly<Record<string, PrepPacketContent>>;
  engagementProfiles?: { id: string; label: string }[];
  /** rate-band-match-quality epic. The relevant group's own real `matchQuality.hideOutOfBandByDefault` setting (resolved server-side, page.tsx) -- the initial state of the "Hide out-of-band" toggle, never a hardcoded default here. */
  hideOutOfBandDefault?: boolean;
  /** rank-buckets epic. The relevant group's own real, owner-named bucket labels (resolved server-side via dashboard-data.ts's extractRankBucketLabels()) -- drives both the filter chip row and the confirm/override control's option list. Empty means the feature isn't configured for this group at all -- zero new UI, same "not configured, no bolt-on" convention every other opt-in field here uses. */
  rankBucketLabels?: string[];
  /** rank-buckets epic, grill-pass fix. The config-order PRIMARY group's real id (resolved server-side via dashboard-data.ts's resolvePrimaryGroupId()) -- /today is always an unscoped view, so this is the one group whose rank-bucket assignment is shown/written here. Replaces the old per-gig resolvePrimaryRankBucketGroupId() heuristic. */
  rankBucketGroupId?: string;
}) {
  const router = useRouter();
  const { openExternalLink, feedback: externalLinkFeedback, dismissFeedback: dismissExternalLinkFeedback } = useOpenExternalLink();
  const sources = useMemo(() => distinctSources(gigs), [gigs]);

  const [tier, setTier] = useState<TierFilterValue>("all");
  const [band, setBand] = useState<BandFilter>("all");
  const [hideOutOfBand, setHideOutOfBand] = useState(hideOutOfBandDefault);
  const [rankBucket, setRankBucket] = useState<string | "all">("all");
  const [status, setStatus] = useState<GigStatus | "all">("all");
  const [source, setSource] = useState<string | "all">("all");
  const [profile, setProfile] = useState<string>("all");
  const [seenWindow, setSeenWindow] = useState<SeenWindow>("any");
  const [search, setSearch] = useState("");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  // today-page-gig-detail-panel story. Mirrors dashboard-client.tsx's own
  // `selectedGigKey` (tracked by KEY, not index, for the exact same reason
  // documented there: a status change made from inside the panel can move
  // the gig out of whichever list is currently active). `selectedGigSource`
  // additionally records WHICH of the two lists the click came from --
  // Today's Picks and Full Roster are separate lists here (unlike
  // dashboard-client.tsx's single `rows`), so Prev/Next needs to know which
  // one to walk.
  const [selectedGigKey, setSelectedGigKey] = useState<string | null>(null);
  const [selectedGigSource, setSelectedGigSource] = useState<"picks" | "roster">("roster");

  const [statusErrorByKey, setStatusErrorByKey] = useState<Record<string, string>>({});
  const [, startStatusTransition] = useTransition();
  const [flashKey, setFlashKey] = useState<string | null>(null);

  const [, startDraftTransition] = useTransition();
  const [generatingDraftKeys, setGeneratingDraftKeys] = useState<ReadonlySet<string>>(new Set());
  const [draftErrorByKey, setDraftErrorByKey] = useState<Record<string, string>>({});

  const [, startPrepTransition] = useTransition();
  const [generatingPrepKeys, setGeneratingPrepKeys] = useState<ReadonlySet<string>>(new Set());
  const [prepErrorByKey, setPrepErrorByKey] = useState<Record<string, string>>({});
  const [prepByKey, setPrepByKey] = useState<Record<string, PrepPacketContent>>(initialPrepByGigKey);

  function matches(g: StoredGig): boolean {
    if (tier !== "all" && g.tier !== tier) return false;
    if (!passesBandFilter(resolveDisplayBand(g), band, hideOutOfBand)) return false;
    if (!passesRankBucketFilter(resolveDisplayRankBucket(g, rankBucketGroupId), rankBucket)) return false;
    if (status !== "all" && g.status !== status) return false;
    if (source !== "all" && g.sourceId !== source) return false;
    if (profile !== "all" && !(g.matchedProfileIds ?? []).includes(profile)) return false;
    if (!isWithinSeenWindow(g.firstSeen, seenWindow, Date.now())) return false;
    if (search) {
      const q = search.toLowerCase();
      const hay = `${g.title} ${g.company ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  const visible = useMemo(() => gigs.filter(matches), [gigs, tier, band, hideOutOfBand, rankBucket, status, source, profile, seenWindow, search]);

  const picks = useMemo(
    () =>
      gigs
        .filter((g) => g.tier === "green" && g.status === "new" && matches(g))
        .slice()
        .sort(comparePicksRank)
        .slice(0, 4),
    [gigs, tier, band, hideOutOfBand, rankBucket, status, source, profile, seenWindow, search],
  );

  const grouped = useMemo(() => {
    const byStatus = new Map<GigStatus, StoredGig[]>();
    for (const s of ALL_STATUSES) byStatus.set(s, []);
    for (const g of visible) byStatus.get(g.status)?.push(g);
    return ALL_STATUSES.map((s) => ({ status: s, gigs: s === "new" ? (byStatus.get(s) ?? []).sort(comparePicksRank) : byStatus.get(s) ?? [] })).filter((group) => group.gigs.length > 0);
  }, [visible]);

  // The flat, in-render-order list of Full Roster rows -- the SAME order
  // the rows below actually render in (grouped by status, original order
  // within each group), so Prev/Next inside the panel steps through
  // exactly what's visually adjacent on the page.
  const rosterFlat = useMemo(() => grouped.flatMap((g) => g.gigs), [grouped]);

  const { gig: selectedGig, index: selectedIndex, total: selectedTotal, list: selectedList } = resolveGigDetailSelection(
    selectedGigKey,
    selectedGigSource,
    picks,
    rosterFlat,
  );

  // Auto-close when the selected gig falls out of whichever list it came
  // from (filter change, or a status change made from inside the panel
  // itself moved it) -- same rationale as dashboard-client.tsx's identical
  // effect.
  useEffect(() => {
    if (selectedGigKey != null && selectedIndex === -1) setSelectedGigKey(null);
  }, [selectedGigKey, selectedIndex]);

  function handleSelectGig(key: string, listSource: "picks" | "roster") {
    setSelectedGigSource(listSource);
    setSelectedGigKey(key);
  }

  function handlePrevGig() {
    const prev = selectedIndex > 0 ? selectedList[selectedIndex - 1] : undefined;
    if (prev) setSelectedGigKey(prev.key);
  }

  function handleNextGig() {
    const next = selectedIndex >= 0 && selectedIndex < selectedList.length - 1 ? selectedList[selectedIndex + 1] : undefined;
    if (next) setSelectedGigKey(next.key);
  }

  function resetFilters() {
    setTier("all");
    // rate-band-match-quality epic, grill-pass fix: this function was
    // never updated when the Band chip row/hide toggle were added in the
    // same story -- Reset/Clear filters left them untouched, so the list
    // could still look filtered (or newly full of out-of-band noise)
    // right after a "reset." hideOutOfBand goes back to its real resolved
    // default (the prop), not a hardcoded value, same as every other
    // control here resets to ITS own default.
    setBand("all");
    setHideOutOfBand(hideOutOfBandDefault);
    setRankBucket("all");
    setStatus("all");
    setSource("all");
    setProfile("all");
    setSeenWindow("any");
    setSearch("");
  }

  function handleStatusChange(key: string, next: GigStatus) {
    setStatusErrorByKey((prev) => {
      if (!(key in prev)) return prev;
      const { [key]: _removed, ...rest } = prev;
      return rest;
    });
    setFlashKey(key);
    setTimeout(() => setFlashKey((k) => (k === key ? null : k)), 800);
    startStatusTransition(async () => {
      const result = await updateGigStatusAction(key, next);
      if (!result.ok) setStatusErrorByKey((prev) => ({ ...prev, [key]: result.error }));
    });
  }

  function handleGenerateDraft(key: string) {
    setDraftErrorByKey((prev) => {
      if (!(key in prev)) return prev;
      const { [key]: _removed, ...rest } = prev;
      return rest;
    });
    setGeneratingDraftKeys((prev) => new Set(prev).add(key));
    startDraftTransition(async () => {
      const result = await generateDraftAction(key);
      setGeneratingDraftKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      if (!result.ok) {
        setDraftErrorByKey((prev) => ({ ...prev, [key]: result.error }));
        return;
      }
      router.push("/drafts");
    });
  }

  function handleGeneratePrep(key: string) {
    setPrepErrorByKey((prev) => {
      if (!(key in prev)) return prev;
      const { [key]: _removed, ...rest } = prev;
      return rest;
    });
    setGeneratingPrepKeys((prev) => new Set(prev).add(key));
    startPrepTransition(async () => {
      const result = await generatePrepPacketAction(key);
      setGeneratingPrepKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      if (!result.ok) {
        setPrepErrorByKey((prev) => ({ ...prev, [key]: result.error }));
        return;
      }
      setPrepByKey((prev) => ({ ...prev, [key]: result.data }));
    });
  }

  function renderRateInline(gig: StoredGig) {
    if (!gig.rate) return <span className={`${styles.rowRate} ${styles.rowRateUnstated} ${styles.mono}`}>not stated</span>;
    return <span className={`${styles.rowRate} ${styles.mono}`}>{formatRate(gig.rate)}</span>;
  }

  return (
    <div className={`${styles.page} ${shortlistDisplayFont.variable} ${shortlistBodyFont.variable} ${shortlistMonoFont.variable}`}>
      <header className={styles.masthead}>
        <div>
          <div className={styles.wordmark}>The Daily Shortlist</div>
          <div className={styles.mastDate}>{formatDate(new Date().toISOString())} — gigradar briefing</div>
        </div>
        <div className={styles.mastRight}>
          <div className={styles.mastStat}>
            <span className={`${styles.dot} ${styles.dotLive}`} />
            {gigs.length} gig{gigs.length === 1 ? "" : "s"} tracked
          </div>
        </div>
      </header>

      {interviewActions}

      {inboxFollowups.length > 0 && (
        <section aria-labelledby="inbox-followups-heading" className={styles.inboxFollowups}>
          <h2 id="inbox-followups-heading">Waiting on me</h2>
          <ul>
            {inboxFollowups.map((followup) => (
              <li key={followup.gmailUrl}>
                <p><strong>{followup.title ?? followup.subject ?? "Application follow-up"}</strong>
                  {followup.company && ` · ${followup.company}`}
                </p>
                <p>
                  {followup.sender ?? "Sender unavailable"}{" · Since "}
                  <time dateTime={followup.receivedAt}>{followup.receivedAt.slice(0, 10)}</time>
                </p>
                <p>{followup.action}</p>
                {followup.gmailUrl.startsWith("https://") ? (
                  <button type="button" className={styles.chip} onClick={() => void openExternalLink(followup.gmailUrl)}>
                    Open in Gmail
                  </button>
                ) : (
                  <p>In your mailbox {followup.gmailUrl.slice(5, followup.gmailUrl.indexOf("/"))}</p>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {inboxMailOutcomes.length > 0 && (
        <section aria-labelledby="unmatched-mail-heading" className={styles.inboxFollowups}>
          <h2 id="unmatched-mail-heading">Mail outcomes</h2>
          <ul>
            {inboxMailOutcomes.map((item) => (
              <li key={item.id}>
                <p><strong>{item.subject ?? gigs.find((gig) => gig.key === item.gigKey)?.title ?? "Application email"}</strong></p>
                <p>
                  {{ interview: "Interview request", confirmation: "Confirmation", rejection: "Rejection", assessment: "Assessment request", offer: "Offer" }[item.outcome]}
                  {!item.gigKey && " · Needs matching"}
                  {item.senderDomain && ` · ${item.senderDomain}`}
                  {" · "}<time dateTime={item.receivedAt}>{item.receivedAt.slice(0, 10)}</time>
                </p>
                {item.gmailUrl.startsWith("https://") ? (
                  <button type="button" className={styles.chip} onClick={() => void openExternalLink(item.gmailUrl)}>
                    Open in Gmail
                  </button>
                ) : (
                  <p>In your mailbox {item.gmailUrl.slice(5, item.gmailUrl.indexOf("/"))}</p>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {inboxLeads.length > 0 && (
        <section aria-labelledby="inbox-leads-heading" className={styles.inboxFollowups}>
          <h2 id="inbox-leads-heading">Inbox leads</h2>
          <ul>
            {inboxLeads.map((lead) => (
              <li key={JSON.stringify([lead.mailbox, lead.messageId])}>
                <p><strong>{lead.gig.title}</strong>{" · "}{lead.gig.company}</p>
                <p>
                  {{ pending: "Awaiting matching", queued: "Queued", filtered: "Filtered by matching rules", duplicate: "Already tracked" }[lead.state]}
                  {" · "}<time dateTime={lead.receivedAt}>{lead.receivedAt.slice(0, 10)}</time>
                </p>
                {lead.gmailUrl.startsWith("https://") ? (
                  <button type="button" className={styles.chip} onClick={() => void openExternalLink(lead.gmailUrl)}>
                    Open in Gmail
                  </button>
                ) : (
                  <p>In your mailbox {lead.gmailUrl.slice(5, lead.gmailUrl.indexOf("/"))}</p>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className={styles.toolbar}>
        <div className={styles.chipGroup}>
          {TIER_CHIPS.map((t) => (
            <button
              key={t.value}
              type="button"
              onClick={() => setTier(t.value)}
              className={`${styles.chip} ${tier === t.value ? styles.chipActive : ""}`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className={styles.toolbarSep} />
        <div className={styles.chipGroup}>
          {BAND_CHIPS.map((b) => (
            <button
              key={b.value}
              type="button"
              onClick={() => setBand(b.value)}
              className={`${styles.chip} ${band === b.value ? styles.chipActive : ""}`}
            >
              {b.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setHideOutOfBand((v) => !v)}
            aria-pressed={hideOutOfBand}
            title="Out-of-band gigs cleared no configured group's rate/hours threshold at all"
            className={`${styles.chip} ${hideOutOfBand ? styles.chipActive : ""}`}
          >
            Hide out-of-band
          </button>
        </div>
        {rankBucketLabels.length > 0 && (
          <>
            <div className={styles.toolbarSep} />
            <div className={styles.chipGroup}>
              <button type="button" onClick={() => setRankBucket("all")} className={`${styles.chip} ${rankBucket === "all" ? styles.chipActive : ""}`}>
                All
              </button>
              {rankBucketLabels.map((label) => (
                <button
                  key={label}
                  type="button"
                  onClick={() => setRankBucket(label)}
                  className={`${styles.chip} ${rankBucket === label ? styles.chipActive : ""}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </>
        )}
        <div className={styles.toolbarSep} />
        <select value={status} onChange={(e) => setStatus(e.target.value as GigStatus | "all")} className={styles.tbSelect} aria-label="Filter by status">
          <option value="all">Any status</option>
          {ALL_STATUSES.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </select>
        <select value={source} onChange={(e) => setSource(e.target.value)} className={styles.tbSelect} aria-label="Filter by source">
          <option value="all">Any source</option>
          {sources.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <select value={profile} onChange={(e) => setProfile(e.target.value)} className={styles.tbSelect} aria-label="Filter by matched profile">
          <option value="all">Any profile</option>
          {engagementProfiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
        <div className={styles.toolbarSep} />
        <div className={styles.seenToggle}>
          {SEEN_WINDOW_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => setSeenWindow(opt.value)}
              className={`${styles.seg} ${seenWindow === opt.value ? styles.segActive : ""}`}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="filter roster…"
          aria-label="Filter roster by title or company"
          className={styles.tbSearch}
        />
        <button type="button" onClick={resetFilters} className={styles.tbReset}>
          Reset
        </button>
      </div>

      {picks.length > 0 && (
        <section className={styles.picks}>
          <h2 className={styles.sectionHead}>
            Today&rsquo;s Picks <span className={styles.sectionSub}>— strong fits, freshly seen</span>
          </h2>
          <div className={styles.picksGrid}>
            {picks.map((gig) => (
              <article
                key={gig.key}
                className={styles.pickCard}
                // today-page-gig-detail-panel story. Clicking the card (or
                // its title, which lives inside it -- see gig-detail-panel.tsx's
                // header comment on why the panel itself is the reusable
                // piece) opens the real, shared GigDetailPanel modal --
                // same guard convention the Full Roster row below already
                // uses for its own click-to-expand, so clicks on an actual
                // control (button/select/link) inside the card are never
                // swallowed by this handler.
                onClick={(e) => {
                  if ((e.target as HTMLElement).closest("select, button, a, input")) return;
                  handleSelectGig(gig.key, "picks");
                }}
              >
                <div className={styles.pickTop}>
                  <div>
                    <div className={styles.pickTitle}>
                      {gig.title}{" "}
                      {/* Direct external-link affordance on the card itself, not solely
                          reachable through the modal -- tauri-shell-open-external-links
                          story's own mechanism, same as gig-detail-panel.tsx's "Open
                          original listing" link and the Full Roster row's own link below. */}
                      <a
                        href={gig.url}
                        onClick={(e) => {
                          e.preventDefault();
                          openExternalLink(gig.url);
                        }}
                        aria-label={`Open original listing for ${gig.title}`}
                        className={styles.externalLinkIcon}
                      >
                        ↗
                      </a>
                    </div>
                    <CompanyLine company={gig.company} cls={styles.pickCompany} />
                  </div>
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <TierStamp tier={gig.tier} />
                    <BandStamp band={resolveDisplayBand(gig)} />
                    <RankBucketControl
                      gigKey={gig.key}
                      groupId={rankBucketGroupId}
                      assignment={resolveDisplayRankBucket(gig, rankBucketGroupId)}
                      bucketLabels={rankBucketLabels}
                    />
                  </div>
                </div>
                <div className={styles.pickMeta}>
                  <span className={styles.sourceTag}>{gig.sourceId}</span>
                  <span>·</span>
                  <span>seen {formatDate(gig.firstSeen)}</span>
                  <ProfileChips ids={gig.matchedProfileIds} profiles={engagementProfiles} />
                </div>
                {gig.rate ? (
                  <div className={styles.pickRate}>{formatRate(gig.rate)}</div>
                ) : (
                  <div className={styles.pickRateUnstated}>Rate not stated</div>
                )}
                <div className={styles.pickActions}>
                  {canGenerateDraft(gig.tier) && (
                    <button
                      type="button"
                      disabled={generatingDraftKeys.has(gig.key)}
                      onClick={() => handleGenerateDraft(gig.key)}
                      className={`${styles.btn} ${styles.btnPrimary}`}
                    >
                      {generatingDraftKeys.has(gig.key) ? "Generating…" : draftButtonLabel(draftedGigKeys.has(gig.key))}
                    </button>
                  )}
                  <button type="button" disabled={generatingPrepKeys.has(gig.key)} onClick={() => handleGeneratePrep(gig.key)} className={styles.btn}>
                    {generatingPrepKeys.has(gig.key) ? "Analyzing…" : "Analyze"}
                  </button>
                  <ContextualChatTrigger kind="gig" itemKey={gig.key} label={gig.title} />
                </div>
                {draftErrorByKey[gig.key] && <p className={styles.detailError}>{draftErrorByKey[gig.key]}</p>}
                {prepErrorByKey[gig.key] && <p className={styles.detailError}>{prepErrorByKey[gig.key]}</p>}
                {prepByKey[gig.key] && <PrepSummary prep={prepByKey[gig.key]!} />}
              </article>
            ))}
          </div>
        </section>
      )}

      <section>
        <h2 className={styles.sectionHead}>
          Full Roster <span className={`${styles.sectionSub} ${styles.rosterCount}`}>— {visible.length} of {gigs.length}</span>
        </h2>
        <div className={styles.rosterHeadRow}>
          <div>Listing</div>
          <div>Source</div>
          <div>Rate</div>
          <div>Seen</div>
          <div>Status</div>
          <div />
        </div>

        {grouped.length === 0 ? (
          <div className={styles.emptyState}>
            No gigs match these filters.
            <button type="button" onClick={resetFilters} className={styles.btn}>
              Clear filters
            </button>
          </div>
        ) : (
          grouped.map((group) => (
            <div key={group.status} className={styles.group}>
              <div className={styles.groupLabel}>
                {STATUS_LABEL[group.status]} <span className="n">{group.gigs.length}</span>
              </div>
              {group.gigs.map((gig) => {
                const isOpen = expandedKey === gig.key;
                const outcomeLabel = gig.outcomeReason ? OUTCOME_LABEL[gig.outcomeReason as OutcomeReason] : null;
                return (
                  <div key={gig.key}>
                    <div
                      className={`${styles.row} ${isOpen ? styles.rowOpen : ""}`}
                      // today-page-gig-detail-panel story. Clicking the row
                      // (or its title) now opens the real, shared
                      // GigDetailPanel modal -- the owner's own complaint
                      // was specifically the LACK of a modal here, so this
                      // replaces the row's previous primary click target
                      // (which only toggled the inline teaser below). The
                      // inline teaser is independently preserved via its own
                      // dedicated expand/collapse chevron button further
                      // down (still guarded out of this handler, same as
                      // every other button/select/link/input in the row).
                      onClick={(e) => {
                        if ((e.target as HTMLElement).closest("select, button, a, input")) return;
                        handleSelectGig(gig.key, "roster");
                      }}
                    >
                      <div className={styles.rowListing}>
                        <div className={styles.rowTitleLine}>
                          <TierStamp tier={gig.tier} />
                          <BandStamp band={resolveDisplayBand(gig)} />
                          <RankBucketControl
                            gigKey={gig.key}
                            groupId={rankBucketGroupId}
                            assignment={resolveDisplayRankBucket(gig, rankBucketGroupId)}
                            bucketLabels={rankBucketLabels}
                          />
                          <span className={styles.rowTitle}>{gig.title}</span>
                          {/* Direct external-link affordance on the row itself, not solely
                              reachable through the modal -- matches the Picks card's own
                              identical link above and dashboard-client.tsx's title-link
                              precedent. */}
                          <a
                            href={gig.url}
                            onClick={(e) => {
                              e.preventDefault();
                              openExternalLink(gig.url);
                            }}
                            aria-label={`Open original listing for ${gig.title}`}
                            className={styles.externalLinkIcon}
                          >
                            ↗
                          </a>
                        </div>
                        <div>
                          <CompanyLine company={gig.company} cls={styles.rowCompany} /> <ProfileChips ids={gig.matchedProfileIds} profiles={engagementProfiles} />
                        </div>
                      </div>
                      <div>
                        <span className={styles.sourceTag}>{gig.sourceId}</span>
                      </div>
                      <div>
                        {renderRateInline(gig)}
                        {outcomeLabel && <span className={styles.outcomeNote}>{outcomeLabel}</span>}
                      </div>
                      <div className={`${styles.rowSeen} ${styles.mono}`}>{formatDate(gig.firstSeen)}</div>
                      <div className={`${styles.rowStatus} ${flashKey === gig.key ? styles.flash : ""}`}>
                        <select value={gig.status} onChange={(e) => handleStatusChange(gig.key, e.target.value as GigStatus)} aria-label={`Change status for ${gig.title}`}>
                          {ALL_STATUSES.map((s) => (
                            <option key={s} value={s}>
                              {STATUS_LABEL[s]}
                            </option>
                          ))}
                        </select>
                        {statusErrorByKey[gig.key] && <p className={styles.detailError}>{statusErrorByKey[gig.key]}</p>}
                      </div>
                      <div className={styles.rowActions}>
                        <ContextualChatTrigger kind="gig" itemKey={gig.key} label={gig.title} />
                        <button
                          type="button"
                          onClick={() => setExpandedKey(isOpen ? null : gig.key)}
                          aria-label={isOpen ? `Collapse ${gig.title}` : `Expand ${gig.title}`}
                          className={`${styles.iconBtn} ${isOpen ? styles.chevronOpen : ""}`}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="m6 9 6 6 6-6" />
                          </svg>
                        </button>
                      </div>
                    </div>
                    {isOpen && (
                      <div className={styles.detail}>
                        {gig.description ? (
                          <p className={styles.detailTeaser}>&ldquo;{gig.description}&rdquo;</p>
                        ) : (
                          <p className={styles.detailTeaser}>No description captured for this listing — see the original.</p>
                        )}
                        <div className={styles.detailMeta}>
                          {gig.weeklyHours != null && (
                            <span>
                              <b>{gig.weeklyHours}</b> hrs/wk
                            </span>
                          )}
                          {gig.employmentType && (
                            <span>
                              <b>{gig.employmentType}</b>
                            </span>
                          )}
                          <span>{gig.remote ? "remote" : "on-site"}</span>
                          <span>
                            posted <b>{formatDate(gig.firstSeen)}</b>
                          </span>
                        </div>
                        {gig.matchedProfileIds && gig.matchedProfileIds.length > 0 ? (
                          <div className={styles.detailProfiles}>
                            <span className={styles.detailProfilesLabel}>Clears</span>
                            {gig.matchedProfileIds.map((id) => {
                              const p = engagementProfiles.find((prof) => prof.id === id);
                              return (
                                <span key={id} className={styles.fullChip}>
                                  {p?.label ?? id}
                                </span>
                              );
                            })}
                          </div>
                        ) : (
                          <div className={styles.detailProfiles}>
                            <span className={styles.detailProfilesLabel}>Clears no configured profile</span>
                          </div>
                        )}
                        <div className={styles.detailActions}>
                          {canGenerateDraft(gig.tier) && (
                            <button
                              type="button"
                              disabled={generatingDraftKeys.has(gig.key)}
                              onClick={() => handleGenerateDraft(gig.key)}
                              className={`${styles.btn} ${styles.btnPrimary}`}
                            >
                              {generatingDraftKeys.has(gig.key) ? "Generating…" : draftButtonLabel(draftedGigKeys.has(gig.key))}
                            </button>
                          )}
                          {gig.status === "interview" ? (
                            // encodeURIComponent(): see dashboard-client.tsx's own renderPrepSection() comment -- gig.key's raw colon breaks the [key] dynamic segment match otherwise.
                            <Link href={`/gigs/${encodeURIComponent(gig.key)}/interview`} className={`${styles.btn} ${styles.btnPrimary}`}>
                              Open interview workspace →
                            </Link>
                          ) : (
                            <button type="button" disabled={generatingPrepKeys.has(gig.key)} onClick={() => handleGeneratePrep(gig.key)} className={styles.btn}>
                              {generatingPrepKeys.has(gig.key) ? "Analyzing…" : "Fit & prep analysis"}
                            </button>
                          )}
                          <a
                            href={gig.url}
                            onClick={(e) => {
                              e.preventDefault();
                              openExternalLink(gig.url);
                            }}
                            className={`${styles.btn} ${styles.btnGhost}`}
                          >
                            View listing ↗
                          </a>
                        </div>
                        {draftErrorByKey[gig.key] && <p className={styles.detailError}>{draftErrorByKey[gig.key]}</p>}
                        {gig.status !== "interview" && prepErrorByKey[gig.key] && <p className={styles.detailError}>{prepErrorByKey[gig.key]}</p>}
                        {gig.status !== "interview" && prepByKey[gig.key] && <PrepSummary prep={prepByKey[gig.key]!} />}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))
        )}
      </section>

      <footer className={styles.pagefoot}>
        <span>gigradar · {gigs.length} gigs tracked</span>
        <span>this view refreshes on every scan</span>
      </footer>

      {/*
        today-page-gig-detail-panel story. The SAME shared GigDetailPanel
        dashboard-client.tsx already mounts (src/app/gig-detail-panel.tsx,
        untouched here) -- mounted a second, independent time for Today's
        page. statusChangeSection/draftSection/prepSection reuse THIS
        component's own existing handleStatusChange/handleGenerateDraft/
        handleGeneratePrep/prepByKey/PrepSummary (the today-picks-analyze-
        feedback story's fix) rather than dashboard-client.tsx's separate
        renderDraftSection()/renderPrepSection() helpers, which have
        different data wiring specific to that page.
      */}
      {selectedGig && (
        <GigDetailPanel
          gig={selectedGig}
          position={{ index: selectedIndex, total: selectedTotal }}
          onClose={() => setSelectedGigKey(null)}
          onPrev={handlePrevGig}
          onNext={handleNextGig}
          canPrev={selectedIndex > 0}
          canNext={selectedIndex >= 0 && selectedIndex < selectedTotal - 1}
          groupId={rankBucketGroupId}
          statusChangeSection={
            <>
              <select
                value={selectedGig.status}
                onChange={(e) => handleStatusChange(selectedGig.key, e.target.value as GigStatus)}
                aria-label={`Change status for ${selectedGig.title}`}
                className={styles.tbSelect}
              >
                {ALL_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {STATUS_LABEL[s]}
                  </option>
                ))}
              </select>
              {statusErrorByKey[selectedGig.key] && <p className={styles.detailError}>{statusErrorByKey[selectedGig.key]}</p>}
            </>
          }
          draftSection={
            canGenerateDraft(selectedGig.tier) ? (
              <>
                <button
                  type="button"
                  disabled={generatingDraftKeys.has(selectedGig.key)}
                  onClick={() => handleGenerateDraft(selectedGig.key)}
                  className={`${styles.btn} ${styles.btnPrimary}`}
                >
                  {generatingDraftKeys.has(selectedGig.key) ? "Generating…" : draftButtonLabel(draftedGigKeys.has(selectedGig.key))}
                </button>
                {draftErrorByKey[selectedGig.key] && <p className={styles.detailError}>{draftErrorByKey[selectedGig.key]}</p>}
              </>
            ) : null
          }
          prepSection={
            selectedGig.status === "interview" ? (
              <Link href={`/gigs/${encodeURIComponent(selectedGig.key)}/interview`} className={`${styles.btn} ${styles.btnPrimary}`}>
                Open interview workspace →
              </Link>
            ) : (
              <>
                <button
                  type="button"
                  disabled={generatingPrepKeys.has(selectedGig.key)}
                  onClick={() => handleGeneratePrep(selectedGig.key)}
                  className={styles.btn}
                >
                  {generatingPrepKeys.has(selectedGig.key) ? "Analyzing…" : "Analyze"}
                </button>
                {prepErrorByKey[selectedGig.key] && <p className={styles.detailError}>{prepErrorByKey[selectedGig.key]}</p>}
                {prepByKey[selectedGig.key] && <PrepSummary prep={prepByKey[selectedGig.key]!} />}
              </>
            )
          }
        />
      )}

      <ExternalLinkFeedbackToast feedback={externalLinkFeedback} onDismiss={dismissExternalLinkFeedback} />
    </div>
  );
}
