import { platformLevelChartModel } from "../../lib/metrics/platform-level-chart.js";
// PANT-3092: renders the inlined MCP Apps view code under happy-dom and pins
// the DOM of the four working screens with snapshots. The snapshots were taken
// from the single-file app.js before it was split into ui/screens/*.js; the
// split must leave them byte-identical. PANT-3094 adds the Today and
// Engagements screens and a render-coverage test over every APP_URIS key.
// Fixtures are invented placeholders.
import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { appHtml, type AppName } from "../apps/html.js";
import { APP_URIS } from "../apps/register.js";

/** A stand-in for the ext-apps App: no host, every tool call stays pending. */
class FakeApp {
  messages: unknown[] = [];
  async sendMessage(message: unknown) { this.messages.push(message); }
  ontoolresult: ((result: unknown) => void) | null = null;
  /** Every tool call the view made, in order. */
  calls: { name: string; arguments: Record<string, unknown> }[] = [];
  callServerTool(req: { name: string; arguments: Record<string, unknown> }): Promise<unknown> {
    this.calls.push(req);
    return new Promise(() => {});
  }
  connect(): Promise<void> { return Promise.resolve(); }
  getHostContext(): null { return null; }
  updateModelContext(): Promise<void> { return Promise.resolve(); }
  /** Every app.openLink request the view made. */
  links: unknown[] = [];
  openLink(req: unknown): Promise<void> { this.links.push(req); return Promise.resolve(); }
}

/** The view script exactly as appHtml() inlines it (the last <script>). */
function viewScript(app: string): string {
  const scripts = [...appHtml(app as AppName).matchAll(/<script>([\s\S]*?)<\/script>/g)];
  return scripts[scripts.length - 1]?.[1] ?? "";
}

interface Mounted {
  window: Window;
  root: () => HTMLElement;
  app: FakeApp;
}

function mount(app: string): Mounted {
  const window = new Window({ url: "https://app.invalid/" });
  const document = window.document;
  document.documentElement.setAttribute("data-app", app);
  document.body.innerHTML = '<main id="root" aria-live="polite"><p class="muted">Loading…</p></main>';
  let instance: FakeApp | null = null;
  const fakeGlobal = {
    McpExtApps: {
      App: class extends FakeApp {
        constructor() { super(); instance = this; }
      },
    },
  };
  new Function("globalThis", "window", "document", "navigator", "Node", viewScript(app))(
    fakeGlobal, window, document, window.navigator, window.Node,
  );
  if (!instance) throw new Error("the view code did not create an App");
  return { window, app: instance, root: () => document.getElementById("root") as unknown as HTMLElement };
}

/** The root's markup plus the live state of every form field (not in the markup). */
function snapshot(root: HTMLElement): string {
  const fields = [...root.querySelectorAll("input, textarea, select, button")].map((el) => {
    const f = el as HTMLInputElement;
    return `${el.tagName.toLowerCase()} value=${JSON.stringify(f.value ?? null)} checked=${String(f.checked ?? null)} disabled=${String(f.disabled)}`;
  });
  return [root.outerHTML, ...fields].join("\n");
}

function render(app: string, payload: unknown): Mounted {
  const m = mount(app);
  m.app.ontoolresult?.({ structuredContent: payload });
  return m;
}

const NOON = "2026-11-03T12:00:00.000Z";

const SHORTLIST = {
  view: "all",
  filters: { tier: "green" },
  groupId: null,
  groups: [{ id: "g1", label: "Group one" }, { id: "g2", label: "Group two" }],
  rankBuckets: ["Top", "Maybe"],
  ignoreReasons: ["Not a fit", "Other", "Owner reason"],
  glance: {
    tierCounts: { green: 2, yellow: 1, red: 0, none: 0 },
    newCount: 3,
    openIssues: 1,
    lastScanLabel: "Last sweep 2 h ago",
    sourcesLabel: "3 sources",
    profileLabel: "Profile set",
  },
  rows: [
    {
      key: "boarda:1", title: "Fractional CTO", company: "Example Co", sourceId: "boarda", url: "https://jobs.invalid/1",
      tier: "green", band: "in-band", rankBucket: { bucket: "Top", confirmed: true }, status: "new",
      matchScore: 0.91, boardMatchScore: 88, boardMatchSource: null, rate: { min: 150, max: 200, unit: "hour" },
      weeklyHours: 20, remote: true, firstSeen: NOON, draftStatus: "draft", pick: true,
      compAnomaly: { status: "below-floor" },
      scamAlert: { verdict: "caution", userDisposition: null },
      scamBadge: { label: "Verify company", tone: "warn", title: "New domain: registered last week" },
    },
    {
      key: "boardb:2", title: "Data Engineer", company: null, sourceId: "boardb", url: "https://jobs.invalid/2",
      tier: null, band: "near-band", rankBucket: { bucket: "Maybe", confirmed: false }, status: "applied",
      matchScore: null, boardMatchScore: null, boardMatchSource: null, rate: null,
      weeklyHours: null, remote: null, firstSeen: NOON, draftStatus: null, pick: false,
    },
  ],
  total: 2,
  truncatedFrom: 240,
};

const GIG = {
  gig: {
    key: "boarda:1", title: "Fractional CTO", company: "Example Co", sourceId: "boarda", url: "https://jobs.invalid/1",
    firstSeen: NOON, rate: { min: 9000, max: 9000, unit: "month" }, weeklyHours: 15, remote: false, status: "new",
    unavailableSince: NOON, compAnomaly: { status: "above-band" }, description: "Lead the platform team.\nShip the roadmap.",
  },
  tier: "yellow",
  band: "near-band",
  scamAlert: { verdict: "high_risk", userDisposition: null },
  scamBadge: { label: "Scam risk", tone: "danger", title: "Asks for a fee: onboarding fee" },
  gate: {
    pass: false,
    groupLabel: "Group one",
    rules: [
      { id: "rate", label: "Rate floor", outcome: "pass", reason: "Rate meets the floor.", blocking: true },
      { id: "remote", label: "Remote", outcome: "fail", reason: "On-site only.", blocking: true },
      { id: "hours", label: "Hours", outcome: "skipped", reason: "No hours given.", blocking: false },
      { id: "note", label: "Note", outcome: "info", reason: "Placeholder note.", blocking: false },
    ],
  },
  rankBuckets: ["Top", "Maybe"],
  rankBucket: { bucket: "Maybe", confirmed: false },
  rankGroupId: "g1",
  ignoreReasons: ["Not a fit", "Other", "Owner reason"],
  draftStatus: null,
  prep: {
    generatedAt: NOON,
    content: {
      score: 7, recommendation: "Apply.", rationale: "Good overlap.",
      topStrengths: ["Strength A"], keyGaps: ["Gap B"], predictedQuestions: ["Question C"], starlaStories: ["Story D"],
    },
  },
};

const DRAFT_EDITABLE = {
  gigKey: "boarda:1",
  copyText: "Hello\n\nWhy you?\nFit.",
  draft: {
    status: "draft",
    generatedAt: NOON,
    gig: { title: "Fractional CTO", company: "Example Co", sourceId: "boarda", url: "https://jobs.invalid/1" },
    content: { coverText: "Hello", answers: { "Why you?": "Fit." }, warnings: ["too long"], applicationShape: "cover-letter" },
  },
};

const DRAFT_APPROVED = {
  gigKey: "boardb:2",
  copyText: "Cover\n\nQ\nA",
  draft: {
    status: "approved",
    generatedAt: NOON,
    gig: { title: "Data Engineer", sourceId: "boardb" },
    content: { coverText: "Cover", answers: { Q: "A" }, sanitizedChanges: true },
  },
};

const WEEKLY = {
  history: [{ slot: "2026-W44" }, { slot: "2026-W45" }],
  review: {
    slot: "2026-W45",
    takenAt: NOON,
    accounts: [
      {
        label: "Account one", platform: "boarda",
        needsHuman: {
          missing: ["profile"],
          pages: [{ url: "https://boarda.invalid/me", label: "My page", tool: "capture_page", arguments: { accountId: "a1" } }],
        },
        changes: [{ url: "https://boarda.invalid/c", description: "Headline changed" }, { url: "not-a-url", description: "Local change" }],
        findings: [{
          field: "headline", kind: "mismatch",
          observed: { source: { accountId: "a1", view: "public", url: "https://boarda.invalid/me" }, value: "Old" },
          expected: { source: { config: "profile.headline" }, value: "New" },
        }],
        suggestions: [{ url: "https://boarda.invalid/edit", title: "Update headline", status: "open", proposedText: "New", prep: "Two minutes." }],
      },
    ],
    improvementIdeas: [{ accountId: "a1", url: "https://boarda.invalid/idea", description: "An idea" }],
  },
};

const TODAY = {
  generatedAt: NOON,
  periodYm: "2026-11",
  openIssuesCount: 12,
  openIssues: [
    { id: "i1", severity: "error", source: "runRadar:boarda", title: "Board A sweep failed", message: "Timed out.", context: null, raisedAt: NOON, resolvedAt: null },
    { id: "i2", severity: "warning", source: "profile", title: "Profile is stale", message: "Last edit 40 days ago.", context: null, raisedAt: NOON, resolvedAt: null },
  ],
  retainerAlertCount: 1,
  alerts: [
    {
      engagementId: "e1",
      clientName: "Client One",
      findings: [{ code: "invoice_overdue", severity: "critical", message: "Invoice INV-1 is overdue.", engagementId: "e1", entityType: "invoice", entityId: "inv1" }],
      burn: { engagementId: "e1", periodYm: "2026-11", includedHours: 18, changeOrderHours: 0, overageHours: 1, totalHours: 19, monthlyHoursCap: 20, percentUsed: 95, remainingHours: 1, warningLevel: "critical_95" },
    },
  ],
  plugins: {
    plugins: [
      { id: "cardea", name: "Plugin A", tagline: "Tagline A", readOnly: true, failClosed: false, untrustedBoundary: true, capabilities: [], health: "connected", statusDetail: "Reachable." },
      { id: "votum", name: "Plugin B", tagline: "Tagline B", readOnly: true, failClosed: true, untrustedBoundary: false, capabilities: [], health: "unconfigured", statusDetail: "Not set up." },
    ],
    activeCount: 1,
    failClosedCount: 0,
    checkedAt: NOON,
  },
};

const ENGAGEMENTS = {
  periodYm: "2026-11",
  engagements: [
    {
      engagement: {
        id: "e1", clientName: "Client One", rolodexIds: [], gigKey: null, status: "active", billingCadence: "monthly", billingDay: 1,
        monthlyFeeCents: 500000, monthlyHoursCap: 20, noticeDays: 30, repoLinks: [], driveLinks: [], notes: null, createdAt: NOON, updatedAt: NOON,
      },
      burn: { engagementId: "e1", periodYm: "2026-11", includedHours: 12.5, changeOrderHours: 0, overageHours: 0, totalHours: 12.5, monthlyHoursCap: 20, percentUsed: 62.5, remainingHours: 7.5, warningLevel: "none" },
      driftFindings: [{ code: "contract_unsigned", severity: "warning", message: "The SOW is not signed yet.", engagementId: "e1", entityType: "contract", entityId: "c2" }],
      contracts: [
        { id: "c1", engagementId: "e1", parentContractId: null, kind: "msa", version: 1, status: "signed", title: "Master agreement", effectiveDate: "2026-01-01", signedAt: NOON },
        { id: "c2", engagementId: "e1", parentContractId: "c1", kind: "sow", version: 2, status: "sent", title: "Statement of work", effectiveDate: null, signedAt: null },
      ],
      invoices: [
        { id: "inv1", engagementId: "e1", contractId: "c1", invoiceNumber: "INV-1", periodYm: "2026-10", amountCents: 500000, status: "overdue", provider: "manual", dueAt: "2026-11-01", driftFlags: [{ code: "late", severity: "critical", message: "Ten days late." }] },
      ],
      obligations: [{ id: "o1", contractId: "c1", kind: "testimonial", description: "Write a testimonial", dueDate: null, status: "pending" }],
    },
    {
      engagement: {
        id: "e2", clientName: "Client Two", rolodexIds: [], gigKey: null, status: "month_to_month", billingCadence: "hourly", billingDay: null,
        monthlyFeeCents: 0, monthlyHoursCap: null, noticeDays: 14, repoLinks: [], driveLinks: [], notes: null, createdAt: NOON, updatedAt: NOON,
      },
      burn: { engagementId: "e2", periodYm: "2026-11", includedHours: 0, changeOrderHours: 0, overageHours: 0, totalHours: 0, monthlyHoursCap: null, percentUsed: null, remainingHours: null, warningLevel: "none" },
      driftFindings: [],
      contracts: [],
      invoices: [],
      obligations: [],
    },
  ],
};

/** Boards (PANT-3107): four stuck cards, items closed today, every light. */
function boardsStuck(n: number, over: Record<string, unknown> = {}) {
  return {
    kind: "stuck-application", gigKey: `board-a:${n}`, state: "stuck", reason: "captcha", applyPlatform: "ats-a",
    foundOn: "board-a", ageMs: (5 - n) * 3_600_000, role: `Role ${n}`, company: `Company ${n}`, gigFound: true,
    episodeStartedAt: `2026-11-03T0${n}:00:00.000Z`, ...over,
  };
}
function boardsLight(platformId: string, light: string, over: Record<string, unknown> = {}) {
  return {
    platformId, label: `Board ${platformId}`, sourceIds: [`${platformId}-src`], signedIn: false, light, fullyWorked: light === "worked",
    cause: light === "worked" ? "" : `Cause for ${platformId}.`, fix: null, crawled: 12, applied: 1, openCoverage: 3, evidence: null, ...over,
  };
}
const BOARDS = {
  generatedAt: NOON,
  day: "2026-11-03",
  timeZone: "UTC",
  stuckCount: 4,
  stuck: [1, 2, 3, 4].map((n) => boardsStuck(n)),
  closedToday: [
    boardsStuck(5, { state: "abandoned", work: { state: "abandoned" } }),
    boardsStuck(6, { state: "submitted", work: { state: "submitted" } }),
  ],
  lights: { worked: 1, partial: 1, "not-worked": 1, "not-yet": 1, "no-data": 1 },
  boards: [
    boardsLight("board-a", "worked"),
    boardsLight("board-b", "partial", { signedIn: true, fix: "open-in-t3-tab" }),
    boardsLight("board-c", "not-worked", { fix: "retry-source", sourceIds: ["board-c-1", "board-c-2"] }),
    boardsLight("board-d", "not-yet"),
    boardsLight("board-e", "no-data", { crawled: 0, applied: 0, openCoverage: 0 }),
  ],
  warnings: [],
};
const BOARDS_EMPTY = { generatedAt: NOON, day: "2026-11-03", timeZone: "UTC", stuckCount: 0, stuck: [], closedToday: [], lights: { worked: 0, partial: 0, "not-worked": 0, "not-yet": 0, "no-data": 0 }, boards: [], warnings: [] };
const unknown = { value: null, known: false };
const reportChart = platformLevelChartModel({
  rows: [{ submittedAt: BOARDS.day, dateKnown: true, dimensions: { platform: ["Example"] } }],
  groupBy: "applied-on", range: { from: BOARDS.day, to: BOARDS.day },
});
const REPORT = {
  day: BOARDS.day, timezone: "UTC", state: "in-progress", asOf: NOON, addedAfterClose: [],
  summary: { applied: { value: 1, known: true }, replies: unknown, interviews: unknown, stuck: { known: true, value: BOARDS.stuckCount } },
  applied: reportChart, target: { daily: unknown }, limits: { configured: [], active: [] },
  boards: BOARDS, stuck: { rows: [] }, employerHolds: { rows: [] }, outcomes: { partial: true, rows: [] },
};

it("shows unknowns as words with dashes, disables Next today and reads a calendar day back", async () => {
  const m = render("daily-report", REPORT);
  expect(m.root().querySelectorAll(".tile-n")[2]?.textContent).toBe("— unknown");
  const buttons = m.root().querySelectorAll<HTMLButtonElement>(".report-step button");
  expect(buttons[1]?.disabled).toBe(true);
  buttons[0]!.click();
  await Promise.resolve();
  expect(m.app.calls).toEqual([{ name: "get_daily_report", arguments: { day: "2026-11-02" } }]);
});

it("every shared metric matches Boards when all seven days' activity falls today", () => {
  function metrics(root: HTMLElement) {
    return [...root.querySelectorAll("[data-metric]:not([data-metric=daily-applied])")].map(el => [el.getAttribute("data-metric"), el.textContent]).sort();
  }
  const expected = metrics(render("boards", { ...BOARDS, chart: reportChart }).root());
  expect(expected.length).toBeGreaterThan(5);
  expect(metrics(render("daily-report", REPORT).root())).toEqual(expected);
});

/** One fixture per APP_URIS key: the render-coverage test renders each. */
const FIXTURES: Record<AppName, unknown> = {
  shortlist: SHORTLIST,
  "gig-detail": GIG,
  "draft-review": DRAFT_EDITABLE,
  "weekly-review": WEEKLY,
  "now-today": TODAY,
  engagements: ENGAGEMENTS,
  boards: BOARDS,
  "daily-report": REPORT,
};

describe("MCP App screens (DOM snapshots)", () => {
  it("shortlist", () => {
    expect(snapshot(render("shortlist", SHORTLIST).root())).toMatchSnapshot();
  });

  it("gig-detail, overview and prep tabs", () => {
    const m = render("gig-detail", GIG);
    expect(snapshot(m.root())).toMatchSnapshot();
    const prepTab = [...m.root().querySelectorAll("button[role=tab]")][1] as HTMLButtonElement;
    prepTab.click();
    expect(snapshot(m.root())).toMatchSnapshot();
  });

  it("gig-detail shows How to apply only when the gig has actions, each with its own evidence (PANT-3982)", () => {
    expect(render("gig-detail", GIG).root().querySelector(".how-to-apply-list")).toBeNull();
    const howToApply = [
      { kind: "apply-online", url: "https://careers.tallowbrook-diner.example/jobs/line-cook" },
      { kind: "contact", channel: "email", value: "hiring@tallowbrook-diner.example", role: "Hiring manager", publishedOn: "https://careers.tallowbrook-diner.example/jobs" },
      {
        kind: "walk-in",
        address: "14 Mill Street, Brookmere, ZZ, 00012",
        mapUrl: "https://www.openstreetmap.org/search?query=14%20Mill%20Street",
        askFor: "the shift lead",
        why: "The listing says walk-ins are welcome.",
        offPeak: { window: "2-4pm on weekdays", estimate: true, basis: "between the lunch and dinner rush at a restaurant" },
      },
    ];
    const root = render("gig-detail", { ...GIG, gig: { ...GIG.gig, howToApply } }).root();
    const items = [...root.querySelectorAll(".how-to-apply-list li")].map((li) => li.textContent);
    expect(items).toHaveLength(3);
    expect(items[0]).toContain("Apply online");
    expect(items[0]).toContain("https://careers.tallowbrook-diner.example/jobs/line-cook");
    expect(items[1]).toContain("Email Hiring manager");
    expect(items[1]).toContain("hiring@tallowbrook-diner.example");
    expect(items[2]).toContain("Ask for: the shift lead");
    expect(items[2]).toContain("Quieter time (estimate): 2-4pm on weekdays");
    // A walk-in without an off-peak estimate shows no quieter-time line.
    const bare = render("gig-detail", { ...GIG, gig: { ...GIG.gig, howToApply: [{ ...howToApply[2], offPeak: undefined }] } }).root();
    expect(bare.querySelector(".how-walk-in")!.textContent).not.toContain("Quieter time");
  });

  it("draft-review, editable and approved", () => {
    expect(snapshot(render("draft-review", DRAFT_EDITABLE).root())).toMatchSnapshot();
    expect(snapshot(render("draft-review", DRAFT_APPROVED).root())).toMatchSnapshot();
  });

  it("draft-review says what asking Sosia found", () => {
    const withSosia = (sosia: object) => ({ ...DRAFT_APPROVED, draft: { ...DRAFT_APPROVED.draft, content: { ...DRAFT_APPROVED.draft.content, sosia } } });
    const line = (view: object) => render("draft-review", view).root().querySelector("[data-sosia]")?.textContent;
    expect(line(DRAFT_APPROVED)).toBeUndefined();
    expect(line(withSosia({ asked: 3, differences: 1 }))).toBe("Sosia was asked about 3 requirements; 1 answered differently. GigRadar used its own answers.");
    expect(line(withSosia({ asked: 1, differences: 0 }))).toBe("Sosia was asked about 1 requirement; it agreed with every answer. GigRadar used its own answers.");
    const note = "Sosia did not answer (timed out after 5000 ms). GigRadar used its own answer.";
    expect(line(withSosia({ asked: 0, differences: 0, note }))).toBe(note);
  });

  it("weekly-review", () => {
    expect(snapshot(render("weekly-review", WEEKLY).root())).toMatchSnapshot();
  });

  it("now-today and engagements", () => {
    expect(snapshot(render("now-today", TODAY).root())).toMatchSnapshot();
    expect(snapshot(render("engagements", ENGAGEMENTS).root())).toMatchSnapshot();
  });

  it("now-today and engagements with empty payloads", () => {
    const today = render("now-today", { generatedAt: NOON, periodYm: "2026-11", openIssuesCount: 0, openIssues: [], retainerAlertCount: 0, alerts: [], plugins: { plugins: [], activeCount: 0, failClosedCount: 0, checkedAt: NOON } }).root();
    expect(today.textContent).toContain("Nothing needs you right now.");
    const engagements = render("engagements", { periodYm: "2026-11", engagements: [] }).root();
    expect(engagements.textContent).toContain("No engagements to show.");
  });

  it("Today with no stuck applications has an empty stuck-band slot above the Needs-you list", () => {
    const root = render("now-today", TODAY).root();
    const slot = root.querySelector("[data-slot='stuck-band']");
    expect(slot).not.toBeNull();
    expect(slot?.childNodes.length).toBe(0);
    const needsYou = [...root.querySelectorAll("h2")].find((el) => el.textContent === "Needs you");
    expect(needsYou).toBeDefined();
    // DOCUMENT_POSITION_FOLLOWING: the Needs-you heading comes after the slot.
    expect(slot!.compareDocumentPosition(needsYou as unknown as Node) & 4).toBe(4);
  });

  it("every registered app renders its fixture with no throw and no banner error", () => {
    const keys = Object.keys(APP_URIS) as AppName[];
    expect(keys).toHaveLength(8);
    for (const key of keys) {
      const root = render(key, FIXTURES[key]).root();
      expect(root.querySelector(".banner-error"), key).toBeNull();
      expect(root.textContent, key).not.toMatch(/Loading/);
    }
  });

  it("each screen before its payload arrives", () => {
    for (const app of ["shortlist", "gig-detail", "draft-review", "weekly-review", "now-today", "engagements"]) {
      expect(snapshot(mount(app).root()), app).toMatchSnapshot();
    }
  });

  it("an unknown data-app key shows the banner error, not the shortlist", () => {
    for (const m of [mount("no-such-app"), render("no-such-app", SHORTLIST)]) {
      const banner = m.root().querySelector(".banner-error");
      expect(banner?.textContent).toBe("This view isn't available in this version.");
      expect(m.root().querySelector(".glance")).toBeNull();
      expect(m.root().textContent).not.toContain("Loading shortlist");
    }
  });

  it("no registered app other than shortlist renders the shortlist screen", () => {
    for (const key of Object.keys(APP_URIS) as AppName[]) {
      if (key === "shortlist") continue;
      const root = render(key, FIXTURES[key]).root();
      expect(root.querySelector(".glance"), key).toBeNull();
      expect(root.textContent, key).not.toContain("Loading shortlist");
    }
  });
});

// PANT-3100: every Ignore opens an inline reason strip; nothing is sent until a chip is chosen.
describe("Ignore reason strip", () => {
  function buttons(root: HTMLElement, selector = "button"): HTMLButtonElement[] {
    return [...root.querySelectorAll(selector)] as unknown as HTMLButtonElement[];
  }
  function byText(root: HTMLElement, text: string, selector = "button"): HTMLButtonElement {
    const found = buttons(root, selector).find((b) => b.textContent === text);
    if (!found) throw new Error(`no button "${text}"`);
    return found;
  }
  /** act() runs the tool call on a microtask. */
  function flush(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }
  function strip(root: HTMLElement): HTMLElement | null {
    return root.querySelector(".ignore-strip") as unknown as HTMLElement | null;
  }
  function stripIgnore(root: HTMLElement): HTMLButtonElement {
    return byText(strip(root)!, "Ignore", ".row-actions button");
  }
  function typeNote(root: HTMLElement, text: string): void {
    const input = root.querySelector(".ignore-note") as unknown as HTMLInputElement;
    input.value = text;
    input.dispatchEvent(new (input.ownerDocument.defaultView as unknown as typeof globalThis).Event("input"));
  }

  it("Gig detail: Ignore opens the strip with core then config chips; Ignore stays disabled until a chip is chosen", async () => {
    const m = render("gig-detail", GIG);
    expect(strip(m.root())).toBeNull();
    byText(m.root(), "Ignore", ".detail-head .row-actions button").click();

    const s = strip(m.root())!;
    expect(s).not.toBeNull();
    expect(buttons(s, ".chip").map((c) => c.textContent)).toEqual(["Not a fit", "Other", "Owner reason"]);
    expect(buttons(s, ".chip").every((c) => c.getAttribute("aria-pressed") === "false")).toBe(true);
    expect(stripIgnore(m.root()).disabled).toBe(true);
    expect(stripIgnore(m.root()).getAttribute("aria-label")).toBe("Ignore (choose a reason first)");
    stripIgnore(m.root()).click();
    await flush();
    expect(m.app.calls).toEqual([]);

    byText(m.root(), "Owner reason", ".chip").click();
    expect(byText(m.root(), "Owner reason", ".chip").getAttribute("aria-pressed")).toBe("true");
    expect(stripIgnore(m.root()).disabled).toBe(false);
    typeNote(m.root(), "  hands-on coding  ");
    stripIgnore(m.root()).click();
    await flush();
    expect(m.app.calls).toEqual([
      { name: "update_gig_status", arguments: { key: "boarda:1", status: "ignored", reason: "Owner reason: hands-on coding" } },
    ]);
  });

  it("Gig detail: choosing 'ignored' in the status select opens the strip instead of saving; Cancel closes it", async () => {
    const m = render("gig-detail", GIG);
    const sel = m.root().querySelector(".detail-head select") as unknown as HTMLSelectElement;
    sel.value = "ignored";
    sel.dispatchEvent(new (sel.ownerDocument.defaultView as unknown as typeof globalThis).Event("change"));
    expect(m.app.calls).toEqual([]);
    expect(strip(m.root())).not.toBeNull();
    byText(strip(m.root())!, "Cancel").click();
    expect(strip(m.root())).toBeNull();
    expect(m.app.calls).toEqual([]);
  });

  it("Shortlist: a row's 'ignored' status opens the strip and sends the chip alone when there's no note", async () => {
    const m = render("shortlist", SHORTLIST);
    const sel = m.root().querySelector("td[data-label=Status] select") as unknown as HTMLSelectElement;
    sel.value = "ignored";
    sel.dispatchEvent(new (sel.ownerDocument.defaultView as unknown as typeof globalThis).Event("change"));
    expect(m.app.calls).toEqual([]);
    const s = strip(m.root())!;
    expect(s.textContent).toContain("Why ignore Fractional CTO?");
    expect(buttons(s, ".chip").map((c) => c.textContent)).toEqual(["Not a fit", "Other", "Owner reason"]);
    byText(m.root(), "Not a fit", ".chip").click();
    stripIgnore(m.root()).click();
    await flush();
    expect(m.app.calls).toEqual([
      { name: "update_gig_status", arguments: { key: "boarda:1", status: "ignored", reason: "Not a fit" } },
    ]);
  });

  it("Shortlist opened for another search profile (#660) sends every call to that profile", async () => {
    const m = mount("shortlist");
    m.app.ontoolresult?.({
      structuredContent: SHORTLIST,
      content: [{ type: "text", text: "2 gigs" }, { type: "text", text: "Search profile: Kim Fixture (kim-fixture)" }],
    });
    const sel = m.root().querySelector("td[data-label=Status] select") as unknown as HTMLSelectElement;
    sel.value = "ignored";
    sel.dispatchEvent(new (sel.ownerDocument.defaultView as unknown as typeof globalThis).Event("change"));
    byText(m.root(), "Not a fit", ".chip").click();
    stripIgnore(m.root()).click();
    await flush();
    expect(m.app.calls).toEqual([
      { name: "update_gig_status", arguments: { key: "boarda:1", status: "ignored", reason: "Not a fit", searchProfile: "kim-fixture" } },
    ]);
  });

  it("Shortlist: a bulk ignore sends one reason for every selected key", async () => {
    const m = render("shortlist", SHORTLIST);
    const all = m.root().querySelector("th.c-check input") as unknown as HTMLInputElement;
    all.checked = true;
    all.dispatchEvent(new (all.ownerDocument.defaultView as unknown as typeof globalThis).Event("change"));
    byText(m.root(), "Ignore", ".bulk button").click();
    expect(m.app.calls).toEqual([]);
    expect(strip(m.root())!.textContent).toContain("Why ignore 2 selected gig(s)?");
    expect(stripIgnore(m.root()).disabled).toBe(true);
    byText(m.root(), "Other", ".chip").click();
    typeNote(m.root(), "duplicate postings");
    stripIgnore(m.root()).click();
    await flush();
    expect(m.app.calls).toEqual([
      { name: "bulk_update_gig_status", arguments: { keys: ["boarda:1", "boardb:2"], status: "ignored", reason: "Other: duplicate postings" } },
    ]);
  });
});

// PANT-3098: Today's compact stuck band (UI spec §1e).
describe("Today stuck band", () => {
  function stuckItem(n: number, over: Record<string, unknown> = {}) {
    return {
      issueId: `stuck:board-a:${n}:${NOON}`, kind: "stuck-application", gigKey: `board-a:${n}`, state: "stuck",
      reason: "captcha", applyPlatform: "ats-a", foundOn: "board-a", ageMs: 41 * 60_000,
      role: `Role ${n}`, company: `Company ${n}`, gigFound: true, ...over,
    };
  }
  function stuckIssue(n: number) {
    return {
      id: `stuck:board-a:${n}:${NOON}`, severity: "error", source: "apply", title: "Application stuck", message: "Stuck.",
      context: { kind: "stuck-application", gigKey: `board-a:${n}`, episodeStartedAt: NOON }, raisedAt: NOON, resolvedAt: null,
    };
  }
  const FOUR = [1, 2, 3, 4].map((n) => stuckItem(n));
  const withStuck = (items: unknown[], extra: Record<string, unknown> = {}) =>
    ({ ...TODAY, stuckCount: items.length, stuck: { count: items.length, items }, ...extra });
  function band(root: HTMLElement): HTMLElement | null {
    return root.querySelector("[data-slot='stuck-band'] .stuck-band") as unknown as HTMLElement | null;
  }
  function rows(root: HTMLElement): HTMLElement[] {
    return [...root.querySelectorAll("[data-slot='stuck-band'] .sc-row")] as unknown as HTMLElement[];
  }
  function flush(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  it("shows the red 'N Stuck' header, three rows, then 'All N on Boards'", () => {
    const m = render("now-today", withStuck(FOUR));
    const b = band(m.root())!;
    expect(b).not.toBeNull();
    const head = b.querySelector(".stuck-band-head .st")!;
    expect(head.getAttribute("data-status")).toBe("stuck");
    expect(head.className).toContain("st-red");
    expect(head.textContent).toMatch(/ 4 Stuck$/);
    expect(rows(m.root()).map((r) => r.getAttribute("data-gig"))).toEqual(["board-a:1", "board-a:2", "board-a:3"]);
    expect((b.querySelector("[data-action='open-boards']") as unknown as HTMLButtonElement).textContent).toBe("All 4 on Boards");
    expect(m.app.calls).toEqual([]);
  });

  it("clears the displayed question before sending only episode IDs to T3", async () => {
    const m = render("now-today", withStuck([stuckItem(1, {
      state: "reopened", episodeId: NOON, blockerReason: "captcha", questionId: "private-question",
    })]));
    m.app.callServerTool = async req => {
      m.app.calls.push(req);
      return { structuredContent: req.name === "open_today" ? withStuck([]) : { state: "owner-cleared" } };
    };
    (m.root().querySelector("[data-action='cleared']") as unknown as HTMLButtonElement).click();
    await flush();
    expect(m.app.calls[0]).toEqual({ name: "set_stuck_application_state",
      arguments: { gigKey: "board-a:1", episodeId: NOON, questionId: "private-question", state: "owner-cleared" } });
    expect(m.app.messages).toEqual([{ role: "user", content: [{ type: "text", text:
      `Work on stuck application board-a:1 episode ${NOON} (captcha on ats-a) with me.` }] }]);
  });

  it("asks with IDs only, then refreshes without taking a lease", async () => {
    const m = render("now-today", withStuck([stuckItem(1, { episodeId: NOON, blockerReason: "captcha", applyPlatform: "ats-a" })]));
    const click = (id: string) => (m.root().querySelector('[data-action="' + id + '"]') as unknown as HTMLButtonElement).click();
    click("work-together");
    await flush();
    expect(m.app.calls).toEqual([]);
    expect(m.app.messages).toEqual([{ role: "user", content: [{ type: "text", text:
      `Work on stuck application board-a:1 episode ${NOON} (captcha on ats-a) with me.` }] }]);
    expect(rows(m.root())[0]?.getAttribute("data-state")).toBe("asked");
    click("check-status");
    await flush();
    expect(m.app.calls).toEqual([{ name: "open_today", arguments: {} }]);
  });

  it("'All N on Boards' switches to Boards in place through read-only open_board_health, with no openLink", async () => {
    const m = render("now-today", withStuck(FOUR));
    (band(m.root())!.querySelector("[data-action='open-boards']") as unknown as HTMLButtonElement).click();
    await flush();
    expect(m.app.calls).toEqual([{ name: "open_board_health", arguments: {} }]);
    expect(m.app.links).toEqual([]);
    expect(m.root().textContent).toContain("Opening Boards");
    expect(m.root().querySelector("[data-slot='stuck-band']")).toBeNull();
  });

  it("each row has one button, Open gig, and no third-party text", () => {
    const root = render("now-today", withStuck([stuckItem(1, { evidence: { platform: "ats-a", text: "Page says hi" } })])).root();
    const [row] = rows(root);
    expect([...row!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Open gig"]);
    expect(row!.textContent).toContain("Role 1, Company 1");
    expect(row!.textContent).toContain("41m");
    expect(row!.textContent).not.toContain("Page says hi");
    expect(row!.querySelector(".quoted")).toBeNull();
  });

  it("Open gig switches to Gig detail in place through read-only open_gig, with no write tool and no openLink", async () => {
    const m = render("now-today", withStuck(FOUR));
    (rows(m.root())[1]!.querySelector("[data-action='open-gig']") as unknown as HTMLButtonElement).click();
    await flush();
    expect(m.app.calls).toEqual([{ name: "open_gig", arguments: { key: "board-a:2" } }]);
    expect(m.app.links).toEqual([]);
    expect(m.root().textContent).toContain("Opening gig");
    expect(m.root().querySelector("[data-slot='stuck-band']")).toBeNull();
  });

  it("a stuck item whose gig is gone shows its key and 'Gig not found', with no button", () => {
    const root = render("now-today", withStuck([stuckItem(9, { role: "board-a:9", company: "Gig not found", gigFound: false })])).root();
    const [row] = rows(root);
    expect(row!.textContent).toContain("board-a:9, Gig not found");
    expect(row!.querySelector("button")).toBeNull();
  });

  it("an empty stuck list draws no band", () => {
    const root = render("now-today", withStuck([])).root();
    expect(root.querySelector("[data-slot='stuck-band']")?.childNodes.length).toBe(0);
  });

  it("no stuck item appears both in the band and in the Needs-you list", () => {
    const payload = withStuck(FOUR, { openIssues: [...TODAY.openIssues, stuckIssue(1), stuckIssue(2)] });
    const root = render("now-today", payload).root();
    const bandKeys = new Set(rows(root).map((r) => r.getAttribute("data-gig")));
    const needsYou = [...root.querySelectorAll("section")].find((s) => s.querySelector("h2")?.textContent === "Needs you")!;
    const listed = [...needsYou.querySelectorAll("tbody tr")].map((tr) => tr.textContent ?? "");
    expect(listed).toHaveLength(TODAY.openIssues.length);
    const twice = [...bandKeys].filter((k) => listed.some((t) => t.includes("Application stuck") || t.includes(k!)));
    expect(twice).toEqual([]);
  });

  it("today.js limits writes to state and optional ignore and never calls resume or app.openLink", () => {
    const src = viewScript("now-today").split("// ---- ui/screens/today.js ----")[1]!.split("// ---- ui/")[0]!;
    expect(src).not.toMatch(/openLink|openExternal|window\.open|location\./);
    const tools = [...src.matchAll(/callTool\(\s*"([^"]+)"/g)].map((x) => x[1]);
    expect(tools).toEqual(["open_today", "set_stuck_application_state", "update_gig_status"]);
  });
});

// PANT-3107: the Boards app (open_board_health).
describe("Boards", () => {
  it("renders the platform model with matching SVG counts and accessible table cells", () => {
    const day = "2026-03-09";
    const chart = platformLevelChartModel({
      groupBy: "applied-on", range: { from: day, to: day },
      rows: [["Lever", "Indeed"], ["Lever"], []].map(platform => ({
        submittedAt: day, dateKnown: true, dimensions: { platform },
      })),
    });
    const root = render("boards", { ...BOARDS, chart }).root();
    const image = root.querySelector('.pc-chart[role="img"]')!;
    expect(image.getAttribute("aria-label")).toBe("Applied on · Applications by platform, last 7 days: Lever 2, Indeed 1, Unknown 1.");
    const bars = [...image.querySelectorAll(".pc-row")].map(r =>
      [r.getAttribute("data-row"), r.querySelector("svg rect.pc-plain")?.getAttribute("data-count")]);
    expect(bars).toEqual([["lever", "2"], ["indeed", "1"], ["unknown", "1"]]);
    expect([...root.querySelectorAll("table.sr-only.pc-table tbody tr")].map(r =>
      [r.getAttribute("data-row"), r.querySelector("td")?.textContent])).toEqual(bars);
    expect(root.querySelector('[data-metric="applied-total"]')?.textContent).toBe("3");
    expect(root.querySelector(".pc-foot")?.textContent).toBe(chart.multiTagNote);
    expect(root.textContent).toContain("Set priority levels to break this down.");
    expect(root.textContent).toContain("3 applications were recorded before tagging; their platform is inferred.");
  });

  it.each(["applied-on", "found-on"] as const)("renders %s and requests the other grouping for the selected day", async groupBy => {
    const day = BOARDS.day;
    const chart = platformLevelChartModel({
      groupBy, range: { from: day, to: day },
      rows: ["wellfound", "unknown", "unknown"].map(discoveryBoard => ({
        submittedAt: day, dateKnown: true, dimensions: { platform: ["Ignored"] }, discoveryBoard,
        applyPlatforms: discoveryBoard === "unknown" ? [] : ["lever", "ashby"],
      })),
    });
    const m = render("boards", { ...BOARDS, chart });
    const root = m.root();
    const bars = [...root.querySelectorAll(".pc-row")].map(r =>
      [r.getAttribute("data-row"), r.querySelector(".pc-plain")?.getAttribute("data-count")]);
    expect(bars).toEqual(chart.rows.map(r => [r.key, String(r.total)]));
    expect(bars.at(-1)).toEqual(["unknown", "2"]);
    expect([...root.querySelectorAll(".pc-table tbody tr")].map(r =>
      [r.getAttribute("data-row"), r.querySelector("td")?.textContent])).toEqual(bars);
    const details = root.querySelector(".pc details")!;
    expect(details.hasAttribute("open")).toBe(false);
    expect([...details.querySelectorAll("tbody tr")].map(r => [...r.children].map(c => c.textContent)))
      .toEqual(chart.foundByApplied.map(p => [p.found, p.applied, String(p.count)]));
    expect(root.textContent).not.toContain("recorded before tagging");
    const label = groupBy === "found-on" ? "Found on" : "Applied on";
    expect(root.querySelector(".pc-chart")?.getAttribute("aria-label")).toContain(label);
    expect(root.querySelector('.pc [aria-pressed="true"]')?.textContent).toBe(label);
    root.querySelector<HTMLButtonElement>('.pc [aria-pressed="false"]')!.click();
    await flush();
    expect(m.app.calls).toEqual([{ name: "open_board_health", arguments: {
      day, groupBy: groupBy === "found-on" ? "applied-on" : "found-on",
    } }]);
  });

  function flush(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }
  function cards(root: HTMLElement): HTMLElement[] {
    return [...root.querySelectorAll(".boards-stuck .sc-card")] as unknown as HTMLElement[];
  }
  function section(root: HTMLElement, heading: string): HTMLElement | undefined {
    return ([...root.querySelectorAll("section")] as unknown as HTMLElement[]).find((s) => s.querySelector("h2")?.textContent === heading);
  }

  it("leads with the red band, then the three oldest stuck cards in full, then '+1 more' that expands in place", () => {
    const m = render("boards", BOARDS);
    const band = m.root().querySelector(".stuck-band") as unknown as HTMLElement;
    expect(band.querySelector("h2")?.textContent).toBe("4 applications stuck. Each one needs you.");
    expect(cards(m.root()).map((c) => c.getAttribute("data-gig"))).toEqual(["board-a:1", "board-a:2", "board-a:3"]);
    const more = band.querySelector("[data-action='boards-more']") as unknown as HTMLButtonElement;
    expect(more.textContent).toBe("+1 more");
    more.click();
    expect(cards(m.root()).map((c) => c.getAttribute("data-gig"))).toEqual(["board-a:1", "board-a:2", "board-a:3", "board-a:4"]);
    expect(m.root().querySelector("[data-action='boards-more']")).toBeNull();
    expect(m.app.calls).toEqual([]);
  });

  it("a card with no stuck_work state shows Open gig only; a gone gig shows none", () => {
    const root = render("boards", { ...BOARDS, stuckCount: 2, stuck: [boardsStuck(1), boardsStuck(2, { gigFound: false, company: "Gig not found" })] }).root();
    const [first, gone] = cards(root);
    expect([...first!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Open gig"]);
    expect(gone!.querySelector("button")).toBeNull();
  });

  it("Open gig on a card uses Today's handler: read-only open_gig, no openLink", async () => {
    const m = render("boards", BOARDS);
    (cards(m.root())[0]!.querySelector("[data-action='open-gig']") as unknown as HTMLButtonElement).click();
    await flush();
    expect(m.app.calls).toEqual([{ name: "open_gig", arguments: { key: "board-a:1" } }]);
    expect(m.app.links).toEqual([]);
  });

  it("third-party text is muted, prefixed and set as text", () => {
    const root = render("boards", { ...BOARDS, stuck: [boardsStuck(1, { evidence: { platform: "ats-a", text: "<b>Verify</b> you are human" } })] }).root();
    const quoted = root.querySelector(".boards-stuck .quoted")!;
    expect(quoted.className).toContain("muted");
    expect(quoted.textContent).toContain("Text from ats-a:");
    expect(quoted.textContent).toContain("<b>Verify</b>");
    expect(quoted.querySelector("b")).toBeNull();
  });

  it("Closed today shows one-line terminal cards, with Undo on the abandoned one", () => {
    const root = render("boards", BOARDS).root();
    const closed = section(root, "Closed today")!;
    const rows = [...closed.querySelectorAll(".sc-closed")] as unknown as HTMLElement[];
    expect(rows.map((r) => r.getAttribute("data-state"))).toEqual(["abandoned", "submitted"]);
    expect([...rows[0]!.querySelectorAll("button")].map((b) => b.textContent)).toContain("Undo");
    expect([...rows[1]!.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Undo");
  });

  it("shows one live light per board, every light, with the fixes as buttons", () => {
    const root = render("boards", BOARDS).root();
    const lights = [...root.querySelectorAll("tr[data-light]")].map((tr) => tr.getAttribute("data-light"));
    expect(lights).toEqual(["worked", "partial", "not-worked", "not-yet", "no-data"]);
    expect(root.querySelector(".lights-live")).not.toBeNull();
    expect([...root.querySelectorAll(".lights-fix button")].map((b) => b.textContent)).toEqual(["Open in T3 tab", "Retry source"]);
    expect(root.textContent).toContain("Cause for board-c.");
  });

  it("Retry source calls retry_source for each of the board's sources, then re-reads open_board_health", async () => {
    const m = render("boards", BOARDS);
    const calls: { name: string; arguments: Record<string, unknown> }[] = [];
    m.app.callServerTool = (req) => {
      calls.push(req);
      return Promise.resolve({ structuredContent: req.name === "open_board_health" ? BOARDS : { ok: true } }) as never;
    };
    (m.root().querySelector(".lights-fix [data-action='retry-source']") as unknown as HTMLButtonElement).click();
    for (let i = 0; i < 5; i++) await flush();
    expect(calls).toEqual([
      { name: "retry_source", arguments: { sourceId: "board-c-1" } },
      { name: "retry_source", arguments: { sourceId: "board-c-2" } },
      { name: "open_board_health", arguments: {} },
    ]);
    expect(m.app.links).toEqual([]);
  });

  it("the empty payload draws no band and no Closed today, and the lights say No data", () => {
    const root = render("boards", BOARDS_EMPTY).root();
    expect(root.querySelector(".stuck-band")).toBeNull();
    expect(section(root, "Closed today")).toBeUndefined();
    expect(root.querySelector(".lights .empty [data-status='no-data']")).not.toBeNull();
    expect(root.querySelector(".banner-error")).toBeNull();
  });

  it("boards.js never calls app.openLink or a link opener, and offers no Copy link", () => {
    const src = viewScript("boards").split("// ---- ui/screens/boards.js ----")[1]!.split("// ---- ui/")[0]!;
    expect(src).not.toMatch(/openLink|openExternal|window\.open|location\.|clipboard/);
    const tools = [...src.matchAll(/callTool\(\s*"([^"]+)"/g)].map((x) => x[1]).sort();
    expect(tools).toEqual(["open_board_health", "retry_source"]);
    const labels = [...render("boards", BOARDS).root().querySelectorAll("button")].map((b) => b.textContent ?? "");
    expect(labels.some((l) => /copy link/i.test(l))).toBe(false);
  });
});

const testLevels = ["Alpha", "Beta", "Gamma"].map((label, index) => ({ id: label.toLowerCase(), label, index }));

it("shows only configured labels or No level on both gig surfaces and forwards the selected id", async () => {
  for (const fields of [{ levelId: "alpha", levelLabel: "Alpha", levelIndex: 0 }, { levelId: null, levelLabel: null, levelIndex: null }]) {
    const shortlist = render("shortlist", { ...SHORTLIST, levels: testLevels, rows: [{ ...SHORTLIST.rows[0], ...fields }] });
    const detail = render("gig-detail", { ...GIG, levels: testLevels, gig: { ...GIG.gig, ...fields } });
    for (const m of [shortlist, detail]) {
      expect(m.root().querySelector(".lvl-pill")?.textContent).toBe(fields.levelLabel ?? "No level");
      expect(m.root().querySelectorAll('[aria-label="Priority level"] option')).toHaveLength(5);
    }
    const filter = shortlist.root().querySelector<HTMLSelectElement>('[aria-label="Priority level"]')!;
    filter.value = "beta";
    filter.dispatchEvent(new (filter.ownerDocument.defaultView!.Event)("change"));
    await Promise.resolve();
    expect(shortlist.app.calls[0]).toMatchObject({ name: "open_shortlist", arguments: { levelId: "beta" } });
  }
  for (const m of [render("shortlist", SHORTLIST), render("gig-detail", GIG)]) {
    expect(m.root().querySelector('.lvl-pill, [aria-label="Priority level"]')).toBeNull();
  }
});

it.each(["applied-on", "found-on"] as const)("matches %s leveled bars, table, application totals, causes and daily metrics", groupBy => {
  const options = { groupBy, range: { from: BOARDS.day, to: BOARDS.day },
    rows: ["alpha", "beta", "gamma", null, null, null].map((levelId, i) => ({
      levelId, dateKnown: true, submittedAt: BOARDS.day, dimensions: { platform: ["Ignored"] },
      discoveryBoard: "wellfound", applyPlatforms: i ? ["lever"] : ["lever", "ashby"],
      unleveledCause: i === 5 ? "title-only" as const : "no-rate" as const,
    })) };
  const chart = platformLevelChartModel({ ...options, levels: testLevels });
  expect(chart.rows.map(r => r.segments.reduce((n, s) => n + s.count, 0)))
    .toEqual(platformLevelChartModel(options).rows.map(r => r.total));
  const key = groupBy === "found-on" ? "wellfound" : "lever";
  expect(chart.rows.map(r => r.key)).toEqual(groupBy === "found-on" ? [key] : [key, "ashby"]);
  expect(chart.totals).toEqual([1, 1, 1, 3]);
  expect(chart.foundRows[0]?.segments).toEqual(chart.rows[0]?.segments);
  const boards = render("boards", { ...BOARDS, chart }).root();
  const daily = render("daily-report", { ...REPORT, applied: chart, summary: { ...REPORT.summary, applied: { value: 6, known: true } } }).root();
  const metrics = (root: HTMLElement) => [...root.querySelectorAll("[data-metric]:not([data-metric=daily-applied])")].map(el => [el.getAttribute("data-metric"), el.textContent]).sort();
  expect(metrics(daily)).toEqual(metrics(boards));
  expect(daily.querySelector(".tile")?.getAttribute("title")).toBe("Alpha: 1, Beta: 1, Gamma: 1, No level: 3");
  for (const root of [boards, daily]) {
    expect([...root.querySelectorAll(`.pc-row[data-row="${key}"] rect[data-count]`)].map(el => el.getAttribute("data-count"))).toEqual(["1","1","1","3"]);
    expect([...root.querySelectorAll(`.pc-table [data-row="${key}"] td`)].map(el => el.textContent)).toEqual(["1","1","1","3","6"]);
    expect([...root.querySelectorAll(".pc details li")].map(el => el.textContent)).toEqual(["No rate listed: 2", "Title only: 1"]);
  }
});

it("renders pacing with matching counts, literal collapsed notices and grouped roles", () => {
  const n = (value: number) => ({ value, known: true });
  const notice = "<img src=x onerror=alert(1)>";
  const row = { platform: "demo", state: "open", budget: n(3), used: n(1), left: n(2), budgetFrom: "your setting" };
  const root = render("daily-report", { ...REPORT,
    applied: { ...reportChart, levels: testLevels, totals: [0, 0, 0, 1] },
    target: { target: 1, applied: n(1), overBy: n(0), byLevel: [0, 0, 0, 1].map(value => ({ count: n(value) })),
      stoppedBy: { platform: "sample", detail: "window full" } },
    platformLimits: [row, { ...row, platform: "sample", budgetFrom: "learned (lower than yours)",
      evidence: { kind: "discovered", thirdPartyText: { text: notice } } },
      { platform: "other", state: "unknown", budget: unknown, left: unknown, used: unknown }],
    employerHolds: [{ employerLabel: "Demo Works", roles: [
      { title: "One", state: "held", levelId: "alpha", levelLabel: "Alpha", reason: "cap full" },
      { title: "Two", state: "skipped", reason: "higher sibling" }] }],
  }).root();
  expect([...root.querySelectorAll('[data-metric="daily-applied"]')].map(el => el.textContent)).toEqual(["1", "1"]);
  expect(root.querySelector('rect[fill="url(#daily-target-hatch)"]')).toBeTruthy();
  expect(root.textContent).toContain("Stopped by sample · window full");
  expect(root.querySelectorAll(".limit-evidence")).toHaveLength(1);
  expect(root.querySelector<HTMLDetailsElement>(".limit-evidence details")?.open).toBe(false);
  expect(root.querySelector(".quoted")?.textContent).toContain(notice);
  expect(root.querySelector(".quoted img")).toBeNull();
  expect(root.querySelector('[data-platform="other"]')?.textContent).toContain("————? Limit unknown");
  for (const text of ["your setting", "learned (lower than yours)", "Demo Works", "cap full", "higher sibling"])
    expect(root.textContent).toContain(text);
});

it("renders empty pacing sections with an agent request", () => {
  const root = render("daily-report", { ...REPORT, summary: { ...REPORT.summary, applied: { known: true, value: 0 } },
    target: { target: null }, platformLimits: [], employerHolds: [] }).root();
  for (const text of ["No daily target set. Ask me to set one.", "— Limit unknown", "No employer holds recorded."])
    expect(root.textContent).toContain(text);
});
