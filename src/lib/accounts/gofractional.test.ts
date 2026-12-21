import { closeDb, getDb } from "../store/db.js";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { expect, it } from "vitest";
import { useIsolatedGigradarHome, validConfigDoc } from "../../mcp/__tests__/mcp-test-helpers.js";
import { ConfigSchema } from "../config/schema.js";
import { diffWatchItems } from "../store/platform-watch.js";
import { latestProfileViews } from "../store/profile-snapshots.js";
import { getWeeklyReview } from "../store/weekly-reviews.js";
import { importProfileSnapshot } from "./import-profile.js";
import { getPlatform } from "./platforms.js";
import { watchPageExtractor } from "./platform-watch-page.js";
import { runWeeklyReview } from "./weekly-review.js";

useIsolatedGigradarHome();
const app = "https://app.gofractional.com";
const work = (hours: number, enabled: boolean) => `<main>
  <input name="hourlyRate" value="$987/hr">
  <input name="hoursPerWeekAvailable" type="range" max="40" value="${hours}">40
  <button role="switch" aria-label="Open to full-time" aria-checked="${enabled}"></button>
</main>`;

it.each([0, 12])("captures %i hours instead of the limit and omits private settings", (hours) => {
  const { document } = parseHTML(work(hours, !!hours));
  const result = runInNewContext(getPlatform("gofractional")!.profileExtractorScript!, {
    document, URL, location: { href: app + "/settings/work" },
  });
  expect(JSON.parse(result).views).toEqual([{ view: "editor", availability: hours + " hrs/week, full-time " + (hours ? "on" : "off") }]);
  expect(result).not.toContain("987");
});

it("keeps four surfaces separate and cites the editor for stale copy in weekly actions", async () => {
  const member = "https://www.gofractional.com/member/example";
  const raw = validConfigDoc({
    accounts: [{ id: "gf", platform: "gofractional", profileUrl: member }],
    weeklyReview: { day: "monday", time: "09:00", cdpUrl: "env:INVENTED_CDP" },
  });
  const pages: Record<string, string> = {
    [member]: '<span itemprop="headline">Current title</span>',
    [app + "/profile"]: '<form><input name="headline" value="Current title"></form><aside data-testid="client-preview"><span itemprop="headline">Old title</span></aside>',
    [app + "/pro"]: '<article data-testid="pro-card"><span itemprop="headline">Old Pro title</span></article>',
    [app + "/settings/work"]: work(12, false),
  };
  const visited: string[] = [];
  await runWeeklyReview({ raw, config: ConfigSchema.parse(raw), now: new Date("2026-12-21"), slot: "gf",
    captureHtml: async ({ url }) => {
      visited.push(url);
      return pages[url] ?? "<main></main>";
    } });
  expect(visited).toEqual(expect.arrayContaining(["/community", "/settings/notifications", "/partnerships"].map(path => app + path)));
  expect(visited).not.toContain(app + "/profile/preferences");
  const views = latestProfileViews("gf", "gofractional");
  expect(views.map(v => v.view)).toEqual(["client", "editor", "pro", "public"]);
  const entry = getWeeklyReview().review!.accounts[0]!;
  for (const view of ["client", "pro"]) {
    expect(entry.suggestions).toContainEqual(expect.objectContaining({ title: "Review stale " + view + " headline", url: app + "/profile" }));
  }
  expect(JSON.stringify([views, entry])).not.toContain("$987");
});

it("tracks upcoming dates, points, benefits, waitlists and notification switches without reward URLs", () => {
  const community = watchPageExtractor("program", app + "/community");
  const intro = community.parse(`<main><article><h2>Intro</h2><time datetime="2027-01-03"></time>
    <dl><dt>Status</dt><dd>Upcoming</dd><dt>Points</dt><dd>50</dd></dl><a href="/reward">Claim</a></article></main>`);
  expect(intro[0]).toMatchObject({ dates: "2027-01-03", state: "Upcoming · 50" });
  expect(intro[0]?.url).toBeUndefined();
  const program = watchPageExtractor("program", app + "/partnerships");
  const card = '<main><section><h2>Partners</h2><dl><dt>Access</dt><dd>Waitlist</dd><dt>Benefits</dt><dd>Credits</dd></dl></section></main>';
  expect(program.parse(card)[0]).toMatchObject({ state: "Waitlist", terms: "Credits" });
  expect(diffWatchItems(program.parse(card), program.parse(card.replace("Waitlist", "Active").replace("Credits", "Passes")))[0]?.description).toContain("terms, your status");
  const settings = watchPageExtractor("notifications", app + "/settings/notifications");
  const { document } = parseHTML('<main><button role="switch" aria-label="Intros" aria-checked="false"></button></main>');
  const before = document.toString();
  expect(runInNewContext(settings.script, { document, URL })).toContainEqual({ kind: "notification", title: "Intros", state: "false" });
  expect(document.toString()).toBe(before);
});

it("preserves snapshot IDs and permits new views when upgrading a three-view database", () => {
  getDb().exec(`
    DROP TABLE profile_snapshots;
    CREATE TABLE profile_snapshots (
      id INTEGER PRIMARY KEY, account_id TEXT, platform TEXT,
      view TEXT CHECK(view IN ('public','preview','client')), taken_at TEXT, snapshot TEXT
    );
    INSERT INTO profile_snapshots VALUES (42,'gf','gofractional','public','2026-01-01','{}');
  `);
  closeDb();
  const db = getDb();
  db.exec("INSERT INTO profile_snapshots VALUES (43,'gf','gofractional','pro','2026-01-02','{}')");
  expect(db.prepare("SELECT id, view FROM profile_snapshots ORDER BY id").all()).toEqual([
    { id: 42, view: "public" }, { id: 43, view: "pro" },
  ]);
});

it("requests an unrendered client view and accepts a same-URL manual capture", async () => {
  const raw = validConfigDoc({ accounts: [{ id: "gf", platform: "gofractional" }] });
  await runWeeklyReview({ raw, config: ConfigSchema.parse(raw), now: new Date("2026-12-21"), slot: "manual" });
  const pages = getWeeklyReview().review!.accounts[0]!.needsHuman!.pages;
  const client = pages.find(page => page.label === "View as client")!;
  expect(client.arguments.view).toBe("client");
  const result = await importProfileSnapshot({
    ...client.arguments, accountId: "gf", html: '<span itemprop="headline">Old client copy</span>',
  }, { raw });
  expect(result.latestViews[0]?.view).toBe("client");
});
