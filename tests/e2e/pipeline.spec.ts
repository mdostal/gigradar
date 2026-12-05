import { expect, test } from "@playwright/test";

// Interview pipeline (#298). One application (seeded by global-setup.ts as
// braintrust:e2e-5) goes through the whole loop in the real app: a round is
// added by hand, a second arrives as a calendar invite, the first is written
// up, and the pipeline page lists the conversation with its next step.
test.use({ launchOptions: { args: ["--disable-gpu"] } });

const WORKSPACE = `/gigs/${encodeURIComponent("braintrust:e2e-5")}/interview`;

const INVITE = [
  "BEGIN:VCALENDAR", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:e2e-panel@example.test",
  "SUMMARY:Panel interview with Umbrella Health",
  "DTSTART;TZID=America/New_York:20300312T140000", "DTEND;TZID=America/New_York:20300312T150000",
  "ORGANIZER;CN=Sam Ortiz:mailto:sam@umbrella.example", "ATTENDEE;CN=E2E Test User:mailto:e2e-test@example.test",
  "LOCATION:https://meet.google.com/abc-defg-hij", "END:VEVENT", "END:VCALENDAR",
].join("\r\n");

test("rounds are added, written up and listed on the pipeline", async ({ page }) => {
  await page.goto("/pipeline");
  await expect(page.getByText("No active conversations.")).toBeVisible();

  await page.goto(WORKSPACE);
  const rounds = page.getByRole("region", { name: "Interview rounds" });
  await expect(rounds.getByText("No rounds on file for this application yet.")).toBeVisible();

  // A round by hand: the zone starts from the profile's and is stored with the time.
  await rounds.getByRole("button", { name: "Add a round" }).click();
  await rounds.getByLabel("Type").selectOption("recruiter");
  await rounds.getByLabel("When (leave empty if not set yet)").fill("2030-03-05T09:30");
  await expect(rounds.getByLabel("Time zone the time is in")).toHaveValue("America/Chicago");
  await rounds.getByLabel(/^With whom/).fill("Pat Lee <pat@umbrella.example>, Recruiter");
  await rounds.getByRole("button", { name: "Add round" }).click();
  const first = rounds.getByRole("listitem").filter({ hasText: "Round 1: Recruiter" });
  await expect(first.getByText("Tue, Mar 5, 2030, 9:30 AM CST (America/Chicago)")).toBeVisible();
  await expect(first.getByText("With Pat Lee <pat@umbrella.example>, Recruiter")).toBeVisible();

  // A round from a calendar invite keeps the invite's own zone and leaves the applicant out of its people.
  await rounds.locator('input[type="file"]').setInputFiles({ name: "invite.ics", mimeType: "text/calendar", buffer: Buffer.from(INVITE) });
  const second = rounds.getByRole("listitem").filter({ hasText: "Round 2: Panel" });
  await expect(second.getByText("Tue, Mar 12, 2030, 2:00 PM EDT (America/New_York)")).toBeVisible();
  await expect(second.getByText("With Sam Ortiz <sam@umbrella.example>")).toBeVisible();
  await expect(second.getByText("e2e-test@example.test")).toHaveCount(0);

  // The write-up: an answered question goes to answer memory.
  await first.getByRole("button", { name: "Record how it went" }).click();
  await first.getByLabel("How it went").fill("Friendly call; they asked about availability.");
  await first.getByLabel("Outcome").selectOption("advanced");
  await first.getByRole("button", { name: "Add a question" }).click();
  await first.getByLabel("Question 1", { exact: true }).fill("When could you start?");
  await first.getByLabel("Your answer to question 1").fill("In two weeks.");
  await first.getByRole("button", { name: "Save write-up" }).click();
  await expect(first.getByText("Friendly call; they asked about availability.")).toBeVisible();
  await expect(first.getByText(/in answer memory as interview-/)).toBeVisible();

  // The pipeline lists the conversation with its next step and date: the
  // recruiter round is done, so the panel round is what comes next.
  await page.getByRole("link", { name: "Pipeline", exact: true }).click();
  await expect(page).toHaveURL(/\/pipeline$/);
  const row = page.getByRole("row").filter({ hasText: "Fractional CTO at Umbrella" });
  await expect(row.getByText("Umbrella Health")).toBeVisible();
  await expect(row.getByText("Interview", { exact: true })).toBeVisible();
  await expect(row.getByText("Attend the panel round with Sam Ortiz")).toBeVisible();
  await expect(row.getByText("Tue, Mar 12, 2030, 2:00 PM EDT")).toBeVisible();
  await expect(row.getByText("recruiter, panel")).toBeVisible();
  await expect(row.getByText("Prep missing")).toBeVisible();
  await expect(row.getByRole("link", { name: "Open scheduled step" })).toHaveAttribute("href", "https://meet.google.com/abc-defg-hij");
  await row.getByRole("link", { name: "Notes sheet" }).click();
  await expect(page.getByRole("heading", { name: /Interview notes/ })).toBeVisible();
  await expect(page.getByText("Sam Ortiz")).toBeVisible();
  await expect(page.getByText("Round prep missing.")).toBeVisible();
  const notesUrl = page.url();
  await page.emulateMedia({ media: "print" });
  await expect(page.getByRole("button", { name: "Print notes" })).toBeHidden();
  await expect(page.getByRole("link", { name: "Pipeline", exact: true })).toBeHidden();
  const pdf = (await page.pdf({ preferCSSPageSize: true })).toString("latin1");
  const printedPages = pdf.match(/\/Type\s*\/Page\b/g) ?? [];
  expect(printedPages.length).toBeGreaterThanOrEqual(1);
  expect(printedPages.length).toBeLessThanOrEqual(2);
  const boxes = [...pdf.matchAll(/\/MediaBox\s*\[0 0 ([\d.]+) ([\d.]+)\]/g)];
  expect(boxes).toHaveLength(printedPages.length);
  for (const [, width, height] of boxes) {
    // Chromium rounds CSS paper dimensions to its print resolution.
    expect(Math.abs(Number(width) - 419.53)).toBeLessThan(1);
    expect(Math.abs(Number(height) - 595.28)).toBeLessThan(1);
  }
  await page.emulateMedia({ media: "screen" });

  await page.goto("/today");
  const todayActions = page.getByRole("region", { name: "Interview actions" });
  await expect(todayActions.getByRole("link", { name: "Notes sheet" })).toHaveAttribute("href", new URL(notesUrl).pathname);

  await page.goto("/g1/today");
  const dailyActions = page.getByRole("region", { name: /Your actions/ });
  await expect(dailyActions.getByRole("link", { name: "Notes sheet" })).toHaveAttribute("href", new URL(notesUrl).pathname);

  await page.goto("/pipeline");
  await row.getByRole("link", { name: "Fractional CTO at Umbrella" }).click();
  await expect(rounds.getByText("Round 2: Panel")).toBeVisible();

  await rounds.getByRole("button", { name: "Add a round" }).click();
  await rounds.getByLabel("Type").selectOption("assessment");
  await rounds.getByLabel("Meeting link").fill("https://coderbyte.com/example-assessment");
  await rounds.getByLabel("When (leave empty if not set yet)").fill("2030-03-15T09:30");
  await rounds.getByRole("button", { name: "Add round" }).click();
  const assessment = rounds.getByRole("listitem").filter({ hasText: "Round 3: Assessment" });
  const assessmentHref = await assessment.getByRole("link", { name: "Open notes sheet" }).getAttribute("href");
  await page.goto("/g1/today");
  const assessmentAction = dailyActions.getByRole("listitem").filter({ hasText: "Assessment scheduled" });
  await expect(assessmentAction.getByRole("link", { name: "Notes sheet" })).toHaveAttribute("href", assessmentHref!);
  await assessmentAction.getByRole("link", { name: "Notes sheet" }).click();
  await expect(page.getByRole("link", { name: "Coderbyte candidate guide" })).toHaveAttribute("href", "https://coderbyte.com/candidate-guide");
  await page.getByRole("button", { name: "Start 10-minute practice" }).click();
  await page.getByRole("textbox", { name: "Your solution" }).fill("Scan from left to right; track IDs in a set.");
  await page.getByRole("button", { name: "Submit practice" }).click();
  await expect(page.getByText("Practice submitted")).toBeVisible();
  await expect(page.getByText(/Check empty input/)).toBeVisible();
});
