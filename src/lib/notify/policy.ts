// What may interrupt the person, and when (PANT-4782). Pure: no store, no
// clock of its own. The kinds, their defaults and their wording live here so
// the settings page, the config schema and the delivery tick agree.

export const NOTIFICATION_MODES = ["on", "summary", "off"] as const;
export type NotificationMode = (typeof NOTIFICATION_MODES)[number];

/** Most urgent first: under a daily maximum the earlier kinds win. */
export const NOTIFICATION_KINDS = [
  "call-soon", "interview", "reply", "needs-answer", "signed-out", "source-down",
  "new-match", "follow-up", "browser-waiting", "problem", "activity",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export interface KindInfo {
  label: string;
  hint: string;
  mode: NotificationMode;
  /** Heading when several are told together. */
  several: (count: number) => string;
  /** What to do, when several are told together. */
  why: string;
  page: string;
  action: string;
}

export const KIND_INFO: Record<NotificationKind, KindInfo> = {
  "call-soon": {
    label: "A call is starting soon", hint: "Shortly before an interview or a call you confirmed.", mode: "on",
    several: (n) => `${n} calls start soon`, why: "They overlap or follow each other closely.", page: "/", action: "Open today",
  },
  interview: {
    label: "Interviews and bookings", hint: "A new, moved or cancelled interview.", mode: "on",
    several: (n) => `${n} interview changes`, why: "Check the times against your calendar.", page: "/pipeline", action: "Open applications",
  },
  reply: {
    label: "Replies from people", hint: "A person wrote to you. Automated mail does not count.", mode: "on",
    several: (n) => `${n} new replies`, why: "They are waiting for your answer.", page: "/inbox", action: "Open the inbox",
  },
  "needs-answer": {
    label: "An application needs your answer", hint: "It is stopped until you answer something only you know.", mode: "on",
    several: (n) => `${n} applications need you`, why: "They wait until you answer.", page: "/apply", action: "Open applications to finish",
  },
  "signed-out": {
    label: "A board signed you out", hint: "Told after a second try also asked for a sign-in.", mode: "on",
    several: (n) => `${n} boards signed you out`, why: "Nothing new comes from them until you sign in.", page: "/issues", action: "Open issues",
  },
  "source-down": {
    label: "A source has stopped working", hint: "Told once, after it has failed for the time set below.", mode: "on",
    several: (n) => `${n} sources have stopped working`, why: "New gigs from them are being missed.", page: "/issues", action: "Open issues",
  },
  "new-match": {
    label: "New top matches", hint: "A scan found a gig that fits all your criteria.", mode: "off",
    several: (n) => `${n} new top matches`, why: "Early applications are read first.", page: "/", action: "Open matches",
  },
  "follow-up": {
    label: "Follow-ups due", hint: "Applications that are due, or have gone quiet.", mode: "summary",
    several: (n) => `${n} follow-ups`, why: "A short message can revive them.", page: "/pipeline", action: "Open applications",
  },
  "browser-waiting": {
    label: "A browser window is waiting", hint: "A window you opened yourself waits for you to finish in it.", mode: "off",
    several: (n) => `${n} browser windows are waiting`, why: "They close by themselves after a while.", page: "/issues", action: "Open issues",
  },
  problem: {
    label: "Other problems", hint: "Everything else on the Issues page.", mode: "summary",
    several: (n) => `${n} other problems`, why: "They are on the Issues page.", page: "/issues", action: "Open issues",
  },
  activity: {
    label: "What ran", hint: "Status syncs and apply runs that changed something.", mode: "summary",
    several: (n) => `${n} runs changed something`, why: "For your information.", page: "/issues", action: "Open issues",
  },
};

export interface QuietHours { enabled: boolean; start: string; end: string }

/** The keys under `Config.notify`, all optional. */
export interface NotificationSettingsInput {
  kinds?: Partial<Record<NotificationKind, NotificationMode>>;
  quietHours?: QuietHours;
  callsInQuietHours?: boolean;
  maxPerDay?: number;
  summaryTime?: string;
  sourceDownAfterHours?: number;
  callLeadMinutes?: number;
}

export interface NotificationSettings {
  kinds: Record<NotificationKind, NotificationMode>;
  quietHours: QuietHours;
  callsInQuietHours: boolean;
  maxPerDay: number;
  summaryTime: string;
  sourceDownAfterHours: number;
  callLeadMinutes: number;
}

/** Fills in the defaults. `notifyOnGreenMatch: true` keeps meaning a popup until a mode for new matches is chosen. */
export function notificationSettings(config: { notify?: NotificationSettingsInput; notifyOnGreenMatch?: boolean } = {}): NotificationSettings {
  const set = config.notify ?? {};
  const kinds = Object.fromEntries(NOTIFICATION_KINDS.map((kind) => [
    kind,
    set.kinds?.[kind] ?? (kind === "new-match" && config.notifyOnGreenMatch ? "on" : KIND_INFO[kind].mode),
  ])) as Record<NotificationKind, NotificationMode>;
  return {
    kinds,
    quietHours: set.quietHours ?? { enabled: true, start: "22:00", end: "08:00" },
    callsInQuietHours: set.callsInQuietHours ?? true,
    maxPerDay: set.maxPerDay ?? 6,
    summaryTime: set.summaryTime ?? "09:00",
    sourceDownAfterHours: set.sourceDownAfterHours ?? 24,
    callLeadMinutes: set.callLeadMinutes ?? 15,
  };
}

/** Whether a local `HH:MM` falls in quiet hours. They may cross midnight; equal ends mean none. */
export function isQuiet(time: string, quiet: QuietHours): boolean {
  if (!quiet.enabled || quiet.start === quiet.end) return false;
  return quiet.start < quiet.end
    ? time >= quiet.start && time < quiet.end
    : time >= quiet.start || time < quiet.end;
}

/** When the summary really goes out: the chosen time, or the end of the quiet hours it falls in. */
export function effectiveSummaryTime(settings: Pick<NotificationSettings, "summaryTime" | "quietHours">): string {
  return isQuiet(settings.summaryTime, settings.quietHours) ? settings.quietHours.end : settings.summaryTime;
}

/** Notification text never shows an address, an HTTP code or a machine-made id. */
export function plainText(value: string): string {
  return value
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, "")
    .replace(/\(?\b(?:HTTP|status(?: code)?)[\s:/]*[1-5]\d\d\b\)?/gi, "")
    .replace(/\s+/g, " ").replace(/\s+([.,;:])/g, "$1").trim();
}
