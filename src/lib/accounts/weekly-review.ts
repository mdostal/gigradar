import { readLaddersSettings } from "./ladders-settings.js";
import { createHash } from "node:crypto";
import { withBrowserSession } from "../auth/browser-session.js";
import { readRawConfig } from "../config/save.js";
import { weeklyNetworkingSuggestions } from "../store/networking.js";
import { profileViewRevisions, latestProfileViews } from "../store/profile-snapshots.js";
import { listWatchCaptures } from "../store/platform-watch.js";
import { getWeeklyReview, hasWeeklyReview, saveWeeklyReview, type ReviewAction } from "../store/weekly-reviews.js";
import type { DbOption } from "../store/gigs.js";
import { cdpUrlFrom } from "../trackers/extract.js";
import type { AccountConfig, Config } from "../types.js";
import { linkedSourceIds } from "./health.js";
import { importProfileSnapshot, ProfileLayoutChangedError } from "./import-profile.js";
import { importPlatformCapture, platformWatchPlan } from "./platform-watch.js";
import { WatchPageUrl, watchPageExtractor, type WatchPageKind } from "./platform-watch-page.js";
import { getPlatform } from "./platforms.js";
import { readHimalayas, privacy } from "./himalayas.js";
import { auditProfiles } from "./profile-audit.js";
import { diffProfileFields } from "./profile-snapshot.js";
import type { ProfileFinding } from "./profile-audit-rules.js";

type CapturePage = { kind: "profile" | WatchPageKind; url: string; label: string };
type ManualPage = CapturePage & { tool: string; arguments: Record<string, string | { url: string; html: string }[]> };
type CaptureContext = { account: AccountConfig; cdpUrl: string };
type CaptureHtml = (page: CapturePage, context: CaptureContext) => Promise<string>;

export interface WeeklyReview {
  slot: string;
  takenAt: string;
  improvementIdeas: { accountId: string; description: string; url?: string }[];
  accounts: {
    accountId: string;
    label: string;
    platform: string;
    ladders?: { homeZip?: "match" | "mismatch" | "unconfirmed"; resumes?: { name: string; uploaded: string }[] };
    changes: { description: string; url: string }[];
    findings: ProfileFinding[];
    controls?: ReturnType<typeof readHimalayas>["controls"];
    suggestions: ReviewAction[];
    needsHuman?: { pages: ManualPage[]; missing: string[] };
  }[];
}

function publicUrl(value?: string) {
  const result = WatchPageUrl.safeParse(value);
  if (!result.success) return undefined;
  const url = new URL(result.data);
  url.search = "";
  url.hash = "";
  return url.href;
}

function resolvePageUrl(template: string, account: AccountConfig): string | undefined {
  if (template.includes("{handle}")) {
    if (!account.handle) return undefined;
    return template.replace(/\{handle\}/g, encodeURIComponent(account.handle));
  }
  return template;
}

export function capturePlan(account: AccountConfig, raw: Record<string, unknown>): CapturePage[] {
  const platform = getPlatform(account.platform);
  const profileCandidates: { url: string; label: string }[] = [];
  if (account.profileUrl && account.platform !== "himalayas" && account.platform !== "ladders") profileCandidates.push({ url: account.profileUrl, label: "Profile" });
  for (const p of platform?.profilePages ?? []) {
    const resolved = resolvePageUrl(p.url, account);
    if (resolved) profileCandidates.push({ url: resolved, label: p.label });
  }
  if (!profileCandidates.length && account.editUrl) {
    profileCandidates.push({ url: account.editUrl, label: "Edit profile" });
  }
  const seenProfileUrls = new Set<string>();
  const profilePages: CapturePage[] = [];
  for (const candidate of profileCandidates) {
    const normalized = publicUrl(candidate.url);
    if (!normalized || seenProfileUrls.has(normalized)) continue;
    seenProfileUrls.add(normalized);
    profilePages.push({ kind: "profile", url: normalized, label: candidate.label });
  }
  const primaryProfile = profilePages[0]?.url;
  const pages: CapturePage[] = [
    ...profilePages,
    ...platformWatchPlan(account.id, undefined, raw).pages,
  ];
  if (!platform?.home && primaryProfile) pages.push({ kind: "navigation", url: primaryProfile, label: "Platform navigation" });
  return pages.flatMap((page) => {
    const url = publicUrl(page.url);
    return url ? [{ ...page, url }] : [];
  });
}

function sessionOptions(target: CapturePage, { account, cdpUrl }: CaptureContext): import("../auth/browser-session.js").BrowserSessionOptions {
  return {
    sourceId: account.platform,
    url: target.url,
    cdpUrl,
    attended: false,
    allowedOrigins: [new URL(target.url).hostname],
    isAuthenticated: async (page) => {
      const current = new URL(page.url());
      if (account.platform === "himalayas" && target.kind === "profile" &&
          current.origin + current.pathname.replace(/\/$/, "") !== target.url) return false;
      if (account.platform === "ladders" && current.origin + current.pathname !== target.url) return false;
      const login = getPlatform(account.platform)?.signInUrl;
      const exactLogin = login && current.pathname === new URL(login).pathname && login !== target.url;
      return !exactLogin && !/\/(login|log-in|signin|sign-in|authwall|checkpoint)(\/|$)/i.test(current.pathname)
        && await page.locator('input[type="password"]').count() === 0;
    },
  };
}

const readAttachedPage: CaptureHtml = (target, context) => withBrowserSession(
  sessionOptions(target, context),
  async (page) => {
    if (context.account.platform !== "gofractional" || !target.url.includes("/settings/")) return page.content();
    // page.content() alone can return initial attributes after hydration. Copy
    // live values into a detached clone, never interacting with the live controls.
    return page.evaluate(() => {
      const copy = document.documentElement.cloneNode(true) as HTMLElement;
      const inputs = document.querySelectorAll("input");
      copy.querySelectorAll("input").forEach((el, index) => {
        const source = inputs[index]!;
        el.removeAttribute("value");
        if (source.name === "hoursPerWeekAvailable" || source.id === "hoursPerWeekAvailable") el.setAttribute("value", source.value);
        if (source.type === "checkbox") el.toggleAttribute("checked", source.checked);
      });
      copy.querySelectorAll("script, style").forEach((el) => el.remove());
      return copy.outerHTML;
    });
  },
);

function manualPage(accountId: string, page: CapturePage): ManualPage {
  const { kind, url } = page;
  return {
    ...page,
    tool: kind === "profile" ? "import_profile_snapshot" : "import_platform_capture",
    arguments: { accountId, url, ...(kind === "profile" ? {} : { kind }), html: "<saved page HTML>" },
  };
}

function suggestion(action: Omit<ReviewAction, "id">, evidence: unknown): ReviewAction {
  const id = createHash("sha256").update(JSON.stringify([action.accountId, action.title, action.url, evidence])).digest("hex");
  return { id, ...action };
}

export async function runWeeklyReview(input: {
  slot: string;
  now: Date;
  config: Config;
  /** The unresolved config document; read from disk when omitted. */
  raw?: Record<string, unknown>;
  captureHtml?: CaptureHtml;
} & DbOption) {
  const { slot, now, config, raw = readRawConfig(), captureHtml = readAttachedPage, db } = input;
  const opts = { db, raw, now };
  if (hasWeeklyReview(slot, opts)) return false;
  const takenAt = now.toISOString();
  const since = getWeeklyReview(undefined, opts).review?.takenAt ?? "";
  const review: WeeklyReview = { slot, takenAt, accounts: [], improvementIdeas: [] };
  const profiles = new Map<string, ReturnType<typeof profileViewRevisions>>();
  const sources = config.sources ?? [];

  for (const account of config.accounts ?? []) {
    const entry: WeeklyReview["accounts"][number] = {
      accountId: account.id, platform: account.platform, label: account.label ?? account.id,
      changes: [], findings: [], suggestions: [],
    };
    review.accounts.push(entry);
    const plan = capturePlan(account, raw);
    const missing = (["profile", "platform"] as const).filter((surface) =>
      !plan.some(({ kind }) => surface === "profile" ? kind === "profile" : kind !== "profile"));
    const manual: ManualPage[] = [];
    for (const surface of missing) review.improvementIdeas.push({
      accountId: account.id, description: `Add a ${surface} page address to the account or platform descriptor.`,
    });
    const linked = linkedSourceIds(account, sources.map(({ id }) => id));
    const cdpUrl = sources.filter(({ id }) => linked.includes(id)).map(cdpUrlFrom).find(Boolean)
      ?? config.weeklyReview?.cdpUrl;
    const previousProfiles = latestProfileViews(account.id, account.platform, opts);
    let watchHistory = listWatchCaptures(account, -1, opts);

    const capturedProfilePages: { page: CapturePage; html: string }[] = [];
    for (const page of plan) {
      const profile = page.kind === "profile";
      if (profile && account.platform === "ladders") {
        const { url } = page;
        try {
          const result = cdpUrl && await withBrowserSession(sessionOptions(page, { account, cdpUrl }),
            browserPage => browserPage.evaluate(readLaddersSettings, url));
          if (!result) throw new Error("Unavailable settings");
          entry.ladders ??= {};
          let title: string | undefined;
          if (result.zip) {
            const expected = config.profile.homeBase?.zip?.slice(0, 5);
            entry.ladders.homeZip = !expected ? "unconfirmed" : expected === result.zip ? "match" : "mismatch";
            if (entry.ladders.homeZip === "mismatch") title = "Check the Ladders home ZIP against your confirmed ZIP";
          } else if (result.resumes) {
            entry.ladders.resumes = result.resumes;
            if (!result.resumes.length) title = "Review the empty Ladders resume list";
          }
          if (title) entry.suggestions.push(suggestion({
            accountId: account.id, title, url, rank: 10, proposedText: title,
            prep: "Verify the current settings before making any changes.",
          }, null));
        } catch {
          // Never fall back to asking for an export of the account form.
          manual.push({ ...page, tool: "manual", arguments: { url } });
        }
        continue;
      }
      const imported = profile
        ? previousProfiles.some((view) => view.url === page.url && view.takenAt > since && view.takenAt <= takenAt)
        : watchHistory.some((capture) => capture.kind === page.kind && capture.url === page.url && capture.takenAt > since && capture.takenAt <= takenAt);
      try {
        if (!cdpUrl && !(profile && account.platform === "website" && account.profileUrl)) {
          if (!imported) manual.push(manualPage(account.id, page));
          continue;
        }
        const html = cdpUrl ? await captureHtml(page, { account, cdpUrl }) : undefined;
        const kind = page.kind;
        if (kind === "profile") {
          if (html === undefined) {
            await importProfileSnapshot({ accountId: account.id, takenAt, fetchWebsite: true }, opts);
          } else {
            capturedProfilePages.push({ page, html });
            if (account.platform === "himalayas" && page.url === privacy) {
              const data = readHimalayas(capturedProfilePages.map(item => ({ url: item.page.url, html: item.html })));
              const url = data.overview.talentUrl;
              if (data.privacy === "public" || data.privacy === "unlisted") {
                if (url) plan.push({ kind: "profile", label: "Talent page", url });
                else review.improvementIdeas.push({ accountId: account.id, url: capturedProfilePages[0]?.page.url,
                  description: "Check the signed-in overview for a unique talent page link." });
              }
            }
          }
        } else {
          if (!html || (kind === "navigation" && !watchPageExtractor(kind, page.url).parse(html).length)) {
            throw new Error("No navigation found.");
          }
          await importPlatformCapture({ accountId: account.id, kind, url: page.url, html, takenAt }, opts);
        }
      } catch (error) {
        if (!imported) manual.push(manualPage(account.id, page));
        const captureBlocked = error instanceof Error && ["BrowserAttachError", "SessionAuthError", "VerificationChallengeError"]
          .some((name) => error.constructor.name === name);
        if (!captureBlocked) review.improvementIdeas.push({
          accountId: account.id, url: page.url,
          description: error instanceof ProfileLayoutChangedError
            ? error.message
            : `Check the ${page.label} capture and extractor against a signed-in page.`,
        });
      }
    }
    if (capturedProfilePages.length > 0) {
      try {
        if (capturedProfilePages.length === 1) {
          const only = capturedProfilePages[0]!;
          await importProfileSnapshot({ accountId: account.id, takenAt, html: only.html, url: only.page.url }, opts);
        } else {
          await importProfileSnapshot({
            accountId: account.id,
            takenAt,
            pages: capturedProfilePages.map(({ page, html }) => ({ html, url: page.url })),
          }, opts);
        }
      } catch (error) {
        for (const { page } of capturedProfilePages) {
          const imported = previousProfiles.some((view) => view.url === page.url && view.takenAt > since && view.takenAt <= takenAt);
          if (!imported) manual.push(manualPage(account.id, page));
        }
        const firstUrl = capturedProfilePages[0]?.page.url;
        review.improvementIdeas.push({
          accountId: account.id,
          url: firstUrl,
          description: error instanceof ProfileLayoutChangedError
            ? error.message
            : `Check the Profile capture and extractor against a signed-in page.`,
        });
      }
    }
    if (account.platform === "himalayas" && manual.some(page => page.kind === "profile")) {
      // A single-tab retry would lose the overview binding and the other controls.
      const pages = plan.filter(page => page.kind === "profile").map(({ url }) => ({ url, html: "<saved page HTML>" }));
      for (const item of manual) {
        if (item.kind === "profile") item.arguments = { accountId: account.id, pages };
      }
    }
    if (account.platform === "gofractional") {
      // View as client may require a UI action on the editor URL. Ask for
      // the rendered view when it was not embedded in this week's capture.
      const fresh = latestProfileViews(account.id, account.platform, opts)
        .filter(({ takenAt: time }) => time > since && time <= takenAt);
      if (!fresh.some(({ view }) => view === "client")) {
        const client = manualPage(account.id, {
          kind: "profile", label: "View as client", url: "https://app.gofractional.com/profile",
        });
        client.arguments.view = "client";
        manual.push(client);
      }
      if (!fresh.some(({ view }) => view === "public") && (!account.profileUrl ||
          new URL(account.profileUrl).hostname === "app.gofractional.com")) {
        review.improvementIdeas.push({ accountId: account.id, description: "Configure the public member URL as profileUrl." });
      }
    }
    if (manual.length || missing.length) entry.needsHuman = { pages: manual, missing };
    const revisions = profileViewRevisions(account.id, account.platform, takenAt, opts);
    profiles.set(account.id, revisions);
    for (const { snapshot, previous, startedAt } of revisions.values()) {
      if (startedAt <= since || !snapshot.url) continue;
      const url = snapshot.url;
      if (!previous) {
        entry.changes.push({ description: `First ${snapshot.view} profile snapshot.`, url });
      } else {
        for (const { field } of diffProfileFields(previous.fields, snapshot.fields)) {
          entry.changes.push({ description: `Profile ${snapshot.view} changed ${field}.`, url });
        }
      }
    }

    watchHistory = listWatchCaptures(account, -1, opts);
    for (const capture of watchHistory.filter(({ takenAt: time }) => time > since && time <= takenAt).reverse()) {
      for (const { item, description, suggestion: wording } of capture.changes) {
        const url = item.url ?? capture.url;
        entry.changes.push({ description, url });
        if (item.kind === "section") {
          if (!plan.some((page) => page.url === url)) review.improvementIdeas.push({
            accountId: account.id, url, description: `Evaluate capture support for ${item.title}.`,
          });
          continue;
        }
        entry.suggestions.push(suggestion({
          accountId: account.id, title: `Review ${item.title}`, url, rank: item.kind === "program" ? 20 : 40,
          proposedText: wording?.action ?? `Review ${item.title} and decide whether to take part.`,
          prep: [wording?.relevance, item.dates, item.terms, "Confirm the latest details on the platform."].filter(Boolean).join(" "),
        }, [capture.id, item]));
      }
    }
  }

  const audit = await auditProfiles(opts);
  const networking = weeklyNetworkingSuggestions(now, opts);
  for (const entry of review.accounts) {
    const { accountId, platform } = entry;
    const current = profiles.get(accountId)?.get("preview")?.snapshot;
    const himalayas = current?.fields.himalayas;
    const stale = platform === "himalayas" && current && current.takenAt <= since;
    if (!stale && himalayas) entry.controls = himalayas.controls;
    entry.findings = stale ? [] : audit.findings.filter(({ observed, expected }) => [observed.source, expected?.source]
      .some((source) => source && "accountId" in source && source.accountId === accountId));
    for (const finding of entry.findings) {
      const source = finding.observed.source;
      if (!finding.guidance || !finding.editUrl || !("accountId" in source) || source.accountId !== accountId) continue;
      entry.suggestions.push(suggestion({
        accountId, title: `Review stale ${source.view} ${finding.field}`, url: finding.editUrl, rank: 10,
        proposedText: finding.guidance, prep: "Compare both views before making any change.",
      }, [profiles.get(accountId)?.get(source.view)?.id, profiles.get(accountId)?.get("editor")?.id]));
    }
    const ranked = new Map<string, typeof audit.suggestions[number]>();
    for (const item of audit.suggestions.filter((item) => !stale && item.accountId === accountId)) {
      ranked.set(`${item.view}:${item.field}`, item);
    }
    for (const item of ranked.values()) {
      const observed = profiles.get(accountId)?.get(item.view);
      entry.suggestions.push(suggestion({
        accountId, title: himalayas ? item.proposedText : `Update profile ${item.field} (${item.view})`, url: item.editUrl, rank: 10,
        proposedText: item.proposedText, prep: himalayas ? "Review privately before making any changes." : "Check the profile finding and confirm this wording before editing.",
      }, himalayas ? [himalayas.overview.talentUrl, entry.findings
        .filter(finding => finding.field === item.field)
        .map(finding => [finding.observed.value, finding.expected?.value])] : observed?.id));
    }
    const primaryForPlatform = review.accounts.find((account) => account.platform === platform)?.accountId === accountId;
    for (const item of networking.filter((item) => primaryForPlatform && item.platform === platform)) {
      const url = publicUrl(item.url ?? undefined);
      if (!url) continue;
      entry.suggestions.push(suggestion({
        accountId, title: `${item.action}: ${item.title}`, url, rank: 30,
        proposedText: `${item.action}: ${item.title}.`,
        ...(item.reconciliation ? { introId: item.id, introAction: item.action } : {}),
        prep: item.reconciliation?.evidence.length
          ? [item.reconciliation.platformLabel, ...item.reconciliation.evidence.map(e => `${e.kind} (${e.source}, ${e.at})`),
            item.reconciliation.manualCorrection].filter(Boolean).join(" · ")
          : `Check the details for ${item.date} and prepare your response before taking action.`,
      }, [item.id, item.title, item.date, item.people]));
    }
    entry.suggestions = [...new Map(entry.suggestions.map((action) => [action.id, action])).values()]
      .sort((a, b) => a.rank - b.rank || a.title.localeCompare(b.title));
  }
  return saveWeeklyReview(review, review.accounts.flatMap(({ suggestions }) => suggestions), opts);
}
