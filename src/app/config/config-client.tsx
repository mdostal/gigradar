"use client";

import { ROUND_TYPES, ROUND_TYPE_LABELS } from "@/lib/store/round-types";
import { TrackerIntegrationPrompt } from "../tracker-integration-prompt";
import { type ChangeEvent, type FormEvent, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { APP_ICONS, DEFAULT_APP_ICON_ID } from "@/lib/app-icons";
import type { SessionReadiness } from "@/lib/auth/session-readiness";
import { ROLE_TEMPLATES } from "@/lib/config/role-templates";
import { DEFAULT_UI_THEME, UI_THEMES, type UiThemeId } from "@/lib/ui-theme";
import { DEFAULT_MIN_APPLICATIONS } from "@/lib/metrics/application-analytics";
import type { ConfigEdits } from "@/lib/config/save";
import { mergeDedupe } from "@/lib/profile-ingestion/merge";
import { findRoleSkillOverlap } from "./profile-data-quality";
import { KNOWN_SOURCES, SOURCES_OFFERING_GOOGLE_SSO, SOURCE_ORIGINS } from "@/lib/sources/origins";
import { SOURCE_PRESETS, sourceConfigFromPreset } from "@/lib/sources/source-presets";
import { ResumeRulesEditor } from "./resume-rules-editor";
import type { Config, EngagementType, ResumeRecord, ResumeRule, RoleAreaConfig, SourceConfig, Tier } from "@/lib/types";
import { ContextualChatTrigger } from "../contextual-chat/contextual-chat-trigger";
import { AccountOffersBanner } from "./accounts-client";
import type { AccountOffer } from "@/lib/accounts/offers";
import { isTauri } from "@/lib/is-tauri";
import { closeEmbeddedWebview, readEmbeddedWebviewSession, showEmbeddedWebview } from "@/lib/tauri/embedded-webview";
import {
  assignGmailConnectionAction,
  cancelCaptureAction,
  cancelGoogleCaptureAction,
  checkCaptureReadinessAction,
  type ConnectedGmailSource,
  disconnectGmailAction,
  extractProfileFromResumeAction,
  finishCaptureAction,
  finishEmbeddedCaptureAction,
  finishGoogleCaptureAction,
  getAutoFireApprovedCountAction,
  getGoogleConnectionStatusAction,
  listConnectedGmailSourcesAction,
  removeResumeAction,
  resolveEmbeddedCaptureLoginUrlAction,
  saveConfigAction,
  setLlmApiKeyAction,
  startCaptureAction,
  startGmailOAuthAction,
  startGoogleCaptureAction,
  testCustomSourceExtractionAction,
} from "./actions";

// ---------------------------------------------------------------------------
// Draft (form) state — a UI-friendly shape distinct from `Config` itself:
// number fields are strings (controlled <input type="number"> values), and
// the optional `homeBase`/`roleArea`/`schedule` sections each carry their own
// "enabled" flag so the form can represent the tri-state "never touched this
// section" vs "explicitly configured, possibly with empty lists" distinction
// `RoleAreaConfig`/`schedule` document (see src/lib/types.ts and this
// story's acceptance criteria). `draftToEdits()` below is the only place
// that converts back to the real `Config`-shaped `ConfigEdits`.
// ---------------------------------------------------------------------------

interface SettingPair {
  key: string;
  value: string;
}

interface DraftSource {
  id: string;
  enabled: boolean;
  /** llm-custom-sources epic: true when this row is a config-only custom source (no hand-written adapter) -- maps to SourceConfig.kind: "custom-llm". A real "Add custom source" form lands in a later story; this checkbox is the minimal stopgap that makes the mechanism reachable from the UI at all. */
  isCustom: boolean;
  /** email-digest-ingestion epic: true when this row is a Gmail job-alert digest source -- maps to SourceConfig.kind: "gmail-digest". Mutually exclusive with isCustom, same "one kind at a time" rule. */
  isGmailDigest: boolean;
  /** #294: true for an IMAP mailbox row (SourceConfig.kind "imap-mailbox"); it is set up under Config → Mail and kept as is here. */
  isImapMailbox?: boolean;
  settings: SettingPair[];
  /**
   * multi-group-architecture epic, Slice 2. Mirrors `SourceConfig.groupIds`
   * exactly: `undefined` means "every group" (the default — a source is
   * shared across every search unless deliberately scoped down), a real
   * array means "only these group ids." The checkbox UI (below) treats
   * "every current group checked" and `undefined` as the same state,
   * collapsing back to `undefined` on save rather than persisting a
   * redundant full-list array — see draftToSource().
   */
  groupIds?: string[];
}

interface DraftProfile {
  name: string;
  roles: string[];
  skills: string[];
  timezone: string;
  homeBaseEnabled: boolean;
  homeBaseCity: string;
  homeBaseLat: string;
  homeBaseLng: string;
}

/** Mirrors `EngagementProfile` in src/lib/types.ts — numeric fields are controlled-input strings, same convention as DraftNeeds' old flat fields. */
interface DraftEngagementProfile {
  id: string;
  label: string;
  types: EngagementType[];
  minRate: string;
  privateFloor: string;
  askRate: string;
  highRate: string;
  maxHours: string;
  maxHoursAtHighRate: string;
  rateUnit: "hour" | "year";
}

interface DraftNeeds {
  engagementProfiles: DraftEngagementProfile[];
  freshStageOnly: boolean;
  remoteOnly: boolean;
}

const ALL_ENGAGEMENT_TYPES: EngagementType[] = ["contract", "fractional", "contract-to-hire", "full-time"];

const ENGAGEMENT_TYPE_LABEL: Record<EngagementType, string> = {
  contract: "Contract",
  fractional: "Fractional",
  "contract-to-hire": "Contract-to-hire",
  "full-time": "Full-time (salaried, benefits)",
};

/** Generates a stable-enough profile id from its label + a random suffix — collisions are harmless (ids only need to be unique WITHIN one user's profile list, never compared across configs). */
function makeProfileId(label: string): string {
  const slug = label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "profile";
  return `${slug}-${Math.random().toString(36).slice(2, 8)}`;
}

function defaultEngagementProfile(): DraftEngagementProfile {
  return {
    id: makeProfileId("new-profile"),
    label: "",
    types: ["contract", "fractional"],
    minRate: "",
    privateFloor: "",
    askRate: "",
    highRate: "",
    maxHours: "",
    maxHoursAtHighRate: "",
    rateUnit: "hour",
  };
}

interface DraftRoleArea {
  enabled: boolean;
  coreTitles: string[];
  keywords: string[];
  redKeywords: string[];
}

/**
 * customizable-tier-scoring epic — mirrors `TierScoringMode` (src/lib/types.ts)
 * as a flat, always-populated draft shape (no enabled-flag tri-state needed:
 * `kind` itself IS the tri/quad-state selector). Numeric fields are
 * controlled-input strings, same `draftNumber()`-at-save-time convention as
 * `DraftEngagementProfile`'s own rate fields -- only the fields relevant to
 * the selected `kind` are ever read by `draftToEdits()`.
 */
interface DraftTierScoring {
  kind: "keyword" | "score-threshold" | "percentile";
  green: string;
  yellow: string;
  greenPercentile: string;
  yellowPercentile: string;
}

function defaultTierScoring(): DraftTierScoring {
  return { kind: "keyword", green: "0.7", yellow: "0.4", greenPercentile: "80", yellowPercentile: "40" };
}

/**
 * multi-group-architecture epic, Slice 2. One editable group — bundles
 * everything that used to live flat on `DraftConfig` (Slice 1's
 * single-implicit-group convention) plus the group's own identity
 * (`id`/`label`, previously tracked separately via a ref since Slice 1
 * never let the form edit more than one group).
 */
interface DraftGroup {
  id: string;
  label: string;
  needs: DraftNeeds;
  roleArea: DraftRoleArea;
  aiVerify: boolean;
  tierScoring: DraftTierScoring;
}

/** Mirrors `makeProfileId()`'s slug+random-suffix convention exactly — collisions are harmless (ids only need to be unique within one user's config, never compared across configs). */
function makeGroupId(label: string): string {
  const slug = label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "group";
  return `${slug}-${Math.random().toString(36).slice(2, 8)}`;
}

function draftGroupFrom(group: { id: string; label: string; needs: Config["groups"][number]["needs"]; roleArea?: RoleAreaConfig; aiVerify?: boolean; tierScoring?: Config["groups"][number]["tierScoring"] }): DraftGroup {
  const mode = group.tierScoring;
  return {
    id: group.id,
    label: group.label,
    needs: {
      engagementProfiles: group.needs.engagementProfiles.map((p) => ({
        id: p.id,
        label: p.label,
        types: p.types,
        minRate: String(p.minRate),
        privateFloor: p.privateFloor?.toString() ?? "",
        askRate: p.askRate?.toString() ?? "",
        highRate: String(p.highRate),
        maxHours: String(p.maxHours),
        maxHoursAtHighRate: String(p.maxHoursAtHighRate),
        rateUnit: p.rateUnit,
      })),
      freshStageOnly: group.needs.freshStageOnly,
      remoteOnly: group.needs.remoteOnly,
    },
    roleArea: {
      enabled: group.roleArea != null,
      coreTitles: group.roleArea?.coreTitles ?? [],
      keywords: group.roleArea?.keywords ?? [],
      redKeywords: group.roleArea?.redKeywords ?? [],
    },
    aiVerify: group.aiVerify ?? false,
    tierScoring: !mode || mode.kind === "keyword"
      ? defaultTierScoring()
      : mode.kind === "score-threshold"
        ? { ...defaultTierScoring(), kind: "score-threshold", green: String(mode.green), yellow: String(mode.yellow) }
        : { ...defaultTierScoring(), kind: "percentile", greenPercentile: String(mode.greenPercentile), yellowPercentile: String(mode.yellowPercentile) },
  };
}

/** A brand-new, never-saved group — blank needs/roleArea, id generated from the label at creation time (see makeGroupId()). */
function defaultDraftGroup(label: string): DraftGroup {
  return {
    id: makeGroupId(label),
    label,
    needs: { engagementProfiles: [], freshStageOnly: false, remoteOnly: false },
    roleArea: { enabled: false, coreTitles: [], keywords: [], redKeywords: [] },
    aiVerify: false,
    tierScoring: defaultTierScoring(),
  };
}

/**
 * Mirrors `DraftRoleArea`'s enabled-flag tri-state pattern exactly
 * (`draft-generation-foundation` story): `enabled` distinguishes "never
 * configured" from "configured, possibly with blank optional fields" —
 * `rateAnchor` is a controlled number-input string like `DraftNeeds`'
 * numeric fields, converted via `draftNumber()` in `draftToEdits()` below.
 */
interface DraftApplyProfile {
  enabled: boolean;
  email: string;
  phone: string;
  linkedInUrl: string;
  bookingUrl: string;
  meetingBookingUrls: Record<string, string>;
  proposedMeetingTimes: string;
  headline: string;
  bio: string;
  rateAnchor: string;
  /**
   * resume-store-multi-resume-and-tailoring story (was a single, non-form
   * `resumePath?: string` before this story -- career-documents epic):
   * NOT edited via any text input -- threaded through
   * configToDraft()/draftToEdits() purely so the "Save config" button's
   * own top-level-replace applyProfile write never silently drops the
   * resumes list the upload/remove flows just changed via their OWN,
   * separate saveConfig() calls. Same reasoning DraftSource.settings (a
   * raw SettingPair[] pass-through) already protects sessionStatePath
   * from -- applyProfile has no such generic pass-through, so this field
   * exists specifically to close that gap. The UI below renders/mutates
   * this list directly (add on upload, remove one by id) rather than a
   * single resumePath string.
   */
  resumes: ResumeRecord[];
  resumeRules: ResumeRule[];
  defaultResumeId: string;
  /** career-documents epic, persisted-links story: portfolio/GitHub/personal-site links, editable via StringListEditor below. Generalizes linkedInUrl (kept as its own field, unchanged) into a real list. */
  links: string[];
}

/** Mirrors `AutoFireRuleConfig` in src/lib/types.ts — numeric fields are controlled-input strings, same convention as DraftEngagementProfile. */
interface DraftAutoFireRule {
  sourceId: string;
  tier: Tier;
  /** group-aware-auto-fire-trust story. Undefined means "any group" — see AutoFireRuleConfig's own doc comment in types.ts. */
  groupId?: string;
  enabled: boolean;
  minApprovals: string;
  dailyCap: string;
}

/**
 * Mirrors `Config["autoFire"]` — like `autoDraftOnScan`/`notifyOnGreenMatch`
 * above, no enabled-flag tri-state needed: an empty `rules` list plus
 * `killSwitch: false` is functionally identical to the section being
 * omitted entirely (see that field's own doc comment in types.ts), so this
 * is always sent as-is, never wrapped in a separate "configure this
 * section" checkbox the way roleArea/applyProfile are.
 */
interface DraftAutoFire {
  killSwitch: boolean;
  rules: DraftAutoFireRule[];
}

function defaultAutoFireRule(): DraftAutoFireRule {
  return { sourceId: "", tier: "green", enabled: true, minApprovals: "3", dailyCap: "3" };
}

interface DraftConfig {
  profile: DraftProfile;
  /**
   * multi-group-architecture epic, Slice 2. Every configured group, real
   * group management (add/rename/remove) — supersedes Slice 1's
   * single-implicit-group convention (the old flat `needs`/`roleArea`/
   * `aiVerify`/`tierScoring` fields, now on each `DraftGroup`). Always at
   * least one entry — `ConfigSchema`'s own `groups.min(1)` invariant; the
   * form disables removing the last remaining group rather than letting
   * the count reach zero client-side.
   */
  groups: DraftGroup[];
  /** UI-only — which group's Needs/RoleArea/aiVerify/tierScoring sections are currently shown/editable. Never sent to saveConfig(). */
  selectedGroupId: string;
  sources: DraftSource[];
  schedule: string;
  applyProfile: DraftApplyProfile;
  /**
   * Unlike roleArea/schedule, `autoDraftOnScan`/`notifyOnGreenMatch`
   * omitted vs explicitly `false` are functionally IDENTICAL in the
   * scheduler's own code (both mean "don't do the behavior") — no
   * enabled-flag tri-state needed here, always sent as a plain boolean.
   */
  analyticsMinimumApplications: string;
  autoDraftOnScan: boolean;
  /** chat-copilot-self-tuning epic — same "omitted/false are identical" no-tri-state pattern as autoDraftOnScan above. */
  chatAutoApproveConfigEdits: boolean;
  notifyOnGreenMatch: boolean;
  /** dashboard-redesign story — same "omitted/false are identical" no-tri-state pattern as autoDraftOnScan/notifyOnGreenMatch above; see types.ts's Config.autoPrepOnApply doc comment for what this actually triggers (a status change, not a scan). */
  autoPrepOnApply: boolean;
  autoFire: DraftAutoFire;
  /** An `APP_ICONS` id (src/lib/app-icons.ts) — like autoDraftOnScan/notifyOnGreenMatch, always sent as-is, no enabled-flag tri-state needed (it always has a value, defaulting to DEFAULT_APP_ICON_ID). */
  appIcon: string;
  /** ui-theme-system epic — like appIcon, always has a value, defaulting to DEFAULT_UI_THEME. */
  uiTheme: UiThemeId;
  /** llm-provider-harness epic — like appIcon, always has a value (defaulting to "api-key"), no enabled-flag tri-state needed. */
  llmCredentialKind: "api-key" | "claude-code-harness";
  /** llm-provider-harness epic — which provider api-key mode uses, always has a value (defaulting to "anthropic"). */
  llmProvider: "anthropic" | "openai" | "google";
}

// -- Config -> Draft -----------------------------------------------------

/**
 * `settings` values are shown/edited as literal strings (the "PAIRS EDITOR"
 * this story specifies) — a non-string value (rare; `settings` is opaque
 * `Record<string, unknown>`) is stringified for display only. Crucially, a
 * string value — including any `"env:VAR_NAME"` reference — passes through
 * completely UNCHANGED: this function never inspects, resolves, or looks up
 * `process.env` for anything.
 */
function settingsToPairs(settings: Record<string, unknown> | undefined): SettingPair[] {
  if (!settings) return [];
  return Object.entries(settings).map(([key, value]) => ({
    key,
    value: typeof value === "string" ? value : JSON.stringify(value),
  }));
}

/**
 * Whether this row's Capture Login control should show: every existing
 * `SOURCE_ORIGINS`-registered source (unchanged), OR a custom source that's
 * explicitly declared `settings.customAuth: "browser-session"` (llm-custom-
 * sources epic, custom-source-auth story) — reading straight from the raw
 * `SettingPair[]` since a custom source's own draft settings haven't been
 * parsed into a Record yet at render time.
 */
function showsCaptureLogin(source: DraftSource): boolean {
  if (source.id in SOURCE_ORIGINS) return true;
  const hasSetting = (key: string) => source.settings.some((pair) => pair.key === key && pair.value.trim());
  return (source.isCustom && source.settings.some((p) => p.key === "customAuth" && p.value === "browser-session")) ||
    (!source.isGmailDigest && !source.isImapMailbox && hasSetting("loginUrl") && hasSetting("allowedOrigins"));
}

/**
 * source-login-status-badge story: an at-a-glance login-status pill per
 * source row, gated on showsCaptureLogin() (a source that doesn't need
 * login at all always shows "No login needed", regardless of the
 * server-computed readiness map). `readiness` comes from
 * checkSessionReadiness() (session-readiness.ts), computed server-side in
 * page.tsx — this component only renders it, never re-derives it
 * client-side.
 *
 * ui-theme-system epic, source-status-features story, two additions:
 * - `hasOpenIssue` shows a lighter secondary note under a "Connected"
 *   badge ("Has an open issue — see Issues") rather than presuming to
 *   diagnose the specific cause from the issue's message text (see
 *   design-discussion.md §3c for why a keyword match was rejected).
 * - `onStartCapture` renders an inline "Run login capture" button
 *   directly on a "Needs login" row, wired to the SAME handleStartCapture
 *   handler the fuller CaptureLoginControl section below already uses —
 *   a shortcut, not a second capture mechanism.
 */
function SourceStatusBadge({
  source,
  readiness,
  hasOpenIssue,
  onStartCapture,
}: {
  source: DraftSource;
  readiness: SessionReadiness | undefined;
  hasOpenIssue: boolean;
  onStartCapture: () => void;
}) {
  if (!showsCaptureLogin(source)) {
    return <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-theme-text-dim">No login needed</span>;
  }
  if (readiness === "connected") {
    return (
      <span className="flex items-center gap-1.5">
        <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-700">Connected</span>
        {hasOpenIssue && <span className="text-xs text-amber-700">Has an open issue — see Issues</span>}
      </span>
    );
  }
  return (
    <span className="flex items-center gap-1.5">
      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-700">Needs login</span>
      <button type="button" onClick={onStartCapture} className="text-xs font-medium text-theme-accent hover:underline">
        Run login capture
      </button>
    </span>
  );
}

function sourceToDraft(source: SourceConfig): DraftSource {
  return {
    id: source.id,
    enabled: source.enabled,
    isCustom: source.kind === "custom-llm",
    isGmailDigest: source.kind === "gmail-digest",
    ...(source.kind === "imap-mailbox" && { isImapMailbox: true }),
    settings: settingsToPairs(source.settings),
    groupIds: source.groupIds,
  };
}

// multi-group-architecture epic, Slice 2: every configured group is now
// real, editable form state (config.groups.map(...)) — supersedes Slice
// 1's config.groups[0]-only convention. A not-yet-multi-group install
// still has exactly one group (migrateFlatNeedsRoleAreaToGroups() in
// load.ts guarantees it), so this renders byte-identically to Slice 1 for
// that common case, just via a real (length-1) groups array instead of a
// hardcoded [0] lookup.
function configToDraft(config: Config): DraftConfig {
  return {
    profile: {
      name: config.profile.name,
      roles: config.profile.roles,
      skills: config.profile.skills,
      timezone: config.profile.timezone,
      homeBaseEnabled: config.profile.homeBase != null,
      homeBaseCity: config.profile.homeBase?.city ?? "",
      homeBaseLat: config.profile.homeBase ? String(config.profile.homeBase.lat) : "",
      homeBaseLng: config.profile.homeBase ? String(config.profile.homeBase.lng) : "",
    },
    groups: config.groups.map((g) => draftGroupFrom(g)),
    selectedGroupId: config.groups[0]?.id ?? "",
    sources: config.sources.map(sourceToDraft),
    schedule: config.schedule ?? "",
    analyticsMinimumApplications: String(config.applicationAnalytics?.minimumApplications ?? DEFAULT_MIN_APPLICATIONS),
    autoDraftOnScan: config.autoDraftOnScan ?? false,
    chatAutoApproveConfigEdits: config.chatAutoApproveConfigEdits ?? false,
    notifyOnGreenMatch: config.notifyOnGreenMatch ?? false,
    autoPrepOnApply: config.autoPrepOnApply ?? false,
    appIcon: config.appIcon ?? DEFAULT_APP_ICON_ID,
    uiTheme: config.uiTheme ?? DEFAULT_UI_THEME,
    llmCredentialKind: config.llmCredentialKind ?? "api-key",
    llmProvider: config.llmProvider ?? "anthropic",
    autoFire: {
      killSwitch: config.autoFire?.killSwitch ?? false,
      rules: (config.autoFire?.rules ?? []).map((r) => ({
        sourceId: r.sourceId,
        tier: r.tier,
        groupId: r.groupId,
        enabled: r.enabled,
        minApprovals: String(r.minApprovals),
        dailyCap: String(r.dailyCap),
      })),
    },
    applyProfile: {
      enabled: config.applyProfile != null,
      email: config.applyProfile?.email ?? "",
      phone: config.applyProfile?.phone ?? "",
      linkedInUrl: config.applyProfile?.linkedInUrl ?? "",
      bookingUrl: config.applyProfile?.bookingUrl ?? "",
      meetingBookingUrls: config.applyProfile?.meetingBookingUrls ?? {},
      proposedMeetingTimes: config.applyProfile?.proposedMeetingTimes?.join("\n") ?? "",
      headline: config.applyProfile?.headline ?? "",
      bio: config.applyProfile?.bio ?? "",
      rateAnchor: config.applyProfile?.rateAnchor !== undefined ? String(config.applyProfile.rateAnchor) : "",
      resumes: config.applyProfile?.resumes ?? [],
      resumeRules: config.applyProfile?.resumeRules ?? [],
      defaultResumeId: config.applyProfile?.defaultResumeId ?? "",
      links: config.applyProfile?.links ?? [],
    },
  };
}

// -- Draft -> ConfigEdits --------------------------------------------------

/** Drops blank rows (an add-row the user never filled in) — never sent to the server as an empty string entry. */
function nonBlank(values: string[]): string[] {
  return values.filter((v) => v.trim() !== "");
}

/**
 * Converts a numeric-field draft string to a real `number` for the edits
 * payload — UNLESS it's blank or not a valid number, in which case the
 * ORIGINAL STRING is passed through unchanged instead. This is deliberate,
 * not an oversight: `Number("")` is `0` (a perfectly valid `ConfigSchema`
 * value), so silently coercing a cleared required field to `0` would defeat
 * this story's "a required Needs field cleared" validation-failure
 * acceptance criterion — the save would just succeed with a wrong-but-valid
 * `0`. Leaving a blank/invalid field as a string instead means
 * `ConfigSchema`'s `z.number()` check on the server rejects it with a
 * specific `needs.<field>: Expected number, received string` error, which
 * `saveConfigAction` surfaces verbatim in the form.
 */
function draftNumber(value: string): number | string {
  const n = Number(value);
  return value.trim() !== "" && !Number.isNaN(n) ? n : value;
}

/**
 * `allowedOrigins` is the one settings field that's a real array, not a
 * string (see source-presets.ts's `allowedOrigins: ["gun.io"]` etc.) —
 * `settingsToPairs()` above JSON.stringifies it for display
 * (`'["gun.io"]'`), so this reverses exactly that encoding on the way
 * back, rather than leaving it as a literal string `resolveAllowedOrigins()`
 * (origins.ts) can never treat as an array. A found bug, live-verified via
 * real Capture Login (llm-provider-harness/gun-io-source-preset epic): every
 * `browser-session` preset (Indeed, Catalant, Gun.io) added through "Add
 * from a preset" silently broke Capture Login with a "no origin allowlist
 * registered" error the moment its settings round-tripped through this
 * editor, since the encode side (JSON.stringify) never had a matching
 * decode side. A manually-typed, non-JSON value falls through to the
 * literal string unchanged — resolveAllowedOrigins() then correctly
 * treats it as "no array configured", same behavior as before this fix.
 */
function parseAllowedOrigins(value: string): unknown {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((o) => typeof o === "string") ? parsed : value;
  } catch {
    return value;
  }
}

function pairsToSettings(pairs: SettingPair[]): Record<string, unknown> | undefined {
  const nonBlankPairs = pairs.filter((p) => p.key.trim() !== "");
  if (nonBlankPairs.length === 0) return undefined;
  const settings: Record<string, unknown> = {};
  for (const p of nonBlankPairs) {
    // literal string — never resolved — EXCEPT allowedOrigins, see
    // parseAllowedOrigins()'s own comment above for why.
    settings[p.key] = p.key === "allowedOrigins" ? parseAllowedOrigins(p.value) : p.value;
  }
  return settings;
}

function draftToSource(draft: DraftSource): SourceConfig {
  const settings = pairsToSettings(draft.settings);
  const kind = draft.isCustom ? ("custom-llm" as const) : draft.isGmailDigest ? ("gmail-digest" as const) : draft.isImapMailbox ? ("imap-mailbox" as const) : undefined;
  return {
    id: draft.id,
    enabled: draft.enabled,
    ...(kind && { kind }),
    ...(settings && { settings }),
    ...(draft.groupIds !== undefined && { groupIds: draft.groupIds }),
  };
}

/**
 * Builds the `ConfigEdits` object the Server Action sends to `saveConfig()`.
 * `profile`/`needs`/`sources` are always included (this form always submits
 * the complete current state of those three sections). `roleArea`/
 * `schedule` are included explicitly as `undefined` when their section is
 * disabled/empty — `saveConfig()`'s shallow top-level merge
 * (`{...currentRaw, ...edits}`) combined with `JSON.stringify` dropping
 * `undefined`-valued keys means an explicit `undefined` here correctly
 * un-sets a previously-saved section, while first-run (nothing on disk yet)
 * simply stays absent — either way, the written document never gets a
 * defaulted `roleArea: {}` or `schedule: ""` per this story's acceptance
 * criteria.
 *
 * multi-group-architecture epic, Slice 2: `groups` is built from EVERY
 * `draft.groups` entry (real ids/labels now, no more single-implicit-group
 * ref) and sent as a complete replacement array (same "always submits the
 * complete current state" convention as `sources`), so an edit with a
 * group's `roleArea` disabled correctly un-sets it — see the tri-state
 * comment above.
 */
function buildGroupEdits(g: DraftGroup): Record<string, unknown> {
  // NOT typed as `Needs`/`TierScoringMode` here on purpose: draftNumber()
  // can return the original (invalid) string for a blank/non-numeric
  // field, which is exactly what should reach ConfigSchema.safeParse()
  // server-side to produce a specific field-level error — typing these as
  // the strict domain interfaces would force a number-only shape and mask
  // that deliberately-invalid passthrough at compile time.
  const needs = {
    engagementProfiles: g.needs.engagementProfiles.map((p) => ({
      id: p.id,
      label: p.label,
      types: p.types,
      minRate: draftNumber(p.minRate),
      privateFloor: p.privateFloor.trim() ? draftNumber(p.privateFloor) : undefined,
      askRate: p.askRate.trim() ? draftNumber(p.askRate) : undefined,
      highRate: draftNumber(p.highRate),
      rateUnit: p.rateUnit,
      // maxHours/maxHoursAtHighRate are omitted entirely for a "year"
      // (salaried) profile — EngagementProfileSchema only requires them
      // when rateUnit is "hour" (see that schema's .refine()).
      ...(p.rateUnit === "hour" ? { maxHours: draftNumber(p.maxHours), maxHoursAtHighRate: draftNumber(p.maxHoursAtHighRate) } : {}),
    })),
    freshStageOnly: g.needs.freshStageOnly,
    remoteOnly: g.needs.remoteOnly,
  };

  const roleArea: RoleAreaConfig | undefined = g.roleArea.enabled
    ? {
        coreTitles: nonBlank(g.roleArea.coreTitles),
        keywords: nonBlank(g.roleArea.keywords),
        redKeywords: nonBlank(g.roleArea.redKeywords),
      }
    : undefined;

  const tierScoring =
    g.tierScoring.kind === "score-threshold"
      ? { kind: "score-threshold", green: draftNumber(g.tierScoring.green), yellow: draftNumber(g.tierScoring.yellow) }
      : g.tierScoring.kind === "percentile"
        ? { kind: "percentile", greenPercentile: draftNumber(g.tierScoring.greenPercentile), yellowPercentile: draftNumber(g.tierScoring.yellowPercentile) }
        : { kind: "keyword" };

  return { id: g.id, label: g.label, needs, roleArea, aiVerify: g.aiVerify, tierScoring };
}

function draftToEdits(draft: DraftConfig): ConfigEdits {
  // NOT typed as `Profile`/`Needs` here on purpose: draftNumber() can return
  // the original (invalid) string for a blank/non-numeric field, which is
  // exactly what should reach ConfigSchema.safeParse() server-side to
  // produce a specific `needs.<field>: Expected number...` error — typing
  // these as the strict domain interfaces would force a `number`-only shape
  // and mask that deliberately-invalid passthrough at compile time.
  const profile = {
    name: draft.profile.name,
    roles: nonBlank(draft.profile.roles),
    skills: nonBlank(draft.profile.skills),
    timezone: draft.profile.timezone,
    ...(draft.profile.homeBaseEnabled
      ? {
          homeBase: {
            city: draft.profile.homeBaseCity,
            lat: draftNumber(draft.profile.homeBaseLat),
            lng: draftNumber(draft.profile.homeBaseLng),
          },
        }
      : {}),
  };

  const sources: SourceConfig[] = draft.sources.map(draftToSource);

  const edits: ConfigEdits = {
    profile,
    groups: draft.groups.map(buildGroupEdits),
    sources,
  };

  const schedule = draft.schedule.trim();
  edits.schedule = schedule === "" ? undefined : schedule;

  // Always sent as plain booleans -- see DraftConfig's own comment on why
  // these two don't need roleArea/schedule's enabled-flag tri-state.
  edits.applicationAnalytics = { minimumApplications: draftNumber(draft.analyticsMinimumApplications) };
  edits.autoDraftOnScan = draft.autoDraftOnScan;
  edits.chatAutoApproveConfigEdits = draft.chatAutoApproveConfigEdits;
  edits.notifyOnGreenMatch = draft.notifyOnGreenMatch;
  edits.autoPrepOnApply = draft.autoPrepOnApply;
  edits.appIcon = draft.appIcon;
  edits.uiTheme = draft.uiTheme;
  edits.llmCredentialKind = draft.llmCredentialKind;
  edits.llmProvider = draft.llmProvider;

  // NOT typed as AutoFireRuleConfig[] here on purpose -- same draftNumber()
  // invalid-passthrough reasoning as `needs` above.
  edits.autoFire = {
    killSwitch: draft.autoFire.killSwitch,
    rules: draft.autoFire.rules.map((r) => ({
      sourceId: r.sourceId,
      tier: r.tier,
      ...(r.groupId !== undefined && { groupId: r.groupId }),
      enabled: r.enabled,
      minApprovals: draftNumber(r.minApprovals),
      dailyCap: draftNumber(r.dailyCap),
    })),
  };

  // NOT typed as `ApplyProfileConfig` here on purpose — same reasoning as
  // `needs` above: `draftNumber(rateAnchor)` can return the original
  // (invalid) string for a non-numeric value, which must reach
  // `ConfigSchema.safeParse()` server-side to produce a specific
  // `applyProfile.rateAnchor: Expected number...` error rather than being
  // masked by a `number`-only type at compile time.
  if (draft.applyProfile.enabled) {
    const applyProfile: Record<string, unknown> = { email: draft.applyProfile.email };
    if (draft.applyProfile.bookingUrl.trim()) applyProfile.bookingUrl = draft.applyProfile.bookingUrl.trim();
    const bookingLinks = Object.entries(draft.applyProfile.meetingBookingUrls)
      .filter(([, url]) => url.trim()).map(([type, url]) => [type, url.trim()]);
    if (bookingLinks.length) applyProfile.meetingBookingUrls = Object.fromEntries(bookingLinks);
    const times = nonBlank(draft.applyProfile.proposedMeetingTimes.split("\n"));
    if (times.length) applyProfile.proposedMeetingTimes = times;
    if (draft.applyProfile.phone.trim() !== "") applyProfile.phone = draft.applyProfile.phone;
    if (draft.applyProfile.linkedInUrl.trim() !== "") applyProfile.linkedInUrl = draft.applyProfile.linkedInUrl;
    if (draft.applyProfile.headline.trim() !== "") applyProfile.headline = draft.applyProfile.headline;
    if (draft.applyProfile.bio.trim() !== "") applyProfile.bio = draft.applyProfile.bio;
    if (draft.applyProfile.rateAnchor.trim() !== "") {
      applyProfile.rateAnchor = draftNumber(draft.applyProfile.rateAnchor);
    }
    if (draft.applyProfile.resumes.length > 0) applyProfile.resumes = draft.applyProfile.resumes;
    if (draft.applyProfile.resumeRules.length) applyProfile.resumeRules = draft.applyProfile.resumeRules;
    if (draft.applyProfile.defaultResumeId) applyProfile.defaultResumeId = draft.applyProfile.defaultResumeId;
    const links = nonBlank(draft.applyProfile.links);
    if (links.length > 0) applyProfile.links = links;
    edits.applyProfile = applyProfile;
  } else {
    edits.applyProfile = undefined;
  }

  return edits;
}

// ---------------------------------------------------------------------------
// Session capture (`session-capture-ui` story) — a "Capture login" button
// per `SourceConfig` row whose id is registered in `SOURCE_ORIGINS`
// (`src/lib/sources/origins.ts`). Purely user-driven per the design's
// decided no-polling approach: no `setInterval`/`setTimeout`/auto-refresh
// anywhere in this file — the only state transitions are the three explicit
// clicks below (Capture login / I'm done / Cancel), each firing exactly one
// Server Action call.
// ---------------------------------------------------------------------------

/**
 * One source row's capture UI state, keyed by row index in `captureState`
 * below (same "rows have no identity beyond position" convention the rest
 * of this file already uses for `draft.sources`). `waiting` is the state
 * while the real headed Chromium window is open and the human is logging
 * in at their own pace — `finishing`/`cancelling` are the same underlying
 * "waiting" screen with its two buttons momentarily disabled mid-click, not
 * a different screen, so a captureId is never lost between "I'm done" being
 * clicked and its Server Action resolving.
 */
type CaptureUIState =
  | { status: "idle" }
  | { status: "starting" }
  | { status: "waiting"; captureId: string; sourceId: string }
  | { status: "finishing"; captureId: string; sourceId: string }
  | { status: "cancelling"; captureId: string; sourceId: string }
  | { status: "success"; path: string }
  | { status: "success-portunus" }
  | { status: "error"; message: string };

/**
 * "Check if I'm ready" state (oauth-session-capture-v2 epic,
 * llm-capture-readiness-check story) — deliberately its own type/state map,
 * separate from `CaptureUIState` above (see `readinessState`'s own comment
 * for why).
 */
type ReadinessUIState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "done"; ready: boolean; note: string }
  | { status: "error"; message: string };

/**
 * Adds/overwrites a single key in a `SettingPair[]` list, used to fold a
 * just-captured `sessionStatePath` into a source row's Settings pairs
 * editor immediately on success — see `handleFinishCapture()` below for why
 * this needs to happen in `draft` too, not just on disk.
 */
function upsertSettingPair(pairs: SettingPair[], key: string, value: string): SettingPair[] {
  const idx = pairs.findIndex((p) => p.key === key);
  if (idx < 0) return [...pairs, { key, value }];
  const next = [...pairs];
  next[idx] = { key, value };
  return next;
}

const captureButtonClass =
  "rounded-md border border-theme-surface-border px-3 py-1.5 text-xs font-medium text-theme-text transition-colors hover:bg-theme-surface-raised disabled:opacity-50";

/**
 * Renders one source row's capture control: the "Capture login" button in
 * its idle/success/error states, or the "browser window opened" waiting
 * screen (with "I'm done" + Cancel) once a capture is in flight. `sourceId`
 * is only used for the human-readable "log in to <source>" copy — never
 * re-derived from `state`, since `state.status === "idle"` carries no id at
 * all.
 */
function CaptureLoginControl({
  sourceId,
  state,
  onStart,
  onFinish,
  onCancel,
  readiness,
  onCheckReadiness,
}: {
  sourceId: string;
  state: CaptureUIState;
  onStart: () => void;
  onFinish: () => void;
  onCancel: () => void;
  /** Undefined-safe: "Check if I'm ready" is optional UI, not part of CaptureUIState's own lifecycle — see this file's readinessState comment. */
  readiness?: ReadinessUIState;
  onCheckReadiness?: () => void;
}) {
  if (state.status === "waiting" || state.status === "finishing" || state.status === "cancelling") {
    const busy = state.status !== "waiting";
    const checking = readiness?.status === "checking";
    return (
      <div className="mt-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
        <p>
          A browser window opened — log in to {sourceId}, then click &ldquo;I&rsquo;m done&rdquo;.
        </p>
        <div className="mt-2 flex gap-2">
          <button type="button" onClick={onFinish} disabled={busy} className={captureButtonClass}>
            {state.status === "finishing" ? "Finishing…" : "I'm done"}
          </button>
          <button type="button" onClick={onCancel} disabled={busy} className={captureButtonClass}>
            {state.status === "cancelling" ? "Cancelling…" : "Cancel"}
          </button>
          {onCheckReadiness && (
            <button type="button" onClick={onCheckReadiness} disabled={busy || checking} className={captureButtonClass}>
              {checking ? "Checking…" : "Check if I'm ready"}
            </button>
          )}
        </div>
        {readiness?.status === "done" && (
          <p role="status" className={`mt-2 text-xs ${readiness.ready ? "text-green-700" : "text-amber-800"}`}>
            {readiness.ready ? "✓ " : ""}
            {readiness.note}
          </p>
        )}
        {readiness?.status === "error" && (
          <p role="alert" className="mt-2 text-xs text-red-700">
            {readiness.message}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="mt-2">
      <button
        type="button"
        onClick={onStart}
        disabled={state.status === "starting"}
        className={captureButtonClass}
      >
        {state.status === "starting" ? "Opening browser…" : "Capture login"}
      </button>
      {state.status === "success" && (
        <p role="status" className="mt-1 text-xs text-green-700">
          Captured — saved to {state.path} and written to this source&rsquo;s settings.
        </p>
      )}
      {state.status === "success-portunus" && (
        <p role="status" className="mt-1 text-xs text-green-700">
          Captured — stored in Portunus for {sourceId}.
        </p>
      )}
      {state.status === "error" && (
        <p role="alert" className="mt-1 text-xs text-red-700">
          {state.message}
        </p>
      )}
    </div>
  );
}

/**
 * true-embedded-browser epic, embedded-capture-login-flow story. The
 * packaged-Tauri-app equivalent of `CaptureLoginControl` above: same idle
 * "Capture login" button and success/error copy, but the waiting state
 * renders a real in-app embedded pane (embedded-webview-child-mechanism
 * story) instead of a "browser window opened" message, and "I'm done"
 * reads the session back out of that SAME webview natively
 * (embedded-webview-cookie-extraction-macos story) rather than ending a
 * server-held Playwright capture — there is no captureId/server-side
 * lifecycle for this path at all; the "browser" is entirely client/native
 * -owned until the raw session crosses over in `finishEmbeddedCaptureAction()`.
 *
 * The embedded webview is a SINGLE, long-lived, app-wide native surface
 * (see embedded-webview-child-mechanism's own design_decisions) — only one
 * row can actively be using it at a time. `isActive`/`anyActive`/
 * `onActivate`/`onRelease` coordinate that across every instance of this
 * component (per-source rows + the shared Google connection row) via one
 * shared key the parent holds, the same "rows have no identity beyond
 * position" convention this file already uses elsewhere for `captureState`.
 */
type EmbeddedCaptureState =
  | { status: "idle" }
  | { status: "resolving" }
  | { status: "waiting"; loginUrl: string }
  | { status: "finishing" }
  | { status: "cancelling" }
  | { status: "success"; path: string }
  | { status: "success-portunus" }
  | { status: "error"; message: string };

function EmbeddedCaptureControl({
  sourceId,
  isActive,
  anyActive,
  onActivate,
  onRelease,
  onCaptured,
  // Default true: the "google" row's own usage above isn't a regular
  // draft SourceConfig at all (no save-first concept applies to it) --
  // only the per-source-row usage further down passes this explicitly.
  isSaved = true,
}: {
  sourceId: string;
  isActive: boolean;
  anyActive: boolean;
  onActivate: () => void;
  onRelease: () => void;
  onCaptured: (result: { backend: "local"; path: string } | { backend: "portunus" }) => void;
  /** See isSourceSaved()'s own doc comment for the real bug this guards against. */
  isSaved?: boolean;
}) {
  const [state, setState] = useState<EmbeddedCaptureState>({ status: "idle" });
  const paneRef = useRef<HTMLDivElement>(null);

  // If this row loses "active" ownership for any reason other than its own
  // finish/cancel handlers below (e.g. a stale render after a fast
  // route/tab change), never leave a "waiting"/"resolving"/"finishing"/
  // "cancelling" state rendered for a pane that no longer actually backs a
  // real showing webview.
  useEffect(() => {
    if (!isActive) {
      setState((prev) => (prev.status === "success" || prev.status === "success-portunus" || prev.status === "error" ? prev : { status: "idle" }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive]);

  useEffect(() => {
    if (state.status !== "waiting" || !paneRef.current) return;
    const rect = paneRef.current.getBoundingClientRect();
    void showEmbeddedWebview(state.loginUrl, { x: rect.x, y: rect.y, width: rect.width, height: rect.height }).catch((e) => {
      setState({ status: "error", message: e instanceof Error ? e.message : String(e) });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.status === "waiting" ? state.loginUrl : null]);

  async function handleStart() {
    if (!isSaved) {
      setState({ status: "error", message: "Save config first, then try Capture login again — this source hasn't been saved yet." });
      return;
    }
    onActivate();
    setState({ status: "resolving" });
    const result = await resolveEmbeddedCaptureLoginUrlAction(sourceId);
    if (!result.ok) {
      setState({ status: "error", message: result.error });
      onRelease();
      return;
    }
    setState({ status: "waiting", loginUrl: result.data.loginUrl });
  }

  async function handleFinish() {
    setState((prev) => (prev.status === "waiting" ? { status: "finishing" } : prev));
    try {
      const rawSession = await readEmbeddedWebviewSession();
      const result = await finishEmbeddedCaptureAction(sourceId, rawSession);
      await closeEmbeddedWebview().catch(() => {});
      onRelease();
      if (!result.ok) {
        setState({ status: "error", message: result.error });
        return;
      }
      setState(result.data.backend === "portunus" ? { status: "success-portunus" } : { status: "success", path: result.data.path });
      onCaptured(result.data);
    } catch (e) {
      await closeEmbeddedWebview().catch(() => {});
      onRelease();
      setState({ status: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }

  async function handleCancel() {
    setState((prev) => (prev.status === "waiting" ? { status: "cancelling" } : prev));
    await closeEmbeddedWebview().catch(() => {});
    onRelease();
    setState({ status: "idle" });
  }

  if (isActive && state.status !== "idle" && state.status !== "success" && state.status !== "success-portunus" && state.status !== "error") {
    const busy = state.status !== "waiting";
    return (
      <div className="mt-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
        <p>Log in to {sourceId} below, then click &ldquo;I&rsquo;m done&rdquo;.</p>
        <div ref={paneRef} className="mt-2 h-[480px] w-full rounded-md border border-dashed border-amber-400 bg-white" />
        <div className="mt-2 flex gap-2">
          <button type="button" onClick={handleFinish} disabled={busy} className={captureButtonClass}>
            {state.status === "finishing" ? "Finishing…" : "I'm done"}
          </button>
          <button type="button" onClick={handleCancel} disabled={busy} className={captureButtonClass}>
            {state.status === "cancelling" ? "Cancelling…" : "Cancel"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mt-2">
      <button
        type="button"
        onClick={handleStart}
        disabled={anyActive}
        title={anyActive ? "Finish or cancel the other in-progress capture first" : undefined}
        className={captureButtonClass}
      >
        Capture login
      </button>
      {state.status === "success" && (
        <p role="status" className="mt-1 text-xs text-green-700">
          Captured — saved to {state.path} and written to this source&rsquo;s settings.
        </p>
      )}
      {state.status === "success-portunus" && (
        <p role="status" className="mt-1 text-xs text-green-700">
          Captured — stored in Portunus for {sourceId}.
        </p>
      )}
      {state.status === "error" && (
        <p role="alert" className="mt-1 text-xs text-red-700">
          {state.message}
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Resume/link ingestion (`resume-link-ui` story) — the "Anthropic API key"
// field (writes to .env immediately, its own independent action) and the
// "Extract from resume/link" control (populates DRAFT state only; nothing
// persists until the form's own, separate, existing Save button). Both are
// plain async handlers with hand-rolled status state, matching this file's
// existing `CaptureUIState` convention above rather than `useTransition` —
// consistent with every other non-Save action already in this file.
// ---------------------------------------------------------------------------

type ApiKeyUIState =
  | { status: "idle" }
  | { status: "saving" }
  | { status: "success" }
  | { status: "error"; message: string };

type ExtractUIState =
  | { status: "idle" }
  | { status: "extracting" }
  | { status: "success"; warnings: string[]; resumeSaved: boolean; resumeSaveError?: string }
  | { status: "error"; message: string };

/** resume-store-multi-resume-and-tailoring story: keyed by ResumeRecord.id -- each stored resume's own "Remove" button has independent status, a missing entry means "idle". */
type RemoveResumeUIState = { status: "idle" } | { status: "removing" } | { status: "error"; message: string };

// ---------------------------------------------------------------------------
// Small reusable pieces
// ---------------------------------------------------------------------------

const inputClass =
  "w-full rounded-md border border-theme-surface-border px-2 py-1.5 text-sm text-theme-text placeholder:text-theme-text-dim focus:border-slate-500 focus:outline-none";
const labelClass = "block text-sm font-medium text-theme-text";
const sectionClass = "rounded-lg border border-theme-surface-border bg-theme-surface p-4";

/** llm-provider-harness epic — a plausible key-format hint per provider, shown as the API-key field's placeholder. */
const PROVIDER_KEY_PLACEHOLDERS: Record<"anthropic" | "openai" | "google", string> = {
  anthropic: "sk-ant-...",
  openai: "sk-...",
  google: "AIza...",
};

function StringListEditor({
  label,
  values,
  onChange,
  placeholder,
}: {
  label: string;
  values: string[];
  onChange: (next: string[]) => void;
  placeholder?: string;
}) {
  return (
    <div>
      <span className={labelClass}>{label}</span>
      <div className="mt-1 flex flex-col gap-1.5">
        {values.map((v, i) => (
          // Index keys are acceptable here: rows have no identity of their
          // own beyond position, and this list is small/rarely reordered.
          // eslint-disable-next-line react/no-array-index-key
          <div key={i} className="flex gap-2">
            <input
              type="text"
              value={v}
              placeholder={placeholder}
              onChange={(e) => {
                const next = [...values];
                next[i] = e.target.value;
                onChange(next);
              }}
              className={inputClass}
            />
            <button
              type="button"
              onClick={() => onChange(values.filter((_, idx) => idx !== i))}
              className="shrink-0 text-xs text-red-600 hover:underline"
            >
              Remove
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() => onChange([...values, ""])}
          className="self-start text-xs font-medium text-theme-text-dim hover:underline"
        >
          + Add
        </button>
      </div>
    </div>
  );
}

/**
 * Per-`auth` type Settings guidance — deliberately NOT a single generic
 * "e.g. env:API_KEY" hint for every source. That used to show for
 * `auth:"none"` sources like Braintrust, which need no credentials at all
 * (their settings, when present, are optional listing filters like
 * `roleIds`/`category`) — misleading, since it implied a key was expected.
 * Keyed by `Source.auth` (see KNOWN_SOURCES in src/lib/sources/origins.ts,
 * which mirrors each adapter's real `auth` field).
 */
const SETTINGS_HINT_BY_AUTH: Record<"none" | "api-key" | "browser-session", { placeholder: string; note?: string }> = {
  none: {
    placeholder: "value (optional listing filter — this source needs no credentials)",
  },
  "api-key": {
    placeholder: "value — e.g. env:YOUR_API_KEY",
    note: "This source needs an API key. Store the real value in a local .env file and reference it as env:VAR_NAME — never paste the raw key here.",
  },
  "browser-session": {
    placeholder: "value — e.g. a sessionStatePath, or env:VAR_NAME",
    note: "This source authenticates via a captured browser session (see \"Capture login\" below), not an API key. settings.sessionStatePath points at the saved session file.",
  },
};

/** SourceConfig.settings key/value PAIRS editor — deliberately not a raw JSON textarea (see this story's spec). */
function SettingsEditor({
  pairs,
  onChange,
  auth,
  focusValueKey,
  onFocused,
}: {
  pairs: SettingPair[];
  onChange: (next: SettingPair[]) => void;
  /** The selected source's auth type, if known — drives the value hint below. Undefined (e.g. no source selected yet) falls back to a generic hint. */
  auth?: "none" | "api-key" | "browser-session";
  /**
   * dynamic-onboarding-ux-fixes story: when set, the value input of the
   * pair whose key matches this is focused once on mount -- used by the
   * "+ Add custom source" button so the newly-added row's URL field is
   * ready to type into immediately, no click required. Only ever passed
   * for the specific row that was just added (see caller), so an
   * unrelated remount of an existing row's SettingsEditor never re-fires
   * this.
   */
  focusValueKey?: string;
  onFocused?: () => void;
}) {
  const hint = auth ? SETTINGS_HINT_BY_AUTH[auth] : undefined;
  const valuePlaceholder = hint?.placeholder ?? "value";
  const focusRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (focusValueKey && focusRef.current) {
      focusRef.current.focus();
      onFocused?.();
    }
    // Intentionally mount-only: this is a one-shot "focus the field I just
    // added" effect, not a live sync with focusValueKey/onFocused.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div>
      <span className={labelClass}>Settings</span>
      {hint?.note && <p className="mt-0.5 text-xs text-theme-text-dim">{hint.note}</p>}
      <div className="mt-1 flex flex-col gap-1.5">
        {pairs.map((pair, i) => (
          // eslint-disable-next-line react/no-array-index-key
          <div key={i} className="flex gap-2">
            <input
              type="text"
              value={pair.key}
              placeholder="key (e.g. apiKey)"
              onChange={(e) => {
                const key = e.target.value;
                onChange(pairs.map((p, idx) => (idx === i ? { ...p, key } : p)));
              }}
              className={`${inputClass} max-w-[10rem]`}
            />
            <input
              type="text"
              value={pair.value}
              placeholder={valuePlaceholder}
              ref={pair.key === focusValueKey ? focusRef : undefined}
              onChange={(e) => {
                const value = e.target.value;
                onChange(pairs.map((p, idx) => (idx === i ? { ...p, value } : p)));
              }}
              className={inputClass}
            />
            <button
              type="button"
              onClick={() => onChange(pairs.filter((_, idx) => idx !== i))}
              className="shrink-0 text-xs text-red-600 hover:underline"
            >
              Remove
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() => onChange([...pairs, { key: "", value: "" }])}
          className="self-start text-xs font-medium text-theme-text-dim hover:underline"
        >
          + Add setting
        </button>
      </div>
    </div>
  );
}

/**
 * `sources[].settings.sessionBackend` picker (oauth-session-capture-v2
 * epic, portunus-session-backend story) — shown ONLY next to a
 * `browser-session`-auth source, and only by the caller passing
 * `portunusAvailable: true` (this component itself doesn't check
 * availability — see /config's Server Component, which reads the real
 * isPortunusAvailable() once for the whole page). Reuses the SAME
 * `SettingPair[]`/`upsertSettingPair()` plumbing every other setting goes
 * through, rather than a separate write path — "Local" REMOVES the
 * `sessionBackend` key entirely (byte-identical to before this feature
 * existed, matching sessionBackendFrom()'s own "absent means local"
 * default) instead of writing an explicit `"local"` value.
 */
function SessionBackendPicker({
  pairs,
  onChange,
  radioGroupName,
}: {
  pairs: SettingPair[];
  onChange: (next: SettingPair[]) => void;
  radioGroupName: string;
}) {
  const current = pairs.find((p) => p.key === "sessionBackend")?.value === "portunus" ? "portunus" : "local";
  return (
    <div className="mt-2">
      <span className={labelClass}>Session vault</span>
      <div className="mt-1 flex gap-4 text-sm text-theme-text">
        <label className="flex items-center gap-1.5">
          <input
            type="radio"
            name={radioGroupName}
            checked={current === "local"}
            onChange={() => onChange(pairs.filter((p) => p.key !== "sessionBackend"))}
            className="h-4 w-4"
          />
          Local (encrypted file)
        </label>
        <label className="flex items-center gap-1.5">
          <input
            type="radio"
            name={radioGroupName}
            checked={current === "portunus"}
            onChange={() => onChange(upsertSettingPair(pairs, "sessionBackend", "portunus"))}
            className="h-4 w-4"
          />
          Portunus
        </label>
      </div>
    </div>
  );
}

function CheckboxField({
  label,
  checked,
  onChange,
  labelClassName = "text-theme-text",
}: {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  /**
   * Defaults to the theme-driven text color, correct on this component's
   * normal (theme) surface. The kill-switch checkbox below sits on a
   * hardcoded `bg-red-50` alert box instead — same as every other
   * red/amber alert box in this file (e.g. the two other `bg-red-50`
   * blocks and the `bg-amber-50` ones), all of which pair their fixed
   * light background with a fixed dark text color rather than a theme
   * token. This one was the sole exception (found live: `text-theme-text`
   * resolves to a pale color in the dark "radar" theme, unreadable
   * against a light-pink box regardless of theme) — pass `text-red-900`
   * at that one call site instead of changing every CheckboxField user.
   */
  labelClassName?: string;
}) {
  return (
    <label className={`flex items-center gap-1.5 text-sm ${labelClassName}`}>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="h-4 w-4 rounded border-theme-surface-border"
      />
      {label}
    </label>
  );
}

/**
 * `Config.appIcon` picker (`icon-picker` story) — a grid of every
 * `APP_ICONS` option (src/lib/app-icons.ts), each a clickable thumbnail
 * button. Unlike CheckboxField's binary on/off, this is single-select over
 * a fixed, non-empty list, so a radio-group-shaped click handler (not a
 * checkbox) is the right control here.
 */
function IconPicker({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  return (
    <div role="radiogroup" aria-label="App icon" className="grid grid-cols-4 gap-3 sm:grid-cols-6">
      {APP_ICONS.map((icon) => {
        const selected = icon.id === value;
        return (
          <button
            key={icon.id}
            type="button"
            role="radio"
            aria-checked={selected}
            title={icon.description}
            onClick={() => onChange(icon.id)}
            className={[
              "flex flex-col items-center gap-1.5 rounded-lg border p-2 text-center transition-colors",
              selected
                ? "border-slate-900 bg-theme-surface-raised ring-1 ring-slate-900"
                : "border-theme-surface-border bg-theme-surface hover:border-slate-400",
            ].join(" ")}
          >
            <img src={icon.path} alt="" width={48} height={48} className="rounded-md" />
            <span className="text-xs font-medium text-theme-text">{icon.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/** ui-theme-system epic: picks Config.uiTheme -- same radiogroup pattern as IconPicker above, sibling in the Appearance section. Applies live via the data-theme attribute layout.tsx stamps server-side, so a saved change takes effect on next navigation like every other Config field. */
function ThemePicker({ value, onChange }: { value: UiThemeId; onChange: (id: UiThemeId) => void }) {
  return (
    <div role="radiogroup" aria-label="UI theme" className="grid grid-cols-3 gap-3">
      {UI_THEMES.map((theme) => {
        const selected = theme.id === value;
        return (
          <button
            key={theme.id}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onChange(theme.id)}
            className={[
              "rounded-lg border p-3 text-center text-sm font-medium transition-colors",
              selected ? "border-slate-900 bg-theme-surface-raised ring-1 ring-slate-900" : "border-theme-surface-border bg-theme-surface hover:border-slate-400 text-theme-text",
            ].join(" ")}
          >
            {theme.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * `Needs.engagementProfiles` editor — a repeatable list, same "+ Add" /
 * "Remove" pattern as SettingsEditor above. Each profile is its own
 * engagement-type checklist + rate/hours threshold — see EngagementProfile
 * in src/lib/types.ts for the full semantics (a gig can clear more than one
 * profile at once; matching/gate.ts checks every applicable one, not just
 * the first).
 */
function EngagementProfilesEditor({
  profiles,
  onChange,
}: {
  profiles: DraftEngagementProfile[];
  onChange: (next: DraftEngagementProfile[]) => void;
}) {
  return (
    <div className="mt-3 flex flex-col gap-3">
      {profiles.map((p, i) => (
        <div key={p.id} className="rounded-md border border-theme-surface-border p-3">
          <div className="flex items-end gap-3">
            <label className="flex-1">
              <span className={labelClass}>Profile label</span>
              <input
                type="text"
                value={p.label}
                placeholder="e.g. Fractional/contract"
                onChange={(e) =>
                  onChange(profiles.map((pp, idx) => (idx === i ? { ...pp, label: e.target.value } : pp)))
                }
                className={inputClass}
              />
            </label>
            <label>
              <span className={labelClass}>Rate unit</span>
              <select
                value={p.rateUnit}
                onChange={(e) =>
                  onChange(
                    profiles.map((pp, idx) =>
                      idx === i ? { ...pp, rateUnit: e.target.value as "hour" | "year" } : pp,
                    ),
                  )
                }
                className={inputClass}
              >
                <option value="hour">$/hour</option>
                <option value="year">$/year (total comp)</option>
              </select>
            </label>
            <button
              type="button"
              onClick={() => onChange(profiles.filter((_, idx) => idx !== i))}
              className="shrink-0 text-xs text-red-600 hover:underline"
            >
              Remove profile
            </button>
          </div>

          <div className="mt-2 flex flex-wrap gap-3">
            {ALL_ENGAGEMENT_TYPES.map((t) => (
              <label key={t} className="flex items-center gap-1.5 text-sm text-theme-text">
                <input
                  type="checkbox"
                  checked={p.types.includes(t)}
                  onChange={(e) => {
                    const types = e.target.checked ? [...p.types, t] : p.types.filter((x) => x !== t);
                    onChange(profiles.map((pp, idx) => (idx === i ? { ...pp, types } : pp)));
                  }}
                  className="h-4 w-4 rounded border-theme-surface-border"
                />
                {ENGAGEMENT_TYPE_LABEL[t]}
              </label>
            ))}
          </div>

          <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <label>
              <span className={labelClass}>Minimum rate ({p.rateUnit === "hour" ? "$/hr" : "$/yr"})</span>
              <input
                type="number"
                value={p.minRate}
                onChange={(e) =>
                  onChange(profiles.map((pp, idx) => (idx === i ? { ...pp, minRate: e.target.value } : pp)))
                }
                className={inputClass}
              />
            </label>
            <label>
              <span className={labelClass}>High rate ({p.rateUnit === "hour" ? "$/hr" : "$/yr"})</span>
              <input
                type="number"
                value={p.highRate}
                onChange={(e) =>
                  onChange(profiles.map((pp, idx) => (idx === i ? { ...pp, highRate: e.target.value } : pp)))
                }
                className={inputClass}
              />
            </label>
            <label>
              <span className={labelClass}>Private pay floor (optional)</span>
              <input
                type="password"
                inputMode="decimal"
                value={p.privateFloor}
                onChange={(e) =>
                  onChange(profiles.map((pp, idx) => (idx === i ? { ...pp, privateFloor: e.target.value } : pp)))
                }
                className={inputClass}
              />
            </label>
            <label>
              <span className={labelClass}>Application ask (optional)</span>
              <input
                type="number"
                value={p.askRate}
                onChange={(e) =>
                  onChange(profiles.map((pp, idx) => (idx === i ? { ...pp, askRate: e.target.value } : pp)))
                }
                className={inputClass}
              />
            </label>
            {p.rateUnit === "hour" && (
              <>
                <label>
                  <span className={labelClass}>Max weekly hours</span>
                  <input
                    type="number"
                    value={p.maxHours}
                    onChange={(e) =>
                      onChange(profiles.map((pp, idx) => (idx === i ? { ...pp, maxHours: e.target.value } : pp)))
                    }
                    className={inputClass}
                  />
                </label>
                <label>
                  <span className={labelClass}>Max weekly hours at high rate</span>
                  <input
                    type="number"
                    value={p.maxHoursAtHighRate}
                    onChange={(e) =>
                      onChange(
                        profiles.map((pp, idx) => (idx === i ? { ...pp, maxHoursAtHighRate: e.target.value } : pp)),
                      )
                    }
                    className={inputClass}
                  />
                </label>
              </>
            )}
          </div>
        </div>
      ))}
      <button
        type="button"
        onClick={() => onChange([...profiles, defaultEngagementProfile()])}
        className="self-start text-xs font-medium text-theme-text-dim hover:underline"
      >
        + Add profile
      </button>
    </div>
  );
}

const TIER_OPTIONS: Tier[] = ["green", "yellow", "red"];

/** One rule row's live "N/minApprovals approved" trust status -- fetched on demand only (no polling/auto-refresh, same discipline session-capture-ui already established in this file). */
type TrustStatus = { status: "idle" } | { status: "loading" } | { status: "loaded"; approvedCount: number } | { status: "error"; message: string };

/**
 * `Config.autoFire.rules` editor — the graduated-auto-fire-trust epic's
 * per-`(sourceId, tier)` rule list, same repeatable-list "+ Add" / "Remove"
 * pattern as `EngagementProfilesEditor` above. Each row's "Check status"
 * button calls `getAutoFireApprovedCountAction()` (read-only) and shows a
 * real "N/minApprovals approved" + graduated/not-graduated badge computed
 * against the row's CURRENT (possibly unsaved) minApprovals value.
 */
function AutoFireRulesEditor({
  rules,
  onChange,
  groups,
}: {
  rules: DraftAutoFireRule[];
  onChange: (next: DraftAutoFireRule[]) => void;
  /** group-aware-auto-fire-trust story. The Group selector below only shows when there's more than one — same `draft.groups.length > 1` gate `SourceConfig.groupIds`'s own "Scoped to groups" checkboxes use. */
  groups: DraftGroup[];
}) {
  const [statusByIndex, setStatusByIndex] = useState<Record<number, TrustStatus>>({});

  async function checkStatus(i: number, rule: DraftAutoFireRule) {
    if (rule.sourceId.trim() === "") return;
    setStatusByIndex((prev) => ({ ...prev, [i]: { status: "loading" } }));
    const result = await getAutoFireApprovedCountAction(rule.sourceId, rule.tier, rule.groupId);
    setStatusByIndex((prev) => ({
      ...prev,
      [i]: result.ok ? { status: "loaded", approvedCount: result.data } : { status: "error", message: result.error },
    }));
  }

  return (
    <div className="mt-3 flex flex-col gap-3">
      {rules.map((r, i) => {
        const minApprovals = Number(r.minApprovals);
        const s = statusByIndex[i] ?? { status: "idle" };
        return (
          // eslint-disable-next-line react/no-array-index-key
          <div key={i} className="rounded-md border border-theme-surface-border p-3">
            <div className="flex flex-wrap items-end gap-3">
              <label>
                <span className={labelClass}>Source</span>
                <select
                  value={r.sourceId}
                  onChange={(e) => onChange(rules.map((rr, idx) => (idx === i ? { ...rr, sourceId: e.target.value } : rr)))}
                  className={inputClass}
                >
                  <option value="" disabled>
                    Select a source…
                  </option>
                  {KNOWN_SOURCES.map((s2) => (
                    <option key={s2.id} value={s2.id}>
                      {s2.label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span className={labelClass}>Tier</span>
                <select
                  value={r.tier}
                  onChange={(e) => onChange(rules.map((rr, idx) => (idx === i ? { ...rr, tier: e.target.value as Tier } : rr)))}
                  className={inputClass}
                >
                  {TIER_OPTIONS.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              </label>
              {groups.length > 1 && (
                <label>
                  <span className={labelClass}>Group</span>
                  <select
                    value={r.groupId ?? ""}
                    onChange={(e) => {
                      const groupId = e.target.value === "" ? undefined : e.target.value;
                      onChange(rules.map((rr, idx) => (idx === i ? { ...rr, groupId } : rr)));
                    }}
                    className={inputClass}
                  >
                    <option value="">Any group</option>
                    {groups.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.label || "(untitled group)"}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                <span className={labelClass}>Min approvals to graduate</span>
                <input
                  type="number"
                  value={r.minApprovals}
                  onChange={(e) => onChange(rules.map((rr, idx) => (idx === i ? { ...rr, minApprovals: e.target.value } : rr)))}
                  className={inputClass}
                />
              </label>
              <label>
                <span className={labelClass}>24-hour application cap (all channels)</span>
                <input
                  type="number"
                  value={r.dailyCap}
                  onChange={(e) => onChange(rules.map((rr, idx) => (idx === i ? { ...rr, dailyCap: e.target.value } : rr)))}
                  className={inputClass}
                />
              </label>
              <CheckboxField
                label="Enabled"
                checked={r.enabled}
                onChange={(enabled) => onChange(rules.map((rr, idx) => (idx === i ? { ...rr, enabled } : rr)))}
              />
              <button
                type="button"
                onClick={() => onChange(rules.filter((_, idx) => idx !== i))}
                className="shrink-0 text-xs text-red-600 hover:underline"
              >
                Remove rule
              </button>
            </div>

            <div className="mt-2 flex items-center gap-2">
              <button
                type="button"
                onClick={() => checkStatus(i, r)}
                disabled={r.sourceId.trim() === "" || s.status === "loading"}
                className="text-xs font-medium text-theme-text-dim hover:underline disabled:opacity-50"
              >
                {s.status === "loading" ? "Checking…" : "Check status"}
              </button>
              {s.status === "loaded" && (
                <span
                  className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                    s.approvedCount >= minApprovals
                      ? "bg-green-100 text-green-800"
                      : "bg-slate-100 text-theme-text"
                  }`}
                >
                  {s.approvedCount}/{r.minApprovals || 0} approved —{" "}
                  {s.approvedCount >= minApprovals ? "graduated" : "not yet graduated"}
                </span>
              )}
              {s.status === "error" && <span className="text-xs text-red-700">{s.message}</span>}
            </div>
          </div>
        );
      })}
      <button
        type="button"
        onClick={() => onChange([...rules, defaultAutoFireRule()])}
        className="self-start text-xs font-medium text-theme-text-dim hover:underline"
      >
        + Add rule
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The form
// ---------------------------------------------------------------------------

/**
 * The config-editing form (`config-editing-ui` story). Receives the already
 * pre-populated (or blank, for first-run) `Config` from the Server Component
 * parent (src/app/config/page.tsx) and owns all editing state client-side,
 * submitting the whole document via `saveConfigAction` (src/app/config/actions.ts)
 * on Save — the same `{ok,error}` Server Action convention
 * `updateGigStatusAction` established (src/app/actions.ts).
 */
/** config-dashboard-and-section-pages story: each real /config/<section> route mounts this SAME component with a different activeSection, so only that one section's <section> block (already individually wrapped below) renders — the field logic/validation/draft state itself is unchanged, this only changes what's visible per route. */
/** "match-quality" and "rank-buckets" are real CONFIG_SECTIONS entries but are NEVER routed through THIS component — see [section]/page.tsx's own branch and match-quality-client.tsx/rank-bucket-client.tsx's own header comments for why: the owner's explicit direction was small, standalone settings surfaces, not more additions to this file. */
export type ConfigSection = "profile" | "sources" | "accounts" | "groups" | "schedule" | "automation" | "appearance" | "match-quality" | "rank-buckets" | "mail";

/**
 * Real bug, live-reproduced 2026-09-10 (owner's own BTG dogfood session):
 * every Server Action Capture Login goes through (startCaptureAction,
 * resolveEmbeddedCaptureLoginUrlAction) reads the SAVED config.json
 * (readRawConfig()), never this page's in-memory draft state — a source
 * added via "Add from a preset" but not yet persisted via "Save config"
 * genuinely has no loginUrl on disk yet. The server action's own error in
 * that case ("no login URL registered... see src/lib/sources/origins.ts")
 * is aimed at a developer, not the person who just clicked a button.
 *
 * Exported (not just inlined in handleStartCapture) so this exact
 * condition is directly unit-testable without rendering the component —
 * this repo's established convention for a Client Component's own pure
 * logic (see today-client.tsx's resolveGigDetailSelection() or
 * dashboard-filter.ts's own header comment). `initialSources` is this
 * page's own server-loaded, persisted config's sources — the ONE place
 * "saved vs. still-only-in-the-draft" is actually visible, since a Server
 * Action itself has no notion of an unsaved draft at all.
 */
export function isSourceSaved(initialSources: readonly SourceConfig[], sourceId: string): boolean {
  return initialSources.some((s) => s.id === sourceId);
}

export function ConfigClient({
  initial,
  portunusAvailable,
  sessionReadiness,
  sourcesWithOpenIssues: sourcesWithOpenIssuesList,
  trackerSourceIds = [],
  accountOffers = [],
  activeSection,
}: {
  initial: Config;
  portunusAvailable: boolean;
  sessionReadiness: Record<string, SessionReadiness>;
  sourcesWithOpenIssues: string[];
  trackerSourceIds?: string[];
  /** PANT-1941: saved sources whose platform has no account entry yet. */
  accountOffers?: AccountOffer[];
  activeSection: ConfigSection;
}) {
  const sourcesWithOpenIssues = new Set(sourcesWithOpenIssuesList);
  const [draft, setDraft] = useState<DraftConfig>(() => configToDraft(initial));
  // multi-group-architecture epic, Slice 2. The group currently shown in
  // the Needs/Role area section below; falls back to the first group if
  // the selection ever points at a since-deleted id (shouldn't happen —
  // handleRemoveGroup() re-selects immediately — but never crashes if it
  // does).
  const selectedGroup = draft.groups.find((g) => g.id === draft.selectedGroupId) ?? draft.groups[0];

  /** Applies `updater` to the currently-selected group only, leaving every other group untouched. */
  function updateSelectedGroup(updater: (g: DraftGroup) => DraftGroup) {
    setDraft((prev) => ({ ...prev, groups: prev.groups.map((g) => (g.id === prev.selectedGroupId ? updater(g) : g)) }));
  }

  const [newGroupLabel, setNewGroupLabel] = useState("");

  function handleAddGroup() {
    const label = newGroupLabel.trim();
    if (!label) return;
    const group = defaultDraftGroup(label);
    setDraft((prev) => ({ ...prev, groups: [...prev.groups, group], selectedGroupId: group.id }));
    setNewGroupLabel("");
  }

  /** Disabled/hidden when only one group remains — ConfigSchema requires at least one, same invariant this form must never let the user violate client-side. Also scrubs the removed id out of every source's groupIds, so a stale reference never lingers invisibly (the checkbox UI only ever renders CURRENT groups). */
  function handleRemoveGroup(groupId: string) {
    setDraft((prev) => {
      if (prev.groups.length <= 1) return prev;
      const groups = prev.groups.filter((g) => g.id !== groupId);
      const sources = prev.sources.map((s) => (s.groupIds ? { ...s, groupIds: s.groupIds.filter((id) => id !== groupId) } : s));
      const selectedGroupId = prev.selectedGroupId === groupId ? (groups[0]?.id ?? "") : prev.selectedGroupId;
      return { ...prev, groups, sources, selectedGroupId };
    });
  }

  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  // Gmail OAuth callback banner (email-digest-ingestion epic,
  // gmail-connect-ui story) -- the /api/oauth/gmail/callback route
  // redirects back here with ?gmailConnected=1 or ?gmailError=<code>. Read
  // ONCE on mount, then strip the query param via history.replaceState so
  // a page refresh doesn't re-show the banner. Deliberately plain
  // window.location (not next/navigation's useSearchParams()) -- this page
  // has no Suspense boundary around it and a one-time mount read doesn't
  // need App Router's search-params plumbing.
  const [gmailBanner, setGmailBanner] = useState<{ kind: "connected"; sourceId: string } | { kind: "error"; code: string } | null>(null);
  // Which gmail-digest sourceIds appear connected -- CLIENT-SIDE ONLY, a
  // known v1 gap: there's no checkGmailConnectionAction to ask the server
  // "is this actually still connected" on load, so a page refresh loses
  // this UI state even though the real stored token is untouched. The
  // Connect/Disconnect buttons still work correctly either way; this only
  // affects whether the row LOOKS connected after a refresh.
  const [gmailConnectedSourceIds, setGmailConnectedSourceIds] = useState<Set<string>>(new Set());
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const connectedSourceId = params.get("gmailConnected");
    const errorCode = params.get("gmailError");
    if (!connectedSourceId && !errorCode) return;

    if (connectedSourceId) {
      setGmailBanner({ kind: "connected", sourceId: connectedSourceId });
      setGmailConnectedSourceIds((prev) => new Set(prev).add(connectedSourceId));
    } else {
      setGmailBanner({ kind: "error", code: errorCode! });
    }
    params.delete("gmailConnected");
    params.delete("gmailError");
    const newSearch = params.toString();
    window.history.replaceState(null, "", newSearch ? `${window.location.pathname}?${newSearch}` : window.location.pathname);
  }, []);

  // "Start from a template" (role-templates story) — pure client-side draft
  // state, no Server Action involved. Applying OVERWRITES whatever's
  // currently in coreTitles/keywords/redKeywords with no confirmation
  // dialog: decided v1 behavior (see ROLE_TEMPLATES's design discussion),
  // trivially re-editable before Save.
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(ROLE_TEMPLATES[0]?.id ?? "");

  function handleApplyTemplate() {
    const template = ROLE_TEMPLATES.find((t) => t.id === selectedTemplateId);
    if (!template) return;
    updateSelectedGroup((g) => ({
      ...g,
      roleArea: {
        enabled: true,
        coreTitles: [...template.config.coreTitles],
        keywords: [...template.config.keywords],
        redKeywords: [...template.config.redKeywords],
      },
    }));
  }

  // ats-navigator epic, config-add-source-presets story — a preset picker
  // for the "Add source" flow, same pure-client-side "select id, click
  // Apply" shape as handleApplyTemplate() above, one layer over: this
  // APPENDS a new DraftSource (never overwrites an existing one) built by
  // sourceConfigFromPreset() (source-presets.ts) — the SAME preset-to-
  // SourceConfig conversion agent-chat's add_source tool uses (chat-
  // guided-source-onboarding story), one implementation not two — then
  // through sourceToDraft(), the SAME SourceConfig->DraftSource conversion
  // every saved source already goes through on load.
  const [selectedSourcePresetId, setSelectedSourcePresetId] = useState<string>(SOURCE_PRESETS[0]?.id ?? "");

  function handleAddSourceFromPreset() {
    const preset = SOURCE_PRESETS.find((p) => p.id === selectedSourcePresetId);
    if (!preset) return;
    setDraft((prev) => {
      const source = sourceConfigFromPreset(
        preset,
        prev.sources.map((s) => s.id),
      );
      return { ...prev, sources: [...prev.sources, sourceToDraft(source)] };
    });
  }

  // "+ Add custom source" (dynamic-onboarding-ux-fixes story) -- a one-click
  // sibling to "+ Add source (blank)" below: same array-append shape, but
  // with isCustom already true and a starter "url" settings pair, so a
  // brand-new user reaches the LLM-driven, any-site source path without
  // first having to discover and check the separate "Custom (LLM)"
  // checkbox by hand. Tracks which row to auto-focus the URL value input
  // for (see SettingsEditor's focusValueKey prop below).
  const [focusUrlForSourceIndex, setFocusUrlForSourceIndex] = useState<number | null>(null);

  function handleAddCustomSource() {
    setFocusUrlForSourceIndex(draft.sources.length);
    setDraft({
      ...draft,
      sources: [...draft.sources, { id: "", enabled: true, isCustom: true, isGmailDigest: false, settings: [{ key: "url", value: "" }] }],
    });
  }

  // "+ Add email digest source" (one-click-add-gmail-digest-source story) --
  // the identical one-click sibling for the Gmail-digest path: same
  // array-append shape as handleAddCustomSource() above, but with
  // isGmailDigest already true (and no starter settings pair, matching what
  // the "Gmail digest" checkbox's own onChange does when toggled on by
  // hand -- digestSenders/clientId/clientSecret all have their own
  // defaults or are supplied via the "Connect Gmail" OAuth flow below), so
  // the owner goes straight to naming the source and clicking "Connect
  // Gmail" instead of first discovering and checking the checkbox.
  function handleAddGmailDigestSource() {
    setDraft({
      ...draft,
      sources: [...draft.sources, { id: "", enabled: true, isCustom: false, isGmailDigest: true, settings: [] }],
    });
  }

  // Session-capture state, keyed by source row index — deliberately separate
  // from `draft`/`isPending` above: capture actions are independent,
  // per-row, user-driven flows that don't submit the whole form. See the
  // "Session capture" section above for `CaptureUIState`.
  const [captureState, setCaptureState] = useState<Record<number, CaptureUIState>>({});

  function setRowCapture(i: number, next: CaptureUIState) {
    setCaptureState((prev) => ({ ...prev, [i]: next }));
  }

  // true-embedded-browser epic, embedded-capture-login-flow story. Which
  // EmbeddedCaptureControl instance (per-source rows keyed `row-<i>`, or
  // the shared Google connection row keyed "google") currently owns the
  // single, app-wide embedded webview -- see that component's own header
  // comment for why only one can be active at a time.
  const [activeEmbeddedCaptureKey, setActiveEmbeddedCaptureKey] = useState<string | null>(null);

  function handleEmbeddedCaptured(i: number, sourceId: string, result: { backend: "local"; path: string } | { backend: "portunus" }) {
    if (result.backend !== "local") return;
    // Same "fold the captured path into this row's draft settings too" fix
    // handleFinishCapture() already applies -- otherwise a later "Save
    // config" click would silently overwrite it with the in-memory draft's
    // stale value. `sourceId` is accepted for parity with the real-chrome
    // path's own signature even though it's unused here (the row index is
    // sufficient to locate the draft entry) -- keeps both handlers'
    // call shape symmetric for anyone reading them side by side.
    void sourceId;
    setDraft((prev) => ({
      ...prev,
      sources: prev.sources.map((s, idx) =>
        idx === i ? { ...s, settings: upsertSettingPair(s.settings, "sessionStatePath", result.path) } : s,
      ),
    }));
  }

  async function handleStartCapture(i: number, sourceId: string) {
    // See isSourceSaved()'s own doc comment for the real bug this guards
    // against.
    if (!isSourceSaved(initial.sources, sourceId)) {
      setRowCapture(i, { status: "error", message: "Save config first, then try Capture login again — this source hasn't been saved yet." });
      return;
    }
    setRowCapture(i, { status: "starting" });
    const result = await startCaptureAction(sourceId);
    if (!result.ok) {
      setRowCapture(i, { status: "error", message: result.error });
      return;
    }
    setRowCapture(i, { status: "waiting", captureId: result.data.captureId, sourceId });
  }

  async function handleFinishCapture(i: number, captureId: string, sourceId: string) {
    setRowCapture(i, { status: "finishing", captureId, sourceId });
    const result = await finishCaptureAction(captureId, sourceId);
    if (!result.ok) {
      // Show the SPECIFIC error finishCaptureAction/finishCapture() returned
      // (e.g. the zero-cookies sanity check message) — never a generic
      // "capture failed" string.
      setRowCapture(i, { status: "error", message: result.error });
      return;
    }
    if (result.data.backend === "portunus") {
      // The session now lives in Portunus, keyed by this source's id — there
      // is no local path to fold into settings (settings.sessionBackend is
      // already "portunus", which is how finishCaptureAction() knew to use
      // this backend in the first place).
      setRowCapture(i, { status: "success-portunus" });
      return;
    }

    // Captured narrower into a local (rather than reading result.data.path
    // again below) since TypeScript's discriminant narrowing above doesn't
    // carry through into the setDraft() closure.
    const path = result.data.path;

    // Fold the captured path into this row's draft settings too, not just
    // on disk — otherwise a later "Save config" click (which resubmits the
    // WHOLE `sources` section) would silently overwrite the just-auto-written
    // sessionStatePath with whatever the in-memory draft still had, undoing
    // this action's own write.
    setDraft((prev) => ({
      ...prev,
      sources: prev.sources.map((s, idx) =>
        idx === i ? { ...s, settings: upsertSettingPair(s.settings, "sessionStatePath", path) } : s,
      ),
    }));
    setRowCapture(i, { status: "success", path });
  }

  async function handleCancelCapture(i: number, captureId: string, sourceId: string) {
    setRowCapture(i, { status: "cancelling", captureId, sourceId });
    const result = await cancelCaptureAction(captureId);
    if (!result.ok) {
      setRowCapture(i, { status: "error", message: result.error });
      return;
    }
    setRowCapture(i, { status: "idle" });
  }

  // Shared Google connection (oauth-session-capture-v2 epic,
  // google-sso-session-persistence story) — deliberately its OWN state, NOT
  // keyed by row index like `captureState` above: this isn't a per-source
  // row, it's a single shared connection reused across every source in
  // SOURCES_OFFERING_GOOGLE_SSO. Reuses the SAME <CaptureLoginControl>
  // component (sourceId="google") for the waiting/finishing/cancelling UI —
  // one real capture mechanism, two callers, never a second component.
  const [googleCaptureState, setGoogleCaptureState] = useState<CaptureUIState>({ status: "idle" });
  const [googleConnected, setGoogleConnected] = useState<boolean | undefined>(undefined);

  useEffect(() => {
    void getGoogleConnectionStatusAction().then((result) => {
      if (result.ok) setGoogleConnected(result.data.connected);
    });
  }, []);

  async function handleStartGoogleCapture() {
    setGoogleCaptureState({ status: "starting" });
    const result = await startGoogleCaptureAction();
    if (!result.ok) {
      setGoogleCaptureState({ status: "error", message: result.error });
      return;
    }
    setGoogleCaptureState({ status: "waiting", captureId: result.data.captureId, sourceId: "google" });
  }

  async function handleFinishGoogleCapture(captureId: string) {
    setGoogleCaptureState({ status: "finishing", captureId, sourceId: "google" });
    const result = await finishGoogleCaptureAction(captureId);
    if (!result.ok) {
      setGoogleCaptureState({ status: "error", message: result.error });
      return;
    }
    setGoogleCaptureState({ status: "success-portunus" });
    setGoogleConnected(true);
  }

  async function handleCancelGoogleCapture(captureId: string) {
    setGoogleCaptureState({ status: "cancelling", captureId, sourceId: "google" });
    const result = await cancelGoogleCaptureAction(captureId);
    if (!result.ok) {
      setGoogleCaptureState({ status: "error", message: result.error });
      return;
    }
    setGoogleCaptureState({ status: "idle" });
  }

  // "Check if I'm ready" readiness state (oauth-session-capture-v2 epic,
  // llm-capture-readiness-check story) — deliberately its OWN state map,
  // separate from `captureState` above: a readiness check is advisory and
  // fully independent of the waiting/finishing/cancelling lifecycle (see
  // this story's design_decisions — it must never gate or auto-trigger
  // "I'm done"), so it never touches `captureState` itself.
  const [readinessState, setReadinessState] = useState<Record<number, ReadinessUIState>>({});

  async function handleCheckReadiness(i: number, captureId: string, sourceId: string) {
    setReadinessState((prev) => ({ ...prev, [i]: { status: "checking" } }));
    const result = await checkCaptureReadinessAction(captureId, sourceId);
    if (!result.ok) {
      setReadinessState((prev) => ({ ...prev, [i]: { status: "error", message: result.error } }));
      return;
    }
    setReadinessState((prev) => ({ ...prev, [i]: { status: "done", ready: result.data.ready, note: result.data.note } }));
  }

  // "Test extraction now" preview (llm-custom-sources epic,
  // custom-source-pagination-and-ui story) — own state, own row-keyed map,
  // same convention as readinessState above. Writes nothing to config.json
  // (see testCustomSourceExtractionAction's own doc comment).
  const [testExtractionState, setTestExtractionState] = useState<
    Record<number, { status: "idle" } | { status: "testing" } | { status: "done"; count: number; titles: string[] } | { status: "error"; message: string }>
  >({});

  async function handleTestExtraction(i: number, source: DraftSource) {
    setTestExtractionState((prev) => ({ ...prev, [i]: { status: "testing" } }));
    const settings = pairsToSettings(source.settings) ?? {};
    const url = typeof settings.url === "string" ? settings.url : "";
    const hint = typeof settings.hint === "string" ? settings.hint : undefined;
    const customAuth = settings.customAuth === "browser-session" ? "browser-session" : "none";
    const sessionStatePath = typeof settings.sessionStatePath === "string" ? settings.sessionStatePath : undefined;
    // A found bug, live-verified against a real browser-session preset
    // (Gun.io) in a real installed build: this preview action's synthetic
    // SourceConfig never included allowedOrigins at all, so
    // resolveAllowedOrigins() (origins.ts) always rejected it with "no
    // origin allowlist registered" for ANY preset relying on
    // settings.allowedOrigins (every non-hand-written-adapter
    // browser-session source: Indeed, Catalant, Gun.io, Shiny) — the
    // static SOURCE_ORIGINS registry lookup it falls back to only covers
    // gofractional.ts/ateam.ts/wellfound.ts's own hand-written ids.
    const allowedOrigins = Array.isArray(settings.allowedOrigins) && settings.allowedOrigins.every((o) => typeof o === "string") ? (settings.allowedOrigins as string[]) : undefined;

    const result = await testCustomSourceExtractionAction(source.id, url, hint, customAuth, sessionStatePath, allowedOrigins);
    if (!result.ok) {
      setTestExtractionState((prev) => ({ ...prev, [i]: { status: "error", message: result.error } }));
      return;
    }
    setTestExtractionState((prev) => ({ ...prev, [i]: { status: "done", count: result.data.count, titles: result.data.titles } }));
  }

  // Connect/Disconnect Gmail (email-digest-ingestion epic,
  // gmail-connect-ui story) -- own state, own row-keyed map, same
  // convention as testExtractionState above.
  const [gmailConnectState, setGmailConnectState] = useState<
    Record<number, { status: "idle" } | { status: "connecting" } | { status: "disconnecting" } | { status: "error"; message: string }>
  >({});

  async function handleConnectGmail(i: number, sourceId: string) {
    setGmailConnectState((prev) => ({ ...prev, [i]: { status: "connecting" } }));
    const result = await startGmailOAuthAction(sourceId);
    if (!result.ok) {
      setGmailConnectState((prev) => ({ ...prev, [i]: { status: "error", message: result.error } }));
      return;
    }
    // A real top-level navigation -- Google's consent screen can't render
    // inside a Server Action's response.
    window.location.href = result.data.authorizationUrl;
  }

  async function handleDisconnectGmail(i: number, sourceId: string) {
    setGmailConnectState((prev) => ({ ...prev, [i]: { status: "disconnecting" } }));
    const result = await disconnectGmailAction(sourceId);
    if (!result.ok) {
      setGmailConnectState((prev) => ({ ...prev, [i]: { status: "error", message: result.error } }));
      return;
    }
    setGmailConnectedSourceIds((prev) => {
      const next = new Set(prev);
      next.delete(sourceId);
      return next;
    });
    setGmailConnectState((prev) => ({ ...prev, [i]: { status: "idle" } }));
  }

  // product-review-followups epic, gmail-oauth-reuse-via-portunus story --
  // owner's own words: "the gmail oauth SHOULD be able to be re-used
  // across the board... that should be an easy option to just assign it."
  // Deliberately a SEPARATE state map from gmailConnectState above (a
  // fetch-then-pick flow, not a single connecting/disconnecting toggle).
  const [gmailAssignState, setGmailAssignState] = useState<
    Record<
      number,
      | { status: "idle" }
      | { status: "loading" }
      | { status: "picking"; options: ConnectedGmailSource[] }
      | { status: "assigning"; fromSourceId: string }
      | { status: "error"; message: string }
    >
  >({});

  async function handleShowAssignOptions(i: number, sourceId: string) {
    setGmailAssignState((prev) => ({ ...prev, [i]: { status: "loading" } }));
    const result = await listConnectedGmailSourcesAction(sourceId);
    if (!result.ok) {
      setGmailAssignState((prev) => ({ ...prev, [i]: { status: "error", message: result.error } }));
      return;
    }
    setGmailAssignState((prev) => ({ ...prev, [i]: { status: "picking", options: result.data } }));
  }

  async function handleAssignGmailConnection(i: number, fromSourceId: string, toSourceId: string) {
    setGmailAssignState((prev) => ({ ...prev, [i]: { status: "assigning", fromSourceId } }));
    const result = await assignGmailConnectionAction(fromSourceId, toSourceId);
    if (!result.ok) {
      setGmailAssignState((prev) => ({ ...prev, [i]: { status: "error", message: result.error } }));
      return;
    }
    setGmailConnectedSourceIds((prev) => new Set(prev).add(toSourceId));
    setGmailAssignState((prev) => ({ ...prev, [i]: { status: "idle" } }));
  }

  // -- LLM API key ("resume-link-ui" story, generalized by llm-provider-harness) --
  // Writes straight to .env via setLlmApiKeyAction, independent of
  // draft/Save — see design_decisions in
  // .pHive/epics/profile-overview-ingestion/stories/resume-link-ui.yaml.
  // The PROVIDER field (draft.llmProvider) is part of the draft/Save flow
  // like any other config field -- only the raw key value itself bypasses
  // it, same as before this epic.
  const [apiKeyValue, setApiKeyValue] = useState("");
  const [apiKeyState, setApiKeyState] = useState<ApiKeyUIState>({ status: "idle" });

  async function handleSetApiKey() {
    setApiKeyState({ status: "saving" });
    const formData = new FormData();
    formData.set("provider", draft.llmProvider);
    formData.set("apiKey", apiKeyValue);
    const result = await setLlmApiKeyAction(formData);
    if (!result.ok) {
      setApiKeyState({ status: "error", message: result.error });
      return;
    }
    setApiKeyState({ status: "success" });
  }

  // -- Extract from resume/link ("resume-link-ui" story) -------------------
  // Populates DRAFT profile.roles/skills only, MERGED (not replaced) via
  // mergeDedupe() — never auto-applied, never persisted until the user's
  // own Save click below.
  const [resumeFile, setResumeFile] = useState<File | null>(null);
  const [linksText, setLinksText] = useState("");
  const [extractState, setExtractState] = useState<ExtractUIState>({ status: "idle" });
  // resume-store-multi-resume-and-tailoring story: one status per stored
  // resume id (each row's own "Remove" button), same keyed-by-id pattern
  // gmailAssignState above already uses for per-source-row status.
  const [removeResumeState, setRemoveResumeState] = useState<Record<string, RemoveResumeUIState>>({});

  function handleResumeFileChange(e: ChangeEvent<HTMLInputElement>) {
    setResumeFile(e.target.files?.[0] ?? null);
  }

  async function handleExtract() {
    setExtractState({ status: "extracting" });
    const formData = new FormData();
    if (resumeFile) formData.set("resumeFile", resumeFile);
    formData.set("links", linksText);

    const result = await extractProfileFromResumeAction(formData);
    if (!result.ok) {
      setExtractState({ status: "error", message: result.error });
      return;
    }

    // Merge, never replace — extracted roles/skills are additive enrichment
    // of whatever's already in the draft (which may itself hold unsaved
    // hand-edits), deliberately unlike role-templates' overwrite-on-apply.
    // The new resume record is APPENDED to draft.applyProfile.resumes too
    // (not just shown as a status message) — this action already wrote it
    // to config.json directly, and draft needs to reflect that NOW so a
    // later "Save config" click (built from draft, see draftToEdits())
    // doesn't overwrite applyProfile with a stale, pre-upload resumes list
    // that drops it — same "keep draft and disk in sync after a direct
    // write" discipline upsertSettingPair()'s own doc comment documents
    // for Capture Login.
    setDraft((prev) => ({
      ...prev,
      profile: {
        ...prev.profile,
        roles: mergeDedupe(prev.profile.roles, result.data.roles),
        skills: mergeDedupe(prev.profile.skills, result.data.skills),
      },
      applyProfile: result.data.resume ? { ...prev.applyProfile, resumes: [...prev.applyProfile.resumes, result.data.resume] } : prev.applyProfile,
    }));
    setExtractState({
      status: "success",
      warnings: result.data.warnings,
      resumeSaved: result.data.resumeSaved,
      resumeSaveError: result.data.resumeSaveError,
    });
    setResumeFile(null);
  }

  async function handleRemoveResume(resumeId: string) {
    setRemoveResumeState((prev) => ({ ...prev, [resumeId]: { status: "removing" } }));
    const result = await removeResumeAction(resumeId);
    if (!result.ok) {
      setRemoveResumeState((prev) => ({ ...prev, [resumeId]: { status: "error", message: result.error } }));
      return;
    }
    setDraft((prev) => ({ ...prev, applyProfile: { ...prev.applyProfile, resumes: prev.applyProfile.resumes.filter((r) => r.id !== resumeId) } }));
    setRemoveResumeState((prev) => ({ ...prev, [resumeId]: { status: "idle" } }));
  }

  // deep-dive-audit-and-testing-framework epic, clean-and-guard-profile-
  // data-quality story: a WARNING, never a save-blocker -- a title-like
  // phrase genuinely also being a real skill is rare but possible, so the
  // owner decides, save is never prevented. See profile-data-quality.ts's
  // own header comment for the live-verified contamination this catches.
  const roleSkillOverlap = useMemo(
    () => findRoleSkillOverlap(draft.profile.roles, draft.profile.skills),
    [draft.profile.roles, draft.profile.skills],
  );

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSavedAt(null);
    const edits = draftToEdits(draft);
    startTransition(async () => {
      const result = await saveConfigAction(edits);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      // Resync the form with the server's validated, written document —
      // e.g. a source added with a blank id/settings row got dropped.
      // Preserves the current selection by id when it still exists after
      // save (it always should — saveConfig() never drops a group this
      // form itself sent), falling back to the first group otherwise.
      const selectedGroupId = draft.selectedGroupId;
      setDraft({ ...configToDraft(result.data), selectedGroupId: result.data.groups.some((g) => g.id === selectedGroupId) ? selectedGroupId : (result.data.groups[0]?.id ?? "") });
      setSavedAt(Date.now());
    });
  }

  return (
    <form onSubmit={handleSubmit} className="mt-6 flex flex-col gap-6">
      {error && (
        <div
          role="alert"
          className="whitespace-pre-wrap rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800"
        >
          {error}
        </div>
      )}
      {savedAt && !error && (
        <div role="status" className="rounded-md border border-green-300 bg-green-50 p-3 text-sm text-green-800">
          Saved.
        </div>
      )}
      {gmailBanner?.kind === "connected" && (
        <div role="status" className="rounded-md border border-green-300 bg-green-50 p-3 text-sm text-green-800">
          Gmail connected.
        </div>
      )}
      {gmailBanner?.kind === "error" && (
        <div role="alert" className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          Gmail connection failed ({gmailBanner.code}). See docs/gmail-oauth-setup.md, or try again.
        </div>
      )}

      {activeSection === "profile" && (
      <section className={sectionClass}>
        <h2 className="text-lg font-semibold text-theme-text">Profile</h2>
        <div className="mt-3 flex flex-col gap-3">
          <label>
            <span className={labelClass}>Name</span>
            <input
              type="text"
              value={draft.profile.name}
              onChange={(e) => setDraft({ ...draft, profile: { ...draft.profile, name: e.target.value } })}
              className={inputClass}
            />
          </label>
          <StringListEditor
            label="Roles"
            values={draft.profile.roles}
            onChange={(roles) => setDraft({ ...draft, profile: { ...draft.profile, roles } })}
            placeholder="e.g. Fractional CTO"
          />
          <StringListEditor
            label="Skills"
            values={draft.profile.skills}
            onChange={(skills) => setDraft({ ...draft, profile: { ...draft.profile, skills } })}
            placeholder="e.g. TypeScript"
          />
          {roleSkillOverlap.length > 0 && (
            <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
              {roleSkillOverlap.length === 1
                ? `"${roleSkillOverlap[0]}" appears in both Roles and Skills — probably a role title that landed in the wrong field.`
                : `These appear in both Roles and Skills — probably role titles that landed in the wrong field: ${roleSkillOverlap.map((s) => `"${s}"`).join(", ")}.`}{" "}
              You can still save as-is; this is just a heads-up.
            </div>
          )}
          <label>
            <span className={labelClass}>Timezone</span>
            <input
              type="text"
              value={draft.profile.timezone}
              onChange={(e) => setDraft({ ...draft, profile: { ...draft.profile, timezone: e.target.value } })}
              placeholder="e.g. America/Chicago"
              className={inputClass}
            />
          </label>

          <CheckboxField
            label="Set a home base (optional)"
            checked={draft.profile.homeBaseEnabled}
            onChange={(homeBaseEnabled) => setDraft({ ...draft, profile: { ...draft.profile, homeBaseEnabled } })}
          />
          {draft.profile.homeBaseEnabled && (
            <div className="grid grid-cols-3 gap-2 pl-5">
              <label>
                <span className={labelClass}>City</span>
                <input
                  type="text"
                  value={draft.profile.homeBaseCity}
                  onChange={(e) =>
                    setDraft({ ...draft, profile: { ...draft.profile, homeBaseCity: e.target.value } })
                  }
                  className={inputClass}
                />
              </label>
              <label>
                <span className={labelClass}>Latitude</span>
                <input
                  type="number"
                  step="any"
                  value={draft.profile.homeBaseLat}
                  onChange={(e) =>
                    setDraft({ ...draft, profile: { ...draft.profile, homeBaseLat: e.target.value } })
                  }
                  className={inputClass}
                />
              </label>
              <label>
                <span className={labelClass}>Longitude</span>
                <input
                  type="number"
                  step="any"
                  value={draft.profile.homeBaseLng}
                  onChange={(e) =>
                    setDraft({ ...draft, profile: { ...draft.profile, homeBaseLng: e.target.value } })
                  }
                  className={inputClass}
                />
              </label>
            </div>
          )}

          <div className="mt-2 border-t border-theme-surface-border pt-3">
            <span className={labelClass}>LLM provider &amp; credential</span>
            <p className="text-xs text-theme-text-dim">
              This choice saves with this form&rsquo;s Save button below.
            </p>
            <div className="mt-1 flex gap-4 text-sm text-theme-text">
              {(
                [
                  { id: "api-key", label: "API key" },
                  { id: "claude-code-harness", label: "Claude Code (local subscription)" },
                ] as const
              ).map((k) => (
                <label key={k.id} className="flex items-center gap-1.5">
                  <input
                    type="radio"
                    name="llmCredentialKind"
                    checked={draft.llmCredentialKind === k.id}
                    onChange={() => setDraft({ ...draft, llmCredentialKind: k.id })}
                  />
                  {k.label}
                </label>
              ))}
            </div>

            {draft.llmCredentialKind === "claude-code-harness" ? (
              <p className="mt-2 text-xs text-theme-text-dim">
                Uses your local, already-authenticated <code>claude</code> CLI (Claude Code) — no API key
                needed here. Requires the <code>claude</code> CLI to be installed and signed in on this
                machine (run <code>claude</code> once outside gigradar to check). No credential value is
                ever read, stored, or sent by gigradar in this mode.
              </p>
            ) : (
              <>
                <p className="text-xs text-theme-text-dim">
                  The API key itself writes directly to <code>.env</code> (encrypted at rest) — not{" "}
                  <code>config.json</code> — and saves immediately, separately from Save.
                </p>
                <div className="mt-1 flex gap-4 text-sm text-theme-text">
                  {(
                    [
                      { id: "anthropic", label: "Anthropic" },
                      { id: "openai", label: "OpenAI" },
                      { id: "google", label: "Google" },
                    ] as const
                  ).map((p) => (
                    <label key={p.id} className="flex items-center gap-1.5">
                      <input
                        type="radio"
                        name="llmProvider"
                        checked={draft.llmProvider === p.id}
                        onChange={() => setDraft({ ...draft, llmProvider: p.id })}
                      />
                      {p.label}
                    </label>
                  ))}
                </div>
                <div className="mt-1 flex gap-2">
                  <input
                    type="password"
                    value={apiKeyValue}
                    onChange={(e) => setApiKeyValue(e.target.value)}
                    placeholder={PROVIDER_KEY_PLACEHOLDERS[draft.llmProvider]}
                    autoComplete="off"
                    className={inputClass}
                  />
                  <button
                    type="button"
                    onClick={handleSetApiKey}
                    disabled={apiKeyState.status === "saving" || apiKeyValue.trim() === ""}
                    className={`shrink-0 ${captureButtonClass}`}
                  >
                    {apiKeyState.status === "saving" ? "Saving…" : "Save credential"}
                  </button>
                </div>
                {apiKeyState.status === "success" && (
                  <p role="status" className="mt-1 text-xs text-green-700">
                    Credential saved to .env.
                  </p>
                )}
                {apiKeyState.status === "error" && (
                  <p role="alert" className="mt-1 text-xs text-red-700">
                    {apiKeyState.message}
                  </p>
                )}
              </>
            )}
          </div>

          <div className="border-t border-theme-surface-border pt-3">
            <span className={labelClass}>Extract from resume/link</span>
            <p className="text-xs text-theme-text-dim">
              Sends the resume and/or link content to Anthropic&rsquo;s API using the key above. Extracted
              roles/skills are MERGED into the Roles/Skills fields above (existing entries are kept, never
              overwritten) — review and edit as needed, nothing is saved until you click &ldquo;Save
              config&rdquo; below. GitHub profiles and personal portfolio/blog links work well; LinkedIn
              links are not reliably supported (bot-walled against unauthenticated fetches). Uploading a
              resume also saves it (encrypted) so gigradar can reuse it later — e.g. a real ATS-format check
              in prep packets, or the co-pilot's resume-vs-gig fit comparison once you have 2+ on file —
              without asking you to re-upload every time. Each upload ADDS a new stored resume; nothing is
              overwritten, so you can keep a general resume alongside role-specific tailored versions.
            </p>
            {draft.applyProfile.resumes.length > 0 && (
              <ul className="mt-2 flex flex-col gap-1.5">
                {draft.applyProfile.resumes.map((r) => {
                  const rowState = removeResumeState[r.id] ?? { status: "idle" as const };
                  return (
                    <li
                      key={r.id}
                      className="flex items-center gap-2 rounded-md border border-theme-surface-border bg-theme-surface-raised px-3 py-2 text-xs text-theme-text"
                    >
                      <span role="status" className="flex-1 truncate">
                        {r.label} <span className="text-theme-text-dim">— uploaded {new Date(r.uploadedAt).toLocaleDateString()}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => handleRemoveResume(r.id)}
                        disabled={rowState.status === "removing"}
                        className="shrink-0 font-medium text-red-600 hover:underline disabled:opacity-50"
                      >
                        {rowState.status === "removing" ? "Removing…" : "Remove"}
                      </button>
                      {rowState.status === "error" && (
                        <span role="alert" className="text-red-700">
                          {rowState.message}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {draft.applyProfile.enabled && (
              <ResumeRulesEditor
                resumes={draft.applyProfile.resumes}
                rules={draft.applyProfile.resumeRules}
                defaultId={draft.applyProfile.defaultResumeId}
                onChange={(resumeRules, defaultResumeId) => setDraft((previous) => ({
                  ...previous,
                  applyProfile: { ...previous.applyProfile, resumeRules, defaultResumeId },
                }))}
              />
            )}
            <div className="mt-2 flex flex-col gap-2">
              <label>
                <span className={labelClass}>Resume (PDF or plain text)</span>
                <input
                  type="file"
                  accept=".pdf,application/pdf,.txt,text/plain"
                  onChange={handleResumeFileChange}
                  className={inputClass}
                />
              </label>
              <label>
                <span className={labelClass}>Links (one per line)</span>
                <textarea
                  value={linksText}
                  onChange={(e) => setLinksText(e.target.value)}
                  placeholder={"https://github.com/yourhandle\nhttps://yourportfolio.dev"}
                  rows={3}
                  className={inputClass}
                />
              </label>
              <button
                type="button"
                onClick={handleExtract}
                disabled={extractState.status === "extracting" || (!resumeFile && linksText.trim() === "")}
                className={`self-start ${captureButtonClass}`}
              >
                {extractState.status === "extracting" ? "Extracting…" : "Extract from resume/link"}
              </button>
            </div>
            {extractState.status === "success" && (
              <div className="mt-2">
                <p role="status" className="text-xs text-green-700">
                  Extracted roles/skills merged into the fields above — review, edit, then Save.
                </p>
                {extractState.resumeSaved && (
                  <p role="status" className="text-xs text-green-700">
                    Resume saved.
                  </p>
                )}
                {extractState.resumeSaveError && (
                  <p role="alert" className="text-xs text-amber-700">
                    {extractState.resumeSaveError}
                  </p>
                )}
                {extractState.warnings.length > 0 && (
                  <ul className="mt-1 flex flex-col gap-0.5">
                    {extractState.warnings.map((w, i) => (
                      // Index keys are acceptable here: this is a fresh,
                      // append-only list rendered once per successful
                      // extraction, never reordered/edited in place.
                      // eslint-disable-next-line react/no-array-index-key
                      <li key={i} role="alert" className="text-xs text-amber-700">
                        {w}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {extractState.status === "error" && (
              <p role="alert" className="mt-1 text-xs text-red-700">
                {extractState.message}
              </p>
            )}
          </div>
        </div>
      </section>
      )}

      {activeSection === "groups" && (
      <section className={sectionClass}>
        <h2 className="text-lg font-semibold text-theme-text">Groups (searches)</h2>
        <p className="text-xs text-theme-text-dim">
          Each group is an independent search with its own Needs/Role area/scoring below — a gig can clear zero,
          one, or several at once, sharing the same tracked-gig pool and the same &ldquo;apply once&rdquo; status.
          Sources are shared across every group by default; scope a source to specific groups in the Sources
          section below.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          {draft.groups.map((g) => (
            <button
              key={g.id}
              type="button"
              onClick={() => setDraft({ ...draft, selectedGroupId: g.id })}
              className={`rounded-md border px-3 py-1.5 text-sm font-medium ${
                g.id === draft.selectedGroupId
                  ? "border-brand-accent bg-brand-accent text-brand-bg"
                  : "border-theme-surface-border text-theme-text hover:bg-theme-surface-raised"
              }`}
            >
              {g.label || "(untitled group)"}
            </button>
          ))}
        </div>
        <div className="mt-3 flex items-end gap-2">
          <label className="flex-1">
            <span className={labelClass}>New group name</span>
            <input
              type="text"
              value={newGroupLabel}
              placeholder="e.g. Drone Photography"
              onChange={(e) => setNewGroupLabel(e.target.value)}
              className={inputClass}
            />
          </label>
          <button type="button" onClick={handleAddGroup} disabled={!newGroupLabel.trim()} className={captureButtonClass}>
            + Add group
          </button>
        </div>
        {selectedGroup && (
          <div className="mt-3 flex items-end gap-2 border-t border-theme-surface-border pt-3">
            <label className="flex-1">
              <span className={labelClass}>Selected group&apos;s name</span>
              <input
                type="text"
                value={selectedGroup.label}
                onChange={(e) => updateSelectedGroup((g) => ({ ...g, label: e.target.value }))}
                className={inputClass}
              />
            </label>
            <button
              type="button"
              onClick={() => handleRemoveGroup(selectedGroup.id)}
              disabled={draft.groups.length <= 1}
              title={draft.groups.length <= 1 ? "At least one group is always required" : "Remove this group"}
              className="rounded-md border border-red-300 px-3 py-1.5 text-xs font-medium text-red-700 transition-colors hover:bg-red-50 disabled:opacity-50"
            >
              Remove group
            </button>
          </div>
        )}
      </section>
      )}

      {selectedGroup && activeSection === "groups" && (
        <section className={sectionClass}>
          <h2 className="text-lg font-semibold text-theme-text">Needs — {selectedGroup.label || "(untitled group)"}</h2>
          <p className="text-xs text-theme-text-dim">
            At least one engagement profile is required — this is the gate's hard constraint set. A gig is checked
            against every profile whose engagement type it matches (a listing can clear more than one); each profile
            has its own rate floor, so e.g. a low-ball full-time salary can be excluded even while a good hourly
            contract rate passes.
          </p>
          <EngagementProfilesEditor
            profiles={selectedGroup.needs.engagementProfiles}
            onChange={(engagementProfiles) => updateSelectedGroup((g) => ({ ...g, needs: { ...g.needs, engagementProfiles } }))}
          />
          <div className="mt-3 flex flex-wrap gap-4">
            <CheckboxField
              label="Fresh-stage listings only"
              checked={selectedGroup.needs.freshStageOnly}
              onChange={(v) => updateSelectedGroup((g) => ({ ...g, needs: { ...g.needs, freshStageOnly: v } }))}
            />
            <CheckboxField
              label="Remote only"
              checked={selectedGroup.needs.remoteOnly}
              onChange={(v) => updateSelectedGroup((g) => ({ ...g, needs: { ...g.needs, remoteOnly: v } }))}
            />
          </div>
        </section>
      )}

      {activeSection === "sources" && (
      <section className={sectionClass}>
        <h2 className="text-lg font-semibold text-theme-text">Google connection</h2>
        <p className="mt-1 text-sm text-theme-text-dim">
          Some sources below (A.Team, Wellfound) offer &ldquo;Continue with Google&rdquo; on their own login page. Capture your
          Google sign-in once here and any of them can reuse it — a lightweight &ldquo;continue as you&rdquo; instead of a full
          password/2FA re-entry every time.
        </p>
        {googleConnected === true && googleCaptureState.status === "idle" && (
          <p role="status" className="mt-2 text-xs text-green-700">
            Connected — re-capture below if it stops working for a source.
          </p>
        )}
        {isTauri() ? (
          <EmbeddedCaptureControl
            sourceId="google"
            isActive={activeEmbeddedCaptureKey === "google"}
            anyActive={activeEmbeddedCaptureKey !== null}
            onActivate={() => setActiveEmbeddedCaptureKey("google")}
            onRelease={() => setActiveEmbeddedCaptureKey(null)}
            onCaptured={() => setGoogleConnected(true)}
          />
        ) : (
          <CaptureLoginControl
            sourceId="google"
            state={googleCaptureState}
            onStart={handleStartGoogleCapture}
            onFinish={() => {
              if (googleCaptureState.status === "waiting") void handleFinishGoogleCapture(googleCaptureState.captureId);
            }}
            onCancel={() => {
              if (googleCaptureState.status === "waiting") void handleCancelGoogleCapture(googleCaptureState.captureId);
            }}
          />
        )}
      </section>
      )}

      {activeSection === "sources" && (
      <section className={sectionClass}>
        <h2 className="text-lg font-semibold text-theme-text">Sources</h2>
        <div className="mt-3 flex flex-col gap-4">
          {draft.sources.map((source, i) => (
            // eslint-disable-next-line react/no-array-index-key
            <div key={i} className="group rounded-md border border-theme-surface-border p-3">
              <div className="flex items-end gap-3">
                <label className="flex-1">
                  <span className={labelClass}>Source</span>
                  {source.isCustom || source.isGmailDigest ? (
                    <input
                      type="text"
                      value={source.id}
                      placeholder="a name you choose, e.g. monster"
                      onChange={(e) => {
                        const id = e.target.value;
                        setDraft({
                          ...draft,
                          sources: draft.sources.map((s, idx) => (idx === i ? { ...s, id } : s)),
                        });
                      }}
                      className={inputClass}
                    />
                  ) : (
                    <select
                      value={source.id}
                      onChange={(e) => {
                        const id = e.target.value;
                        setDraft({
                          ...draft,
                          sources: draft.sources.map((s, idx) => (idx === i ? { ...s, id } : s)),
                        });
                      }}
                      className={inputClass}
                    >
                      <option value="" disabled>
                        Select a source…
                      </option>
                      {KNOWN_SOURCES.map((known) => (
                        <option key={known.id} value={known.id}>
                          {known.label}
                        </option>
                      ))}
                    </select>
                  )}
                </label>
                <SourceStatusBadge
                  source={source}
                  readiness={sessionReadiness[source.id]}
                  hasOpenIssue={sourcesWithOpenIssues.has(source.id)}
                  onStartCapture={() => handleStartCapture(i, source.id)}
                />
                {source.id.trim().length > 0 && <ContextualChatTrigger kind="source" itemKey={source.id} label={source.id} />}
                <CheckboxField
                  label="Enabled"
                  checked={source.enabled}
                  onChange={(enabled) => {
                    setDraft({
                      ...draft,
                      sources: draft.sources.map((s, idx) => (idx === i ? { ...s, enabled } : s)),
                    });
                  }}
                />
                <CheckboxField
                  label="Custom (LLM)"
                  checked={source.isCustom}
                  onChange={(isCustom) => {
                    setDraft({
                      ...draft,
                      sources: draft.sources.map((s, idx) => (idx === i ? { ...s, isCustom, id: isCustom ? s.id : "" } : s)),
                    });
                  }}
                />
                <CheckboxField
                  label="Gmail digest"
                  checked={source.isGmailDigest}
                  onChange={(isGmailDigest) => {
                    setDraft({
                      ...draft,
                      sources: draft.sources.map((s, idx) =>
                        idx === i ? { ...s, isGmailDigest, isCustom: isGmailDigest ? false : s.isCustom, id: isGmailDigest ? s.id : "" } : s,
                      ),
                    });
                  }}
                />
                <button
                  type="button"
                  onClick={() => setDraft({ ...draft, sources: draft.sources.filter((_, idx) => idx !== i) })}
                  className="shrink-0 text-xs text-red-600 hover:underline"
                >
                  Remove source
                </button>
              </div>
              {source.enabled && !source.isGmailDigest && !trackerSourceIds.includes(source.id) && (
                <TrackerIntegrationPrompt sourceId={source.id} />
              )}
              <div className="mt-2">
                <SettingsEditor
                  pairs={source.settings}
                  auth={KNOWN_SOURCES.find((known) => known.id === source.id)?.auth}
                  focusValueKey={focusUrlForSourceIndex === i ? "url" : undefined}
                  onFocused={() => setFocusUrlForSourceIndex(null)}
                  onChange={(settings) => {
                    setDraft({
                      ...draft,
                      sources: draft.sources.map((s, idx) => (idx === i ? { ...s, settings } : s)),
                    });
                  }}
                />
              </div>
              {draft.groups.length > 1 && (
                <div className="mt-2">
                  <span className={labelClass}>Scoped to groups</span>
                  <div className="mt-1 flex flex-wrap gap-3">
                    {draft.groups.map((g) => {
                      // undefined groupIds means "every group" -- every checkbox
                      // renders checked in that state without an explicit list.
                      const checked = source.groupIds === undefined || source.groupIds.includes(g.id);
                      return (
                        <label key={g.id} className="flex items-center gap-1.5 text-sm text-theme-text">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              const currentIds = source.groupIds ?? draft.groups.map((grp) => grp.id);
                              const nextIds = e.target.checked ? [...currentIds, g.id] : currentIds.filter((id) => id !== g.id);
                              // A fully-inclusive selection collapses back to
                              // undefined ("every group", the clean do-nothing
                              // default) rather than persisting a redundant
                              // full-list array.
                              const groupIds = nextIds.length === draft.groups.length ? undefined : nextIds;
                              setDraft({ ...draft, sources: draft.sources.map((s, idx) => (idx === i ? { ...s, groupIds } : s)) });
                            }}
                          />
                          {g.label || "(untitled group)"}
                        </label>
                      );
                    })}
                  </div>
                  <p className="mt-1 text-xs text-theme-text-dim">All checked (the default) means every group evaluates this source's gigs.</p>
                </div>
              )}
              {source.isCustom && (
                <div className="mt-2">
                  <button
                    type="button"
                    onClick={() => handleTestExtraction(i, source)}
                    disabled={testExtractionState[i]?.status === "testing"}
                    className={captureButtonClass}
                  >
                    {testExtractionState[i]?.status === "testing" ? "Testing…" : "Test extraction now"}
                  </button>
                  {testExtractionState[i]?.status === "done" && (
                    <p role="status" className="mt-1 text-xs text-green-700">
                      {testExtractionState[i]?.count} listing(s) found
                      {(testExtractionState[i]?.titles?.length ?? 0) > 0 && <>: {testExtractionState[i]?.titles.join(", ")}</>}
                    </p>
                  )}
                  {testExtractionState[i]?.status === "error" && (
                    <p role="alert" className="mt-1 text-xs text-red-700">
                      {testExtractionState[i]?.message}
                    </p>
                  )}
                </div>
              )}
              {source.isGmailDigest && (
                <div className="mt-2">
                  <p className="text-xs text-theme-text-dim">gigradar can only read your Gmail inbox — it can never send, delete, or modify anything.</p>
                  {gmailConnectedSourceIds.has(source.id) ? (
                    <button
                      type="button"
                      onClick={() => handleDisconnectGmail(i, source.id)}
                      disabled={gmailConnectState[i]?.status === "disconnecting"}
                      className={`${captureButtonClass} mt-1`}
                    >
                      {gmailConnectState[i]?.status === "disconnecting" ? "Disconnecting…" : "Disconnect"}
                    </button>
                  ) : (
                    <div className="mt-1 flex flex-wrap items-start gap-2">
                      <button
                        type="button"
                        onClick={() => handleConnectGmail(i, source.id)}
                        disabled={gmailConnectState[i]?.status === "connecting" || !source.id}
                        className={captureButtonClass}
                      >
                        {gmailConnectState[i]?.status === "connecting" ? "Connecting…" : "Connect Gmail"}
                      </button>
                      {(gmailAssignState[i]?.status ?? "idle") === "idle" && (
                        <button
                          type="button"
                          onClick={() => handleShowAssignOptions(i, source.id)}
                          disabled={!source.id}
                          className={captureButtonClass}
                        >
                          Use existing connection
                        </button>
                      )}
                      {gmailAssignState[i]?.status === "loading" && <p className="text-xs text-theme-text-dim">Checking for existing connections…</p>}
                      {gmailAssignState[i]?.status === "picking" && (
                        <div className="flex flex-wrap items-center gap-2">
                          {gmailAssignState[i]?.options.length === 0 ? (
                            <p className="text-xs text-theme-text-dim">No other Gmail source is connected yet.</p>
                          ) : (
                            gmailAssignState[i]?.options.map((opt) => (
                              <button
                                key={opt.sourceId}
                                type="button"
                                onClick={() => handleAssignGmailConnection(i, opt.sourceId, source.id)}
                                className={captureButtonClass}
                              >
                                Use {opt.sourceId}&rsquo;s connection
                              </button>
                            ))
                          )}
                        </div>
                      )}
                      {gmailAssignState[i]?.status === "assigning" && <p className="text-xs text-theme-text-dim">Assigning…</p>}
                      {gmailAssignState[i]?.status === "error" && (
                        <p role="alert" className="text-xs text-red-700">
                          {gmailAssignState[i]?.message}
                        </p>
                      )}
                    </div>
                  )}
                  {gmailConnectedSourceIds.has(source.id) && (
                    <p role="status" className="mt-1 text-xs text-green-700">
                      Connected
                    </p>
                  )}
                  {gmailConnectState[i]?.status === "error" && (
                    <p role="alert" className="mt-1 text-xs text-red-700">
                      {gmailConnectState[i]?.message}
                    </p>
                  )}
                </div>
              )}
              {showsCaptureLogin(source) && portunusAvailable && (
                <SessionBackendPicker
                  pairs={source.settings}
                  radioGroupName={`session-backend-${i}`}
                  onChange={(settings) => {
                    setDraft({
                      ...draft,
                      sources: draft.sources.map((s, idx) => (idx === i ? { ...s, settings } : s)),
                    });
                  }}
                />
              )}
              {showsCaptureLogin(source) &&
                (isTauri() ? (
                  <EmbeddedCaptureControl
                    sourceId={source.id}
                    isActive={activeEmbeddedCaptureKey === `row-${i}`}
                    anyActive={activeEmbeddedCaptureKey !== null}
                    onActivate={() => setActiveEmbeddedCaptureKey(`row-${i}`)}
                    onRelease={() => setActiveEmbeddedCaptureKey(null)}
                    onCaptured={(result) => handleEmbeddedCaptured(i, source.id, result)}
                    isSaved={isSourceSaved(initial.sources, source.id)}
                  />
                ) : (
                  <CaptureLoginControl
                    sourceId={source.id}
                    state={captureState[i] ?? { status: "idle" }}
                    onStart={() => handleStartCapture(i, source.id)}
                    onFinish={() => {
                      const rowState = captureState[i];
                      if (rowState?.status === "waiting") handleFinishCapture(i, rowState.captureId, rowState.sourceId);
                    }}
                    onCancel={() => {
                      const rowState = captureState[i];
                      if (rowState?.status === "waiting") handleCancelCapture(i, rowState.captureId, rowState.sourceId);
                    }}
                    readiness={readinessState[i] ?? { status: "idle" }}
                    onCheckReadiness={() => {
                      const rowState = captureState[i];
                      if (rowState?.status === "waiting") handleCheckReadiness(i, rowState.captureId, rowState.sourceId);
                    }}
                  />
                ))}
              {SOURCES_OFFERING_GOOGLE_SSO.includes(source.id) && googleConnected === true && (
                <p className="mt-1 text-xs text-theme-text-dim">Will reuse your saved Google connection above.</p>
              )}
            </div>
          ))}
          <div className="flex items-end gap-2">
            <label className="flex-1">
              <span className={labelClass}>Add from a preset</span>
              <select
                value={selectedSourcePresetId}
                onChange={(e) => setSelectedSourcePresetId(e.target.value)}
                className={inputClass}
              >
                {SOURCE_PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" onClick={handleAddSourceFromPreset} className={captureButtonClass}>
              Add
            </button>
          </div>
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={() =>
                setDraft({ ...draft, sources: [...draft.sources, { id: "", enabled: true, isCustom: false, isGmailDigest: false, settings: [] }] })
              }
              className="self-start text-sm font-medium text-theme-text-dim hover:underline"
            >
              + Add source (blank)
            </button>
            <button type="button" onClick={handleAddCustomSource} className="self-start text-sm font-medium text-theme-text-dim hover:underline">
              + Add custom source
            </button>
            <button type="button" onClick={handleAddGmailDigestSource} className="self-start text-sm font-medium text-theme-text-dim hover:underline">
              + Add email digest source
            </button>
          </div>
          {/* PANT-1941: a saved source or tracker on a platform with no account entry offers to create one. */}
          <AccountOffersBanner offers={accountOffers} />
        </div>
      </section>
      )}

      {selectedGroup && activeSection === "groups" && (
        <section className={sectionClass}>
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold text-theme-text">Role area (optional) — {selectedGroup.label || "(untitled group)"}</h2>
            <CheckboxField
              label="Configure role-area filtering"
              checked={selectedGroup.roleArea.enabled}
              onChange={(enabled) => updateSelectedGroup((g) => ({ ...g, roleArea: { ...g.roleArea, enabled } }))}
            />
          </div>
          <p className="text-xs text-theme-text-dim">
            Left off, every gig tiers &quot;yellow&quot; — the do-nothing default, not an error.
          </p>
          <div className="mt-3 flex items-end gap-2">
            <label className="flex-1">
              <span className={labelClass}>Start from a template</span>
              <select
                value={selectedTemplateId}
                onChange={(e) => setSelectedTemplateId(e.target.value)}
                className={inputClass}
              >
                {ROLE_TEMPLATES.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" onClick={handleApplyTemplate} className={captureButtonClass}>
              Apply
            </button>
          </div>
          {selectedGroup.roleArea.enabled && (
            <div className="mt-3 flex flex-col gap-3">
              <StringListEditor
                label="Core titles (unambiguous title matches — always GREEN)"
                values={selectedGroup.roleArea.coreTitles}
                onChange={(coreTitles) => updateSelectedGroup((g) => ({ ...g, roleArea: { ...g.roleArea, coreTitles } }))}
              />
              <StringListEditor
                label="Keywords (broader green signals)"
                values={selectedGroup.roleArea.keywords}
                onChange={(keywords) => updateSelectedGroup((g) => ({ ...g, roleArea: { ...g.roleArea, keywords } }))}
              />
              <StringListEditor
                label="Red keywords (title-only hard stop, unless a core title also matches)"
                values={selectedGroup.roleArea.redKeywords}
                onChange={(redKeywords) => updateSelectedGroup((g) => ({ ...g, roleArea: { ...g.roleArea, redKeywords } }))}
              />
            </div>
          )}
          <div className="mt-3 border-t border-theme-surface-border pt-3">
            <CheckboxField
              label="Double-check matches with AI (catches keyword false positives)"
              checked={selectedGroup.aiVerify}
              onChange={(aiVerify) => updateSelectedGroup((g) => ({ ...g, aiVerify }))}
            />
            <p className="mt-1 text-xs text-theme-text-dim">
              Keyword matching alone can green-tier the wrong role type — e.g. &quot;Interim Finance Director&quot; matching
              only because &quot;interim&quot; is a green keyword. Turning this on spends one extra LLM call per already-
              matched gig each scan to double-check its actual role type before counting it as a real match. Requires an
              LLM credential (Settings below); silently skipped with the heuristic result standing if none is configured.
            </p>
          </div>
          <div className="mt-3 border-t border-theme-surface-border pt-3">
            <label>
              <span className={labelClass}>How GREEN/YELLOW/RED is decided</span>
              <select
                value={selectedGroup.tierScoring.kind}
                onChange={(e) => updateSelectedGroup((g) => ({ ...g, tierScoring: { ...g.tierScoring, kind: e.target.value as DraftTierScoring["kind"] } }))}
                className={inputClass}
              >
                <option value="keyword">Keywords (default — core titles / keywords / red keywords above)</option>
                <option value="score-threshold">Score threshold (fixed cutoffs on the match score, 0–1)</option>
                <option value="percentile">Percentile (ranked against your other currently-tracked matches)</option>
              </select>
            </label>
            {selectedGroup.tierScoring.kind === "score-threshold" && (
              <div className="mt-2 flex gap-2">
                <label className="flex-1">
                  <span className={labelClass}>Green at/above</span>
                  <input
                    type="text"
                    value={selectedGroup.tierScoring.green}
                    onChange={(e) => updateSelectedGroup((g) => ({ ...g, tierScoring: { ...g.tierScoring, green: e.target.value } }))}
                    className={inputClass}
                  />
                </label>
                <label className="flex-1">
                  <span className={labelClass}>Yellow at/above</span>
                  <input
                    type="text"
                    value={selectedGroup.tierScoring.yellow}
                    onChange={(e) => updateSelectedGroup((g) => ({ ...g, tierScoring: { ...g.tierScoring, yellow: e.target.value } }))}
                    className={inputClass}
                  />
                </label>
              </div>
            )}
            {selectedGroup.tierScoring.kind === "percentile" && (
              <div className="mt-2 flex gap-2">
                <label className="flex-1">
                  <span className={labelClass}>Green at/above percentile</span>
                  <input
                    type="text"
                    value={selectedGroup.tierScoring.greenPercentile}
                    onChange={(e) => updateSelectedGroup((g) => ({ ...g, tierScoring: { ...g.tierScoring, greenPercentile: e.target.value } }))}
                    className={inputClass}
                  />
                </label>
                <label className="flex-1">
                  <span className={labelClass}>Yellow at/above percentile</span>
                  <input
                    type="text"
                    value={selectedGroup.tierScoring.yellowPercentile}
                    onChange={(e) => updateSelectedGroup((g) => ({ ...g, tierScoring: { ...g.tierScoring, yellowPercentile: e.target.value } }))}
                    className={inputClass}
                  />
                </label>
              </div>
            )}
            <p className="mt-1 text-xs text-theme-text-dim">
              {selectedGroup.tierScoring.kind === "keyword" &&
                "The default — tier comes from the core titles/keywords/red keywords above, not the numeric match score."}
              {selectedGroup.tierScoring.kind === "score-threshold" &&
                "Tier comes from the match score (rate/fit/hours/freshness, 0–1) crossing these fixed cutoffs instead of keywords — green must be >= yellow."}
              {selectedGroup.tierScoring.kind === "percentile" &&
                "Tier comes from how this gig's score ranks against your OTHER currently-tracked, undecided gigs for this search — e.g. 80 means \"top 20% is green.\" Ranking is approximate with few tracked gigs and improves as more accumulate. Green percentile must be >= yellow percentile."}
            </p>
          </div>
        </section>
      )}

      {activeSection === "schedule" && (
        <section className={sectionClass}>
        <h2 className="text-lg font-semibold text-theme-text">Schedule (optional)</h2>
        <label>
          <span className={labelClass}>Cron expression</span>
          <input
            type="text"
            value={draft.schedule}
            placeholder="e.g. 0 9 * * * (leave blank for no scheduled runs)"
            onChange={(e) => setDraft({ ...draft, schedule: e.target.value })}
            className={inputClass}
          />
        </label>
        <p className="mt-3 text-xs text-theme-text-dim">
          Only take effect while the scheduler (<code>npm run scheduler</code>) is running.
        </p>
        <div className="mt-2 flex flex-col gap-2">
          <CheckboxField
            label="Auto-draft new green-tier matches each scan"
            checked={draft.autoDraftOnScan}
            onChange={(v) => setDraft({ ...draft, autoDraftOnScan: v })}
          />
          <CheckboxField
            label="Notify (desktop) on new green-tier matches each scan"
            checked={draft.notifyOnGreenMatch}
            onChange={(v) => setDraft({ ...draft, notifyOnGreenMatch: v })}
          />
          <CheckboxField
            label="Auto-generate a prep packet when marking a gig Applied"
            checked={draft.autoPrepOnApply}
            onChange={(v) => setDraft({ ...draft, autoPrepOnApply: v })}
          />
          <CheckboxField
            label="Auto-approve config changes the chat co-pilot proposes"
            checked={draft.chatAutoApproveConfigEdits}
            onChange={(v) => setDraft({ ...draft, chatAutoApproveConfigEdits: v })}
          />
        </div>
        {draft.chatAutoApproveConfigEdits && (
          <p className="mt-2 text-xs text-theme-text-dim">
            Off by default — with this on, when you ask the chat co-pilot (/chat) to change a config setting
            (rate floors, keywords, group toggles, etc.), it applies the change immediately instead of waiting
            for your approval. You&apos;ll still see a clear warning banner naming exactly what changed. Every
            other chat action (marking a gig applied, generating a draft, running a scan, adding a source) still
            always requires your explicit approval — this only affects config-edit proposals.
          </p>
        )}
        {draft.autoPrepOnApply && (
          <p className="mt-2 text-xs text-theme-text-dim">
            Off by default — this makes a real LLM call the moment a gig's status changes to Applied (skipped if
            one already exists). Turn off any time; you can still generate a prep packet manually from the
            dashboard.
          </p>
        )}
      </section>
      )}

      {activeSection === "automation" && (
        <section className={sectionClass}>
          <h2 className="text-lg font-semibold text-theme-text">Application analytics</h2>
          <label>
            <span className={labelClass}>Minimum applications per ranked group</span>
            <input
              type="number"
              min={1}
              step={1}
              value={draft.analyticsMinimumApplications}
              onChange={(event) => setDraft({ ...draft, analyticsMinimumApplications: event.target.value })}
              className={inputClass}
            />
          </label>
        </section>
      )}

      {activeSection === "automation" && (
      <section className={sectionClass}>
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-theme-text">Apply profile (optional)</h2>
          <CheckboxField
            label="Configure apply profile"
            checked={draft.applyProfile.enabled}
            onChange={(enabled) => setDraft({ ...draft, applyProfile: { ...draft.applyProfile, enabled } })}
          />
        </div>
        <p className="text-xs text-theme-text-dim">
          The apply-specific fields a real application form needs (beyond Profile above) — email, phone,
          LinkedIn, a short headline/bio, and a rate to anchor. Left off, drafting an application throws until
          this is configured. Encrypted at rest like every other field in <code>config.json</code>.
        </p>
        {draft.applyProfile.enabled && (
          <div className="mt-3 grid grid-cols-2 gap-3">
            <label>
              <span className={labelClass}>Email</span>
              <input
                type="email"
                value={draft.applyProfile.email}
                onChange={(e) =>
                  setDraft({ ...draft, applyProfile: { ...draft.applyProfile, email: e.target.value } })
                }
                className={inputClass}
              />
            </label>
            <label>
              <span className={labelClass}>Phone</span>
              <input
                type="text"
                value={draft.applyProfile.phone}
                onChange={(e) =>
                  setDraft({ ...draft, applyProfile: { ...draft.applyProfile, phone: e.target.value } })
                }
                className={inputClass}
              />
            </label>
            <label>
              <span className={labelClass}>LinkedIn URL</span>
              <input
                type="text"
                value={draft.applyProfile.linkedInUrl}
                onChange={(e) =>
                  setDraft({ ...draft, applyProfile: { ...draft.applyProfile, linkedInUrl: e.target.value } })
                }
                placeholder="https://linkedin.com/in/..."
                className={inputClass}
              />
            </label>
            <label>
              <span className={labelClass}>Booking URL</span>
              <input type="url" className={inputClass} value={draft.applyProfile.bookingUrl}
                onChange={(e) => setDraft({ ...draft, applyProfile: { ...draft.applyProfile, bookingUrl: e.target.value } })} />
            </label>
            <details>
              <summary>Meeting-specific booking URLs</summary>
              {ROUND_TYPES.map((type) => (
                <label key={type} className="block">
                  <span className={labelClass}>Booking URL for {ROUND_TYPE_LABELS[type]}</span>
                  <input type="url" className={inputClass} value={draft.applyProfile.meetingBookingUrls[type] ?? ""}
                    onChange={(e) => setDraft({
                      ...draft,
                      applyProfile: { ...draft.applyProfile, meetingBookingUrls: { ...draft.applyProfile.meetingBookingUrls, [type]: e.target.value } },
                    })} />
                </label>
              ))}
            </details>
            <label>
              <span className={labelClass}>Proposed times if no booking URL applies</span>
              <textarea className={inputClass} placeholder="2026-12-10T15:30:00Z (one ISO timestamp per line)"
                value={draft.applyProfile.proposedMeetingTimes}
                onChange={(e) => setDraft({ ...draft, applyProfile: { ...draft.applyProfile, proposedMeetingTimes: e.target.value } })} />
            </label>
            <label>
              <span className={labelClass}>Rate anchor ($/hr)</span>
              <input
                type="number"
                value={draft.applyProfile.rateAnchor}
                onChange={(e) =>
                  setDraft({ ...draft, applyProfile: { ...draft.applyProfile, rateAnchor: e.target.value } })
                }
                className={inputClass}
              />
            </label>
            <label className="col-span-2">
              <span className={labelClass}>Headline</span>
              <input
                type="text"
                value={draft.applyProfile.headline}
                onChange={(e) =>
                  setDraft({ ...draft, applyProfile: { ...draft.applyProfile, headline: e.target.value } })
                }
                className={inputClass}
              />
            </label>
            <label className="col-span-2">
              <span className={labelClass}>Bio</span>
              <textarea
                value={draft.applyProfile.bio}
                onChange={(e) =>
                  setDraft({ ...draft, applyProfile: { ...draft.applyProfile, bio: e.target.value } })
                }
                rows={3}
                className={inputClass}
              />
            </label>
            <div className="col-span-2">
              <StringListEditor
                label="Other links (portfolio, GitHub, personal site, etc.)"
                values={draft.applyProfile.links}
                onChange={(links) => setDraft({ ...draft, applyProfile: { ...draft.applyProfile, links } })}
                placeholder="https://github.com/yourhandle"
              />
              <p className="mt-1 text-xs text-theme-text-dim">
                Included alongside your other applicant data whenever gigradar drafts an application or
                generates a prep packet.
              </p>
            </div>
          </div>
        )}
      </section>
      )}

      {activeSection === "automation" && (
      <section className={sectionClass}>
        <h2 className="text-lg font-semibold text-theme-text">Auto-fire (optional)</h2>
        <p className="text-xs text-theme-text-dim">
          Real, automatic application submission — off by default, and gated: a rule only ever fires once
          you&apos;ve manually approved at least its own <code>minApprovals</code> drafts for that exact
          source/tier pair. See docs/ARCHITECTURE.md for the full trust/decision-tree contract.
        </p>

        <div className="mt-3 rounded-md border border-red-200 bg-red-50 p-3">
          <CheckboxField
            label="Kill switch — force-disable ALL auto-fire, regardless of the rules below"
            checked={draft.autoFire.killSwitch}
            onChange={(killSwitch) => setDraft({ ...draft, autoFire: { ...draft.autoFire, killSwitch } })}
            labelClassName="text-red-900"
          />
        </div>

        <AutoFireRulesEditor
          rules={draft.autoFire.rules}
          onChange={(rules) => setDraft({ ...draft, autoFire: { ...draft.autoFire, rules } })}
          groups={draft.groups}
        />
      </section>
      )}

      {activeSection === "appearance" && (
      <section className={sectionClass}>
        <h2 className="text-lg font-semibold text-theme-text">Appearance</h2>
        <p className="text-xs text-theme-text-dim">
          Sets the favicon and the small mark next to &quot;gigradar&quot; in the nav — cosmetic only, no
          functional effect. This is a per-install preference (whoever's config.json this is), not shared with
          anyone else running gigradar.
        </p>
        <div className="mt-3">
          <IconPicker value={draft.appIcon} onChange={(appIcon) => setDraft({ ...draft, appIcon })} />
        </div>
        <p className="mt-3 text-xs text-theme-text-dim">
          Have an opinion, or an idea for another one?{" "}
          <a
            href="https://github.com/mdostal/gigradar/discussions/20"
            target="_blank"
            rel="noreferrer noopener"
            className="underline hover:text-theme-text"
          >
            Vote / suggest icons on GitHub Discussions
          </a>
          .
        </p>
        <h3 className="mt-4 text-sm font-semibold text-theme-text">Theme</h3>
        <p className="text-xs text-theme-text-dim">Which visual style to render the Dashboard, Config, and Issues pages in.</p>
        <div className="mt-2">
          <ThemePicker value={draft.uiTheme} onChange={(uiTheme) => setDraft({ ...draft, uiTheme })} />
        </div>
      </section>
      )}

      <div>
        <button
          type="submit"
          disabled={isPending}
          className="rounded-md border border-brand-accent bg-brand-accent px-4 py-2 text-sm font-medium text-brand-bg transition-colors hover:bg-brand-accent/90 disabled:opacity-50"
        >
          {isPending ? "Saving…" : "Save config"}
        </button>
      </div>
    </form>
  );
}
