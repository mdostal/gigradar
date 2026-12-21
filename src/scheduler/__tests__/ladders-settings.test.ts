import { parseHTML } from "linkedom";
import { afterEach, expect, it, vi } from "vitest";
import { runWeeklyReview } from "../../lib/accounts/weekly-review.js";
import { ConfigSchema } from "../../lib/config/schema.js";
import { getWeeklyReview } from "../../lib/store/weekly-reviews.js";
import { useIsolatedGigradarHome, validConfigDoc } from "../../mcp/__tests__/mcp-test-helpers.js";

useIsolatedGigradarHome();
const origin = "https://www.theladders.com";
const account = origin + "/account-info";
const resumes = origin + "/my-resume";
const form = '<form><input name="officeZip" value="00000"><input name="homeZipCode" value="01234-1234"><input name="email" value="private@example.test"><input type="hidden" value="secret"></form>';
const documents = `<aside>Upgrade to Premium</aside>
  <li class="resume-item"><span class="resume-name">Alpha.pdf</span><time datetime="2026-01-02">January</time></li>
  <li class="resume-item"><span class="resume-name">Beta.docx</span><span class="upload-date">Feb 2, 2026</span></li>`;
const pages = new Map<string, string>();

vi.mock("../../lib/auth/browser-session.js", () => ({
  withBrowserSession: async ({ url }: { url: string }, run: Function) => {
    vi.stubGlobal("location", new URL(url));
    vi.stubGlobal("document", parseHTML(pages.get(url) ?? "").document);
    return run({ evaluate: (reader: Function, target: string) => reader(target) });
  },
}));
afterEach(() => vi.unstubAllGlobals());

async function review(zip?: string, settings = form, uploads = documents) {
  pages.set(account, settings);
  pages.set(resumes, uploads);
  const raw = validConfigDoc({
    profile: { name: "Example", roles: [], skills: [], timezone: "UTC",
      homeBase: { city: "Example", lat: 0, lng: 0, zip } },
    accounts: [{ id: "test", platform: "ladders", profileUrl: origin + "/member/profile" }],
    weeklyReview: { day: "monday", time: "09:00", cdpUrl: "env:INVENTED_CDP" },
  });
  const captureHtml = vi.fn(async () => "");
  await runWeeklyReview({ slot: "2026-12-07", now: new Date("2026-12-07"), raw, config: ConfigSchema.parse(raw), captureHtml });
  expect(captureHtml).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "profile" }), expect.anything());
  return getWeeklyReview().review!.accounts[0]!;
}

it("compares privately and keeps each document paired with its upload date", async () => {
  const entry = await review("54321");
  expect(entry.ladders).toEqual({ homeZip: "mismatch", resumes: [
    { name: "Alpha.pdf", uploaded: "2026-01-02" }, { name: "Beta.docx", uploaded: "Feb 2, 2026" },
  ] });
  expect(entry.suggestions.map(action => action.url)).toEqual([account]);
  expect(entry.findings).toEqual([]);
  expect(JSON.stringify(entry)).not.toMatch(/secret|private@|00000|01234|54321|Premium|member\/profile|public/i);
});

it("preserves leading zeros and links an empty list to resume settings", async () => {
  const entry = await review("01234", form, '<div class="no-resumes">No resumes</div>');
  expect(entry.ladders).toEqual({ homeZip: "match", resumes: [] });
  expect(entry.suggestions.map(action => action.url)).toEqual([resumes]);
});

it("does not guess a ZIP from a city or interpret an upsell as a document", async () => {
  const entry = await review(undefined, form, "<aside>Upgrade to Premium</aside>");
  expect(entry.ladders).toEqual({ homeZip: "unconfirmed" });
  expect(entry.suggestions).toEqual([]);
});

it("requests manual checks for 404 and signed-out pages without requesting form HTML", async () => {
  const entry = await review("54321", "<h1>404 Not Found</h1>" + form, '<input type="password">' + documents);
  expect(entry.ladders).toBeUndefined();
  expect(entry.needsHuman?.pages.filter(page => page.kind === "profile").map(page => page.arguments))
    .toEqual([{ url: account }, { url: resumes }]);
  expect(entry.suggestions).toEqual([]);
});
