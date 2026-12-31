import { beforeEach, describe, expect, it, vi } from "vitest";
import { listIssues } from "../../notify/issues.js";
import { recordApplication, recordScan } from "../../store/index.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { dueUrgentAlerts, listUrgentAlerts } from "../../store/urgent-alerts.js";
import type { CardeaEventInput } from "../../cardea/contract.js";
import { FakeCardea, sampleEvents } from "../../cardea/__tests__/fake-cardea.js";
import { clearBlockedRun, reportAccountProblem, reportBlockedRun } from "../decide.js";
import { deliverUrgentAlerts, urgentIssueKey } from "../deliver.js";
import { urgentSettingsFrom, type UrgentSettings } from "../settings.js";

vi.mock("../../notify/desktop.js", () => ({ notifyDesktop: vi.fn(), sendDesktopNotification: vi.fn() }));

const temp = useTempDb("urgent-alerts");
const NOW = "2026-07-09T12:00:00.000Z";
const LEAD = "exampleboard:platform-lead";
const ON = { enabled: true, send: { url: "https://cardea.example/alerts", token: "env:FAKE_ALERT_TOKEN" } };

const settings = (over: Record<string, unknown> = {}): UrgentSettings => urgentSettingsFrom({ urgentAlerts: { ...ON, ...over } });
const fake = (urgent: Record<string, unknown> = ON) => new FakeCardea({ raw: { urgentAlerts: urgent } }, { db: temp.db() });
const log = () => listUrgentAlerts({}, { db: temp.db() });
const only = () => { const all = log(); expect(all).toHaveLength(1); return all[0]!; };

/** A mail from someone at Northwind, where the owner applied. */
function northwind(id: string, text: string, from = "dana@northwind.example", subject = "Platform Lead"): CardeaEventInput {
  return {
    contractVersion: "1", eventId: id, type: "message.received", occurredAt: "2026-07-09T11:00:00Z", account: "owner@mail.example", channel: "email",
    sourceUrl: `https://cardea.example/e/${id}`, person: { name: "Dana Reyes", address: from }, thread: { id: `th-${id}` },
    message: { id: `<${id}@x.example>`, subject, text, links: [{ label: "The role", url: "https://northwind.example/jobs/platform-lead" }], listMail: false },
  } as CardeaEventInput;
}

function okFetch() {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response("{}", { status: 202 }); }) as unknown as typeof fetch;
  return { calls, impl };
}
const readVar = (name: string) => (name === "FAKE_ALERT_TOKEN" ? "alert-token" : undefined);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(NOW), toFake: ["Date"] });
  const db = temp.db();
  recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [
    { sourceId: "exampleboard", externalId: "platform-lead", title: "Platform Lead", company: "Northwind Robotics", url: "https://northwind.example/jobs/platform-lead" },
  ] }], { db });
  recordApplication({ gigKey: LEAD, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-07-01T09:00:00.000Z" }, { db, learnedFrom: "manual" });
  return () => { vi.useRealTimers(); };
});

describe("the six kinds", () => {
  it("an offer from the company on file", async () => {
    await fake().send(northwind("o-1", "We are pleased to offer you the Platform Lead role. The details are in the attached letter, salary 123k."));
    const alert = only();
    expect(alert).toMatchObject({ status: "pending", kind: "offer", source: "cardea", sourceRef: "o-1", gigKey: LEAD });
    expect(alert.text).toBe("GigRadar: an offer for Platform Lead at Northwind Robotics. Next: read it in your mail and answer them.");
    expect(alert.reason).toMatch(/an offer, from a job on file/);
  });

  it("a call in the next 48 hours booked, then moved away; a cancel two days out is not urgent", async () => {
    const [invite, , booked, moved, cancelled] = sampleEvents();
    const cardea = fake();
    await cardea.send(invite!); // the thread that puts the bookings on file
    await cardea.send(booked!);
    await cardea.send(moved!);
    await cardea.send(cancelled!);
    const [c, m, b] = log();
    expect(b).toMatchObject({ status: "pending", kind: "booking-soon", sourceRef: "evt-3" });
    expect(b!.text).toMatch(/call with Platform Lead at Northwind Robotics booked for .*2026.*Next:/);
    expect(m).toMatchObject({ status: "pending", kind: "booking-soon", sourceRef: "evt-4" });
    expect(m!.text).toMatch(/moved from .* to /);
    expect(c).toMatchObject({ status: "skipped", sourceRef: "evt-5", reason: "not urgent" });
    expect(log().at(-1)).toMatchObject({ status: "skipped", sourceRef: "evt-1", reason: "not urgent" });
  });

  it("a booking with no thread on file is a cold sender", async () => {
    await fake().send(sampleEvents()[2]!);
    expect(only()).toMatchObject({ status: "skipped", kind: "booking-soon" });
    expect(only().reason).toMatch(/a cold sender never triggers a text/);
  });

  it("an answer or signature due tomorrow, from mail and from a call's agreed next step", async () => {
    const cardea = fake();
    await cardea.send(northwind("d-1", "Could you please sign the NDA and send it back by tomorrow?"));
    await cardea.send(sampleEvents()[5]!); // call.completed, references due 2026-07-10
    const [call, mail] = log();
    expect(mail).toMatchObject({ status: "pending", kind: "due-soon", dedupeKey: "due:gig:exampleboard:platform-lead:2026-07-10" });
    expect(mail!.text).toMatch(/needs an answer or a signature by tomorrow/);
    // The same day, the same job: one text covers both.
    expect(call).toMatchObject({ status: "skipped", kind: "due-soon" });
    expect(call!.reason).toMatch(/one text per event/);
  });

  it("paid work ready to start, and about to lapse", async () => {
    const cardea = fake();
    await cardea.send(northwind("w-1", "Good news: the SOW has been countersigned and you can start Monday."));
    await cardea.send(northwind("w-2", "A reminder that your contract ends on Friday unless we extend it."));
    const [lapse, start] = log();
    expect(start).toMatchObject({ status: "pending", kind: "work-ready", dedupeKey: "work:gig:exampleboard:platform-lead:start" });
    expect(lapse).toMatchObject({ status: "pending", kind: "work-ready", dedupeKey: "work:gig:exampleboard:platform-lead:lapse" });
  });

  it("an account problem only once confirmed on the site, never from the mail", async () => {
    const raw = { accounts: [{ id: "board-1", platform: "exampleboard", label: "Example Board" }] };
    await fake().send(northwind("a-1", "Unusual sign-in activity: your account has been locked. Click here to verify.", "security@northwind.example"));
    expect(only()).toMatchObject({ status: "skipped", kind: "account-problem" });
    expect(only().reason).toMatch(/never through the mail's link/);

    const db = temp.db();
    expect(reportAccountProblem({ accountId: "board-1", problem: "security", confirmedOnSite: false }, raw, settings(), { db })).toMatchObject({ status: "skipped" });
    expect(reportAccountProblem({ accountId: "nobody", problem: "payment", confirmedOnSite: true }, raw, settings(), { db })).toMatchObject({ status: "skipped" });
    const sure = reportAccountProblem({ accountId: "board-1", problem: "payment", confirmedOnSite: true }, raw, settings(), { db });
    expect(sure).toMatchObject({ status: "pending", kind: "account-problem", source: "account" });
    expect(sure.text).toMatch(/payment problem on your Example Board account, confirmed on the site/);
  });

  it("a run blocked for more than an hour on something only the owner can clear", () => {
    const db = temp.db();
    const s = settings();
    const fresh = reportBlockedRun({ runRef: "scan:board", blockedSince: "2026-07-09T11:50:00Z", need: "sign-in", what: "the board scan" }, s, { db });
    expect(fresh).toMatchObject({ status: "pending", kind: "blocked-run", notBefore: "2026-07-09T12:50:00.000Z" });
    expect(dueUrgentAlerts(NOW, { db })).toHaveLength(0);
    expect(clearBlockedRun("scan:board", { db })).toBe(1);
    expect(log()[0]).toMatchObject({ status: "cancelled" });

    const stuck = reportBlockedRun({ runRef: "apply:42", blockedSince: "2026-07-09T10:30:00Z", need: "human-check", what: "an application" }, s, { db });
    expect(stuck).toMatchObject({ status: "pending", notBefore: null });
    expect(stuck.text).toBe("GigRadar: an application has waited on you for over 60 minutes. Next: do a human check so it can go on.");
    expect(dueUrgentAlerts(NOW, { db }).map((a) => a.id)).toEqual([stuck.id]);
  });
});

describe("what never texts", () => {
  it("a cold sender posing as an offer", async () => {
    const cardea = fake();
    await cardea.send(northwind("c-1", "Congratulations, you got the role! We are pleased to offer you $9,000 a week.", "hr@quick-offers.example", "You got the role"));
    await cardea.send(northwind("c-2", "You got the job! Reply with your bank details to start today.", "recruiter.desk@gmail.com", "Offer"));
    for (const alert of log()) {
      expect(alert).toMatchObject({ status: "skipped", kind: "offer", text: null });
      expect(alert.reason).toMatch(/a cold sender never triggers a text/);
    }
    expect(log()).toHaveLength(2);
    expect(dueUrgentAlerts(NOW, { db: temp.db() })).toHaveLength(0);
  });

  it("a duplicate: the same event resent, and a second offer mail", async () => {
    const cardea = fake();
    const offer = northwind("o-1", "We are pleased to offer you the Platform Lead role.");
    await cardea.send(offer);
    await cardea.send(offer);
    expect(log()).toHaveLength(1);
    await cardea.send(northwind("o-2", "Following up: we would like to extend an offer for the Platform Lead role."));
    const [second, first] = log();
    expect(first).toMatchObject({ status: "pending" });
    expect(second).toMatchObject({ status: "skipped", kind: "offer", dedupeKey: "offer:gig:exampleboard:platform-lead" });
    expect(second!.reason).toMatch(new RegExp(`alert #${first!.id} already holds this; one text per event`));
    await deliverUrgentAlerts(settings(), { db: temp.db(), now: NOW, fetchImpl: okFetch().impl, readVar });
    await cardea.send(northwind("o-3", "We are delighted to offer you the role, see the letter."));
    expect(log()[0]!.reason).toMatch(/already texted this/);
  });

  it("off, a kind left out, and plain mail are each logged with the reason", async () => {
    await fake({ enabled: false }).send(northwind("x-1", "We are pleased to offer you the Platform Lead role."));
    expect(only().reason).toMatch(/urgent texts are off \(urgentAlerts\.enabled\)/);
    await fake({ ...ON, kinds: ["booking-soon"] }).send(northwind("x-2", "We are pleased to offer you the Platform Lead role."));
    expect(log()[0]!.reason).toMatch(/"offer" is not in urgentAlerts.kinds/);
    await fake().send(northwind("x-3", "Thanks for applying, we will be in touch."));
    expect(log()[0]).toMatchObject({ status: "skipped", reason: "not urgent" });
    await fake().send(sampleEvents()[1]!); // the owner's own reply
    expect(log()[0]!.reason).toMatch(/nothing the owner has to act on/);
    expect(log().every((a) => a.status === "skipped")).toBe(true);
  });

  it("a text names the event and the next step, never the subject, the body or a secret", async () => {
    const body = "We are pleased to offer you the role. Your access code is 884213 and the rate is 140/h.";
    await fake().send(northwind("s-1", body, "dana@northwind.example", "Confidential: offer 884213"));
    const { text } = only();
    expect(text).toMatch(/^GigRadar: .* Next: /);
    expect(text).not.toMatch(/884213|140|Confidential|access code/);
    const { calls, impl } = okFetch();
    await deliverUrgentAlerts(settings(), { db: temp.db(), now: NOW, fetchImpl: impl, readVar });
    const sent = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(["alertId", "contractVersion", "decidedAt", "gigKey", "kind", "text"]);
    expect(JSON.stringify(sent)).not.toMatch(/alert-token|884213/);
  });
});

describe("handing alerts to Cardea", () => {
  it("Cardea unreachable: the alert stays pending, shows in GigRadar, and goes out on a later run, once", async () => {
    await fake().send(northwind("o-1", "We are pleased to offer you the Platform Lead role."));
    const alert = only();
    const db = temp.db();
    const down = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;

    const first = await deliverUrgentAlerts(settings(), { db, now: NOW, fetchImpl: down, readVar });
    expect(first).toMatchObject({ sent: [], failed: [{ id: alert.id, error: "Cardea unreachable (TypeError)" }] });
    expect(only()).toMatchObject({ status: "pending", attempts: 1, lastError: "Cardea unreachable (TypeError)" });
    const issue = listIssues({ open: true }, { db }).find((i) => i.dedupeKey === urgentIssueKey(alert.id));
    expect(issue).toMatchObject({ severity: "error", source: "urgent", title: "Urgent text not sent yet" });
    expect(issue!.message).toMatch(/still pending/);

    await deliverUrgentAlerts(settings(), { db, now: NOW, fetchImpl: (async () => new Response("no", { status: 503 })) as unknown as typeof fetch, readVar });
    expect(only()).toMatchObject({ status: "pending", attempts: 2, lastError: "Cardea answered HTTP 503" });

    const { calls, impl } = okFetch();
    expect(await deliverUrgentAlerts(settings(), { db, now: NOW, fetchImpl: impl, readVar })).toMatchObject({ sent: [alert.id], failed: [] });
    expect(only()).toMatchObject({ status: "sent", sentAt: NOW });
    expect(calls[0]!.url).toBe("https://cardea.example/alerts");
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("idempotency-key")).toBe(`gigradar-urgent:${alert.id}`);
    expect(headers.get("authorization")).toBe("Bearer alert-token");
    expect(listIssues({ open: true }, { db }).some((i) => i.dedupeKey === urgentIssueKey(alert.id))).toBe(false);

    await deliverUrgentAlerts(settings(), { db, now: NOW, fetchImpl: impl, readVar });
    expect(calls).toHaveLength(1);
  });

  it("with no route set yet the alert waits, and says why", async () => {
    await fake().send(northwind("o-1", "We are pleased to offer you the Platform Lead role."));
    const report = await deliverUrgentAlerts(urgentSettingsFrom({ urgentAlerts: { enabled: true } }), { db: temp.db(), now: NOW });
    expect(report.failed[0]!.error).toMatch(/no route to Cardea yet/);
    expect(only().status).toBe("pending");
  });

  it("outside the owner's hours an alert waits for the next opening", async () => {
    const hours = { ...ON, hours: { from: "08:00", to: "09:00" }, timeZone: "UTC" };
    await fake(hours).send(northwind("o-1", "We are pleased to offer you the Platform Lead role."));
    expect(only()).toMatchObject({ status: "pending", notBefore: "2026-07-10T08:00:00.000Z" });
    expect(only().reason).toMatch(/waits for your hours, 08:00-09:00/);
    const { calls, impl } = okFetch();
    await deliverUrgentAlerts(settings(hours), { db: temp.db(), now: NOW, fetchImpl: impl, readVar });
    expect(calls).toHaveLength(0);
    await deliverUrgentAlerts(settings(hours), { db: temp.db(), now: "2026-07-10T08:05:00.000Z", fetchImpl: impl, readVar });
    expect(calls).toHaveLength(1);
  });
});
