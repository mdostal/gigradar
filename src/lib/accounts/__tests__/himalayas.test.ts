import { expect, it } from "vitest";
import { useIsolatedGigradarHome, validConfigDoc } from "../../../mcp/__tests__/mcp-test-helpers.js";
import { ConfigSchema } from "../../config/schema.js";
import { latestProfileViews } from "../../store/profile-snapshots.js";
import { getWeeklyReview, setReviewActionStatus } from "../../store/weekly-reviews.js";
import { experience, overview, preferences, privacy, readHimalayas } from "../himalayas.js";
import { runWeeklyReview } from "../weekly-review.js";

useIsolatedGigradarHome();

const talent = "https://himalayas.app/@invented";
const home = '<a href="/@invented?secret=ignore">View profile</a><dt>Verification</dt><dd>Verified</dd><dt>Plan</dt><dd>Free</dd>';
const role = (title: string, dates: string) =>
  `<main><article><h3>${title}</h3><p>Cloud Orchard</p><time>${dates}</time></article></main>`;

async function review(state: string, day = 1) {
  const raw = validConfigDoc({
    accounts: [{ id: "peak", platform: "himalayas", profileUrl: "https://himalayas.app/@obsolete" }],
    weeklyReview: { day: "monday", time: "09:00", cdpUrl: "env:INVENTED_CDP" },
  });
  const pages: Record<string, string> = {
    [overview]: home,
    [experience]: role("Director", "Jan 2022 – Present"),
    [preferences]: '<input name="jobTypes" checked type="checkbox" value="Contract"><input name="jobTypes" type="checkbox" value="Temporary"><dt>Availability</dt><dd>Available</dd><dt>Salary</dt><dd>987654</dd>',
    [privacy]: `<select name="visibility"><option>Public</option><option selected>${state}</option></select><dt>Connected agents</dt><dd>None</dd>`,
    [talent]: role("Lead", "2021 – 2024") + '<dt>Job types</dt><dd>Full-time</dd><dt>Availability</dt><dd>Unavailable</dd><dt>Salary expectations</dt><dd>$123456</dd>',
  };
  const visited: string[] = [];
  await runWeeklyReview({
    raw, config: ConfigSchema.parse(raw), now: new Date(Date.UTC(2026, 11, day)), slot: String(day),
    captureHtml: async ({ url }) => {
      visited.push(url);
      return state === "signed-out" ? "<h1>Sign in</h1>" : pages[url] ?? "<nav></nav>";
    },
  });
  const account = getWeeklyReview().review!.accounts[0]!;
  const views = latestProfileViews("peak", "himalayas");
  expect(JSON.stringify({ account, views })).not.toMatch(/987654|123456|secret=|Temporary/);
  expect(visited).not.toContain("https://himalayas.app/@obsolete");
  return { account, visited, evidence: views[0]?.fields.himalayas };
}

it.each(["public", "unlisted"])("compares separate %s talent evidence without amounts", async state => {
  const { account, visited, evidence } = await review(state);
  expect(visited).toEqual(expect.arrayContaining([overview, experience, preferences, privacy, talent]));
  expect(evidence?.experience?.employment).toEqual([{ employer: "Cloud Orchard", title: "Director", start: "2022-01", end: null }]);
  expect(evidence?.talent?.employment?.[0]).toMatchObject({ title: "Lead", start: "2021", end: "2024" });
  expect(account.findings.map(f => f.field).sort()).toEqual(["availability", "employment", "jobTypes", "rate"]);
  expect(account.controls).toEqual([
    { label: "verification", value: "Verified", url: overview },
    { label: "plan", value: "Free", url: overview },
    { label: "visibility", value: state, url: privacy },
    { label: "connected agents", value: "None", url: privacy },
  ]);
  expect(account.suggestions.map(s => s.url).sort()).toEqual([experience, preferences, preferences, privacy].sort());
  expect(account.suggestions.some(s => s.title.includes("Privately review compensation"))).toBe(true);
});

it.each(["private", "signed-out"])("does not reuse public evidence when %s", async state => {
  await review("public");
  const { account, visited } = await review(state, 8);
  expect(visited).not.toContain(talent);
  expect(account.suggestions).toEqual([]);
  expect(account.findings).toEqual([]);
  if (state === "private") expect(account.controls).toContainEqual({ label: "visibility", value: state, url: privacy });
  else {
    expect(account.controls).toBeUndefined();
    expect(account.needsHuman?.pages.some(page => page.url === overview)).toBe(true);
  }
});

it("rejects unrelated or ambiguous talent links", () => {
  for (const html of ['<a href="https://elsewhere.invalid/@invented">View</a>', home + '<a href="/@other">Other</a>']) {
    expect(readHimalayas([{ url: overview, html }]).overview.talentUrl).toBeUndefined();
  }
});

it("keeps a compensation review dismissed when only the visibility label changes", async () => {
  const first = await review("public");
  const action = first.account.suggestions.find(item => item.url === privacy)!;
  setReviewActionStatus(action.id, "dismissed");
  const second = await review("unlisted", 8);
  expect(second.account.suggestions.some(item => item.url === privacy)).toBe(false);
  expect(second.account.findings.some(item => item.kind === "exposure")).toBe(true);
});
