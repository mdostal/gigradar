// /[group]/today (PANT-1910): the page lists a line's actions with a
// control that completes each one in place, and the top list.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TodayView, formatPostedPay, type TodayForms } from "../[group]/today/today-view";
import GroupTodayError from "../[group]/today/error";
import type { DailyAction, DailyBriefView } from "@/lib/daily";

const noop = async () => {};
const forms: TodayForms = { answer: noop, dismiss: noop, markSent: noop, cleared: noop, requeue: noop, resolveIssue: noop, followedUp: noop, done: noop };

const action = (over: Partial<DailyAction> & Pick<DailyAction, "key" | "kind" | "title">): DailyAction =>
  ({ gigKey: "board:1", at: "2026-03-10T12:00:00.000Z", overdue: false, ackable: false, ...over });

const brief = (over: Partial<DailyBriefView> = {}): DailyBriefView => ({
  line: { id: "jobs", label: "Job applications" },
  localDay: "2026-03-10",
  timezone: "America/New_York",
  builtAt: "2026-03-10T10:00:00.000Z",
  stored: true,
  refreshesPerDay: 4,
  top: [],
  actions: [],
  activity: { since: "2026-03-09T04:00:00.000Z", sent: [], replies: [], rejections: [] },
  ...over,
});

const render = (b: DailyBriefView) =>
  renderToStaticMarkup(createElement(TodayView, { brief: b, lines: [b.line, { id: "rfps", label: "RFPs" }], forms }));

/** The <li> of one action, so a control is checked against the action it belongs to. */
function item(html: string, title: string): string {
  const start = html.lastIndexOf("<li", html.indexOf(title));
  return html.slice(start, html.indexOf("</li>", start));
}

describe("/[group]/today", () => {
  it("gives every kind of action a control that completes it in place", () => {
    const html = render(brief({
      actions: [
        action({ key: "question|7", kind: "question", title: "Do you need sponsorship?", question: { id: 7, fieldKind: "select", options: ["Yes", "No"], reused: true, waiting: 2 } }),
        action({ key: "question|8", kind: "question", title: "Why this role?", question: { id: 8, fieldKind: "textarea", options: null, reused: false, waiting: 1 } }),
        action({ key: "apply|3|needs-human", kind: "verification", title: "Clear the captcha", url: "https://example.test/form", applyQueueId: 3 }),
        action({ key: "apply|4|needs-human", kind: "verification", title: "Maybe sent", url: "https://example.test/form2", applyQueueId: 4, needsCheck: true }),
        action({ key: "apply|5|filled", kind: "unsent", title: "Filled, not sent", url: "https://example.test/form3", applyQueueId: 5 }),
        action({ key: "issue|abc", kind: "verification", title: "Source needs human verification", issueId: "abc" }),
        action({ key: "due|scheduled|x", kind: "interview", title: "Interview scheduled", gigKey: "board:a/b", prep: { href: "/gigs/board%3Aa%2Fb/interview", missing: true }, ackable: true }),
        action({ key: "due|reply|x", kind: "deadline", title: "Reply due", overdue: true, ackable: true }),
        action({ key: "mail|m|t", kind: "reply", title: "Answer the recruiter", url: "https://mail.example.test/m", ackable: true }),
        action({ key: "due|follow-up|x", kind: "follow-up", title: "No word: follow up", overdue: true }),
      ],
    }));

    expect(html).toContain("Your actions (10, 2 overdue)");
    const select = item(html, "Do you need sponsorship?");
    expect(select).toContain('<select id="answer-7" name="answer" required=""');
    expect(select).toContain('<option value="No">No</option>');
    expect(select).toContain('name="id" value="7"');
    expect(select).toContain("Save answer and requeue");
    expect(select).toContain("Dismiss without answering");
    expect(item(html, "Why this role?")).toContain('<textarea id="answer-8" name="answer"');

    const captcha = item(html, "Clear the captcha");
    expect(captcha).toContain('href="https://example.test/form"');
    expect(captcha).toContain("I cleared it: carry on");
    expect(captcha).toContain("It was sent: record it");
    const maybe = item(html, "Maybe sent");
    expect(maybe).toContain("It was not sent: try again");
    expect(maybe).not.toContain("I cleared it");
    expect(item(html, "Filled, not sent")).toContain("Try again");
    expect(item(html, "Source needs human verification")).toContain('name="id" value="abc"');

    const interview = item(html, "Interview scheduled");
    expect(interview).toContain('href="/gigs/board%3Aa%2Fb/interview"');
    expect(interview).toContain('name="key" value="due|scheduled|x"');
    expect(item(html, "Reply due")).toContain("Overdue");
    expect(item(html, "Reply due")).toContain(">Done</button>");
    expect(item(html, "Answer the recruiter")).toContain("Open the message");
    const followUp = item(html, "No word: follow up");
    expect(followUp).toContain('name="gigKey" value="board:1"');
    expect(followUp).toContain("I followed up");

    // Every action has at least one submit control.
    for (const li of html.split("<li").slice(1).filter((li) => li.includes("rounded-lg border"))) expect(li).toContain('type="submit"');
  });

  it("lists the top opportunities with pay, fit, closing date and where each stands now", () => {
    const pick = { url: "https://example.test/1", sourceId: "board", firstSeen: "2026-03-10T06:00:00.000Z", tier: null, carriedOver: false, score: 0.8, parts: { pay: 1, fit: 0.7, closing: 0.5 }, currentStatus: "new" as const, unavailable: false };
    const html = render(brief({
      top: [
        { ...pick, gigKey: "board:1", title: "Staff Engineer", company: "Example Company", rate: { min: 150_000, max: 200_000, unit: "year" }, closesAt: "2026-03-20", fit: 0.7 },
        { ...pick, gigKey: "board:2", title: "Platform Lead", fit: null, carriedOver: true, firstSeen: "2026-03-06T06:00:00.000Z", currentStatus: "applied" },
      ],
    }));
    expect(html).toContain("Top 2 new opportunities");
    expect(html).toContain("$150,000 to $200,000 per year");
    expect(html).toContain("Mar 20, 2026");
    expect(html).toContain("70%");
    expect(html).toContain("Not posted");
    expect(html).toContain("Not stated");
    expect(html).toContain("first seen");
    expect(html).toContain("Now applied");
    expect(html).toContain('title="pay 100%, fit 70%, closing 50%"');
  });

  it("says so when there is nothing to do and nothing new, and links the other lines", () => {
    const html = render(brief({ stored: false }));
    expect(html).toContain("Nothing is waiting on you.");
    expect(html).toContain("No new opportunities on this line yet.");
    expect(html).toContain("the scheduler has not stored today");
    expect(html).toContain('href="/rfps/today"');
    expect(html).toContain('aria-current="page"');
  });

  it("formats posted pay", () => {
    expect(formatPostedPay({ min: 90, unit: "hour" })).toBe("$90 per hour");
    expect(formatPostedPay({ min: 100, max: 100, unit: "hour" })).toBe("$100 per hour");
    expect(formatPostedPay(undefined)).toBe("Not posted");
  });

  it("has its own error screen for a failed action", () => {
    const html = renderToStaticMarkup(createElement(GroupTodayError, { error: new Error("x"), reset: () => {} }));
    expect(html).toContain("Back to today");
  });
});
