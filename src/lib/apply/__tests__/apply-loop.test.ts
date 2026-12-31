import { applySosiaSwitch } from "../../sosia/switch.js";
// The apply loop end to end (PANT-1839, PANT-1863, PANT-1838, PANT-1868):
// queue -> Greenhouse driver over saved fixtures -> answer memory ->
// needs-answer inbox -> result log -> applications. Real temp SQLite db, a
// fixture actuator instead of a browser, invented data throughout.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../../store/db.js";
import { saveDraft, setDraftStatus } from "../../store/drafts.js";
import { setResumeOverride } from "../../store/resume-overrides.js";
import { recordScan } from "../../store/gigs.js";
import { listApplicantAnswers, raiseNeedsAnswer, recordApplication, getApplyItem, startApplyAttempt, listApplyQueue, listApplications, listApplyAttempts, listConsents, listNeedsAnswer } from "../../store/index.js";
import { listIssues } from "../../notify/issues.js";
import { listNotificationEvents } from "../../notify/events.js";
import { reportBrowserApply } from "../browser-report.js";
import { sweepStuck } from "../stuck.js";
import type { Config, Gig } from "../../types.js";
import { rememberAnswer } from "../answer-memory.js";
import { listConfirmedDraftAnswers, saveCorrectedDraftAnswer } from "../../content/answer-sources.js";
import { HUMAN_VERIFICATION_ISSUE_TITLE, answerNeeded, applyOverview, isPostingQuestion, drainApplyQueue, enqueueGigForApply, markApplicationSent, requeueApplication, resumeAfterHumanVerification, runNextApplication } from "../apply-loop.js";
import { runDailyApply } from "../../../scheduler/daily-apply.js";
import { startScheduler } from "../../../scheduler/index.js";
import { nextApplyItem } from "../queue.js";
import { createFixtureActuator } from "../engine/testing/fixture-actuator.js";
import { applyKnowledgeFromConfig } from "../apply-loop.js";
import { addCareerEvidence, linkCareerNodes, listAllCareerEvidence, upsertCareerNode } from "../../store/career-graph.js";
import { getApplicationSnapshot } from "../../store/application-snapshot.js";
import { listTailoredResumes } from "../../store/tailored-resumes.js";
import { saveResume } from "../../documents/resume-store.js";
import type { FillAction, FormQuestion } from "../engine/types.js";
import { resolveAnswers } from "../engine/answers.js";
import { assessKnowledge } from "../../career-graph/query.js";

// raiseIssue() also fires a desktop notification; a test run must not.
vi.mock("../../notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "engine", "drivers", "__fixtures__", "greenhouse");
const fixture = (name: string): string => fs.readFileSync(path.join(FIXTURES, `${name}.html`), "utf8");

const NOW = "2026-03-02T09:00:00.000Z";
const SOURCE = "example-board";
const AUTH = "Are you legally authorized to work in the United States?";
const VISA = "Will you now or in the future require visa sponsorship?";
const WHY = "Why do you want to work at Example Robotics?";
const SALARY = "What are your salary expectations in USD? (numbers only)";
const PRIVACY = "Candidate privacy I agree to the Example Robotics candidate privacy policy";
const SUBMIT = '[id="application-form"] [type="submit"]';

const SAVED = [
  { topic: "legal-first-name", question: "First Name", answer: "Alex" },
  { topic: "legal-last-name", question: "Last Name", answer: "Rivera" },
  { topic: "work-authorization", question: AUTH, answer: "Yes" },
  { topic: "visa-sponsorship", question: VISA, answer: "No" },
  { topic: "why-example-robotics", question: WHY, answer: "I have run warehouse automation platforms for six years and want to do it at robot scale." },
  { topic: "salary-expectation", question: SALARY, answer: "$185,000" },
  { topic: "example-robotics-privacy", question: PRIVACY, answer: "Yes" },
];

let tmpDir: string;
let db: DatabaseSync;
let resumePath: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-apply-loop-test-"));
  vi.stubEnv("GIGRADAR_DB_PATH", path.join(tmpDir, "gigs.db"));
  vi.stubEnv("XDG_DATA_HOME", tmpDir);
  db = getDb();
  resumePath = saveResume(Buffer.from("%PDF-1.4 invented"), "application/pdf", "resume-platform").path;
});

afterEach(() => {
  vi.unstubAllEnvs();
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function config(submitPolicy: Config["submitPolicy"], extra: Partial<Config> = {}): Config {
  return {
    profile: { name: "Alex Rivera" },
    applyProfile: {
      email: "alex@example.com",
      phone: "+1 555 0100",
      linkedInUrl: "https://www.linkedin.com/in/alex-rivera-example",
      resumes: [{ id: "resume-platform", label: "Platform", path: resumePath }],
    },
    applicationTerms: { hourlyAsk: 140, hourlyFloor: 0, annualFloor: 0, annualAsk: 185_000, availableWeeklyHours: 30 },
    submitPolicy,
    // The research gate (PANT-2754) has its own tests: off here.
    researchGate: { applicationsMode: "off" },
    ...extra,
  } as unknown as Config;
}

const seeded: Gig[] = [];
function seedGig(id: string, opts: { draft?: boolean; company?: string; title?: string; url?: string; description?: string } = {}): string {
  const gig: Gig = {
    sourceId: SOURCE,
    externalId: id,
    title: opts.title ?? "Staff Platform Engineer",
    company: opts.company ?? "Example Robotics",
    url: opts.url ?? `https://job-boards.greenhouse.io/examplerobotics/jobs/${id}`,
    tier: "green",
    matchBand: "in-band",
    ...(opts.description ? { description: opts.description } : {}),
  };
  seeded.push(gig);
  recordScan([{ sourceId: SOURCE, gigs: [...seeded] }], { db, now: "2026-03-01T00:00:00.000Z" });
  const key = `${SOURCE}:${id}`;
  if (opts.draft !== false) {
    saveDraft(key, { coverText: "Dear hiring team, I would like to apply for the staff platform engineer role.", answers: {} }, { db, now: "2026-03-01T00:00:00.000Z" });
  }
  return key;
}

function remember(answers = SAVED): void {
  for (const a of answers) rememberAnswer({ ...a, savedBy: "owner" }, { db, now: NOW });
}

/** A page that opens the dropdown when clicked, shows the filled form after the consent is ticked, and `afterSubmit` on submit. */
function page(afterSubmit = "confirmation", initial = "form") {
  return createFixtureActuator({
    checkSelectors: true,
    states: {
      form: fixture("application-form"),
      open: fixture("application-form-select-open"),
      filled: fixture("application-form-filled"),
      code: fixture("security-code"),
      confirmation: fixture("confirmation"),
      closed: fixture("closed"),
    },
    initial,
    transition: (state: string, action: FillAction) => {
      if (state === "form" && action.type === "click" && action.questionId === "question_1004") return "open";
      if (state === "open" && action.type === "click-option") return "form";
      if (state === "form" && action.type === "check") return "filled";
      if (state === "filled" && action.type === "click" && action.selector === SUBMIT) return afterSubmit;
      return undefined;
    },
  });
}

function loop(cfg: Config, actuator = page()) {
  const openActuator = vi.fn(() => actuator);
  return {
    actuator,
    openActuator,
    opts: { platform: "greenhouse", lane: "lane-1", config: cfg, db, now: () => NOW, openActuator, settle: { attempts: 2, delayMs: 0, sleep: async () => {} } },
  };
}

beforeEach(() => {
  seeded.length = 0;
});

describe("enqueueGigForApply", () => {
  it("queues a known gig on the platform its URL belongs to, once", () => {
    const key = seedGig("4000001");
    const first = enqueueGigForApply(key, { db, now: NOW });
    const again = enqueueGigForApply(key, { db, now: NOW });

    expect(first.created).toBe(true);
    expect(first.item).toMatchObject({ gigKey: key, platform: "greenhouse", company: "Example Robotics", role: "Staff Platform Engineer", state: "queued" });
    expect(again.created).toBe(false);
    expect(again.item.id).toBe(first.item.id);
  });

  it("refuses a gig it has never seen", () => {
    expect(() => enqueueGigForApply("nope:1", { db })).toThrow(/no gig with key/);
  });
});

describe("runNextApplication", () => {
  it("parks a scam before opening a form", async () => {
    const key = seedGig("4000001", { company: "Example Holdings", title: "Director of Engineering", description: "No experience required" });
    const { item } = enqueueGigForApply(key, { db, now: NOW });
    const { openActuator, opts } = loop(config({ default: "auto" }));
    await runNextApplication(opts);
    expect(openActuator).not.toHaveBeenCalled();
    expect(getApplyItem(item.id, { db })).toMatchObject({ state: "parked", lastNote: expect.stringContaining("scam") });
  });
  describe("resume choice per role (PANT-1840)", () => {
    // Two stored resumes; "Leadership" is first, so a loop that took the
    // first stored resume would send it for a platform role.
    function twoResumes(extra: Record<string, unknown> = {}): Config {
      const leadership = saveResume(Buffer.from("%PDF-1.4 invented leadership"), "application/pdf", "resume-leadership").path;
      const cfg = config({ default: "auto" });
      cfg.applyProfile = {
        ...cfg.applyProfile!,
        resumes: [{ id: "resume-leadership", label: "Leadership", path: leadership, uploadedAt: NOW }, { id: "resume-platform", label: "Platform", path: resumePath, uploadedAt: NOW }],
        ...extra,
      };
      return cfg;
    }

    it("uploads the resume the first matching rule names, not the first stored one", async () => {
      const key = seedGig("4000001");
      remember();
      enqueueGigForApply(key, { db, now: NOW });
      const { opts } = loop(twoResumes({ resumeRules: [{ pattern: "platform", resumeId: "resume-platform" }], defaultResumeId: "resume-leadership" }));

      const step = await runNextApplication(opts);

      expect(step).toMatchObject({ ran: true, result: { status: "submitted", resumeUsed: "resume-platform" } });
      expect(listApplications({ db })).toMatchObject([{ gigKey: key, resumeUsed: "resume-platform" }]);
    });

    it("records the hash of the bytes the page uploads when that resume is replaced during the run (#689)", async () => {
      const key = seedGig("4000001");
      remember();
      enqueueGigForApply(key, { db, now: NOW });
      const file = saveResume(Buffer.from("%PDF invented, sent"), "application/pdf", "resume-platform");
      const cfg = config({ default: "auto" });
      cfg.applyProfile = { ...cfg.applyProfile!, resumes: [{ id: "resume-platform", label: "Platform", path: file.path, uploadedAt: NOW }] };
      const { opts, actuator } = loop(cfg);
      // Like a real browser, this page reads the file only when the form is sent.
      let fileRef = "";
      let uploaded: Buffer | undefined;
      const perform = actuator.perform.bind(actuator);
      actuator.perform = async (action) => {
        if (action.type === "upload") {
          fileRef = action.fileRef;
          saveResume(Buffer.from("%PDF invented, newer"), "application/pdf", "resume-platform");
        }
        if (action.selector === SUBMIT) uploaded = fs.readFileSync(fileRef);
        return perform(action);
      };

      expect(await runNextApplication(opts)).toMatchObject({ ran: true, result: { status: "submitted" } });
      expect(uploaded?.toString()).toBe("%PDF invented, sent");
      expect(getApplicationSnapshot(key, { db })?.resume).toEqual({
        id: "resume-platform", sha256: createHash("sha256").update(uploaded!).digest("hex"),
      });
      expect(path.extname(fileRef)).toBe(".pdf");
      // The readable copy does not outlive the send.
      expect(fs.existsSync(fileRef)).toBe(false);
    });

    it("uses the owner's pick for this gig over the rules", async () => {
      const key = seedGig("4000001");
      remember();
      enqueueGigForApply(key, { db, now: NOW });
      setResumeOverride(key, "resume-leadership", { db });
      const { opts } = loop(twoResumes({ resumeRules: [{ pattern: "platform", resumeId: "resume-platform" }] }));

      expect(await runNextApplication(opts)).toMatchObject({ ran: true, result: { status: "submitted", resumeUsed: "resume-leadership" } });
    });

    it("opens nothing when several resumes are stored and no rule, default or pick chooses one", async () => {
      const key = seedGig("4000001");
      remember();
      const { item } = enqueueGigForApply(key, { db, now: NOW });
      const { openActuator, opts } = loop(twoResumes());

      const step = await runNextApplication(opts);

      expect(step).toMatchObject({ ran: true, result: { status: "needs-human", submitAttempted: false, reasons: [expect.stringMatching(/^resume check failed: No rule matched/)] } });
      expect(openActuator).not.toHaveBeenCalled();
      expect(getApplyItem(item.id, { db })).toMatchObject({ lastStatus: "needs-human" });
      expect(listApplications({ db })).toEqual([]);
      expect(listIssues({}, { db }).map((issue) => issue.title)).toContain("Application needs a resume choice");
    });
  });

  describe("the readable copy of a stored resume (#689)", () => {
    const copiesDir = () => path.join(tmpDir, "gigradar", "resume-uploads");
    /** Every readable copy on disk. */
    const copies = () => (fs.existsSync(copiesDir()) ? fs.readdirSync(copiesDir(), { recursive: true }).map(String).filter((name) => /\.(pdf|txt)$/.test(name)) : []);
    const dryRun = () => config({ default: "auto", dryRun: true });
    function queue(id = "4000001") {
      const key = seedGig(id, { company: `Example ${id}` });
      remember();
      return enqueueGigForApply(key, { db, now: NOW }).item;
    }
    const uploadedRef = (actuator: ReturnType<typeof page>) => {
      const upload = actuator.performed.find((action) => action.type === "upload");
      if (upload?.type !== "upload") throw new Error("expected an upload");
      return upload.fileRef;
    };
    /** A copy as a run in process `pid` leaves it when it is killed. */
    function leftover(pid: number): string {
      const dir = path.join(copiesDir(), `${pid}-invented`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "gigradar-old.pdf"), "%PDF invented, old");
      return dir;
    }
    const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

    it.each([
      ["filled", () => page(), true],
      ["needs-human", () => page("code"), false],
      ["submitted", () => page(), false],
    ] as const)("is deleted when a run that closed its page ends as %s", async (status, makePage, dry) => {
      queue();
      const { opts, actuator } = loop(dry ? dryRun() : config({ default: "auto" }), makePage());

      expect(await runNextApplication(opts)).toMatchObject({ ran: true, result: { status } });
      expect(actuator.closed).toBe(1);
      expect(uploadedRef(actuator)).toContain(copiesDir());
      expect(copies()).toEqual([]);
    });

    it("is deleted after a scheduled run", async () => {
      queue();
      const { opts, actuator } = loop(config({ default: "auto" }), page("code"));
      await runDailyApply({ ...opts, timezone: "UTC", config: () => opts.config });
      expect(uploadedRef(actuator)).toContain(copiesDir());
      expect(copies()).toEqual([]);
    });

    it("is private, in one folder, also when that folder was open to others", async () => {
      queue();
      fs.mkdirSync(copiesDir(), { recursive: true });
      fs.chmodSync(copiesDir(), 0o755);
      const { opts, actuator } = loop(config({ default: "auto" }));
      const modes: number[] = [];
      const perform = actuator.perform.bind(actuator);
      actuator.perform = async (action) => {
        if (action.type === "upload") {
          for (const at of [copiesDir(), path.dirname(action.fileRef), action.fileRef]) modes.push(fs.statSync(at).mode & 0o777);
        }
        return perform(action);
      };
      await runNextApplication(opts);
      expect(modes).toEqual([0o700, 0o700, 0o600]);
    });

    it("stays while a page is open for a person, through later runs, and goes when that page closes", async () => {
      queue();
      const { opts, actuator } = loop(dryRun());
      let closePage = () => {};
      const headed = Object.assign(actuator, { leavesOpen: { kind: "page" as const, onClosed: (listener: () => void) => { closePage = listener; } } });
      expect(await runNextApplication({ ...opts, openActuator: () => headed })).toMatchObject({ result: { status: "filled" } });
      expect(fs.readFileSync(uploadedRef(actuator), "utf8")).toBe("%PDF-1.4 invented");

      await runNextApplication(opts);
      expect(copies()).toHaveLength(1);
      closePage();
      expect(copies()).toEqual([]);
    });

    it("stays when a person takes over the page", async () => {
      queue();
      const { opts, actuator } = loop(config({ default: "auto" }), page("code"));
      expect(await runNextApplication({ ...opts, handOff: () => true })).toMatchObject({ result: { status: "needs-human" } });
      expect(actuator.closed).toBe(0);
      expect(fs.existsSync(uploadedRef(actuator))).toBe(true);
    });

    it("is deleted when a page that stays open does not wait for a person", async () => {
      queue();
      const { opts, actuator } = loop(config({ default: "auto" }));
      await runNextApplication({ ...opts, openActuator: () => Object.assign(actuator, { leavesOpen: { kind: "page" as const } }) });
      expect(copies()).toEqual([]);
    });

    describe("in a T3 tab, which outlives this process", () => {
      const inTab = (actuator: ReturnType<typeof page>, tabId: string) => Object.assign(actuator, { leavesOpen: { kind: "tab" as const, tabId } });
      async function filledTab() {
        const item = queue();
        const { opts, actuator } = loop(dryRun());
        await runNextApplication({ ...opts, openActuator: () => inTab(actuator, "tab-1") });
        return { item, opts, fileRef: uploadedRef(actuator) };
      }

      it("stays while its application waits, and goes once that is settled", async () => {
        const { item, opts, fileRef } = await filledTab();
        await runNextApplication(opts);
        expect(fs.existsSync(fileRef)).toBe(true);

        markApplicationSent(item.id, { db, now: NOW });
        await runNextApplication(opts);
        expect(copies()).toEqual([]);
      });

      it("goes when another run takes over the tab", async () => {
        const { opts, fileRef } = await filledTab();
        queue("4000002");
        const next = page("confirmation", "closed");
        await runNextApplication({ ...opts, openActuator: () => inTab(next, "tab-1") });
        expect(next.opened).toHaveLength(1);
        expect(fs.existsSync(fileRef)).toBe(false);
      });

      it("goes after a day, as nothing says that a tab was closed", async () => {
        const { opts, fileRef } = await filledTab();
        const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
        fs.utimesSync(path.dirname(fileRef), old, old);
        await runNextApplication(opts);
        expect(copies()).toEqual([]);
      });
    });

    it("of a run that crashed is deleted by the next run; one of a live process is not", async () => {
      const crashed = leftover(deadPid());
      const sameId = leftover(process.pid);
      const beforeBoot = leftover(process.ppid);
      const old = new Date(Date.now() - (os.uptime() + 3600) * 1000);
      fs.utimesSync(beforeBoot, old, old);
      const { opts } = loop(config({ default: "auto" }));

      expect(await runNextApplication(opts)).toMatchObject({ ran: false, reason: "empty" });
      expect([crashed, sameId, beforeBoot].map((dir) => fs.existsSync(dir))).toEqual([false, false, false]);

      const live = leftover(process.ppid);
      await runNextApplication(opts);
      expect(fs.existsSync(live)).toBe(true);
    });

    it.each([
      ["the copy cannot be written", () => fs.writeFileSync(copiesDir(), "not a folder"), /copy of the resume could not be made/],
      ["the resume cannot be read", () => fs.writeFileSync(resumePath, "damaged"), /stored resume could not be read/],
    ])("stops the run before anything opens when %s", async (_, breakIt, reason) => {
      const item = queue();
      breakIt();
      const { opts, openActuator, actuator } = loop(config({ default: "auto" }));

      const step = await runNextApplication(opts);

      expect(step).toMatchObject({ ran: true, result: { status: "needs-human", submitAttempted: false, reasons: [expect.stringMatching(reason)] } });
      expect(JSON.stringify(step)).not.toContain(tmpDir);
      expect(openActuator).not.toHaveBeenCalled();
      expect(actuator.performed).toEqual([]);
      expect(listApplications({ db })).toEqual([]);
      expect(getApplyItem(item.id, { db })).toMatchObject({ state: "parked", lastStatus: "needs-human", needsCheck: false });
      expect(listIssues({}, { db }).map((issue) => issue.title)).toContain("Application needs you");
    });
  });

  describe("tailored resumes (PANT-2813)", () => {
    const LISTING = "You will run Kafka event pipelines and TypeScript services for our robot fleet. " +
      "The platform team owns ingest, alerting and the telemetry store, and works closely with the hardware, firmware and data teams every day.";
    const tailoring = (extra: Record<string, unknown> = {}): Config => {
      const cfg = config({ default: "auto" });
      cfg.applyProfile = { ...cfg.applyProfile!, tailoring: { enabled: true, ...extra } };
      return cfg;
    };
    const tailoredOpts = (cfg: Config) => ({
      ...loop(cfg).opts,
      resumeHeader: () => ({ name: "Alex Rivera", headline: "Platform engineer", email: "alex@example.com" }),
      tailoredResumeDir: path.join(tmpDir, "tailored"),
    });
    function careerGraph(): void {
      const employer = upsertCareerNode({ kind: "employer", name: "Northwind Robotics", attributes: { start: "2019-03", end: "2023-06" } }, { db });
      const project = upsertCareerNode({ kind: "project", name: "Fleet Telemetry" }, { db });
      const kafka = upsertCareerNode({ kind: "skill", name: "Kafka" }, { db });
      linkCareerNodes({ fromId: project.id, toId: employer.id, relation: "part_of" }, { db });
      linkCareerNodes({ fromId: project.id, toId: kafka.id, relation: "uses_skill" }, { db });
      addCareerEvidence({ nodeId: employer.id }, { sourceKind: "document", source: "resume.pdf", passage: "Led the Kafka migration for the Northwind fleet telemetry platform." }, { db });
      addCareerEvidence({ nodeId: employer.id }, { sourceKind: "document", source: "resume.pdf", passage: "Owned the TypeScript consumer services behind the telemetry platform." }, { db });
      addCareerEvidence({ nodeId: project.id }, { sourceKind: "repo", source: "repo:fleet-telemetry", passage: "Built the Fleet Telemetry ingest on Kafka." }, { db });
      addCareerEvidence({ nodeId: kafka.id }, { sourceKind: "document", source: "resume.pdf", passage: "Ran Kafka event pipelines." }, { db });
    }

    it("uploads a ready tailored resume and records it on the application", async () => {
      careerGraph();
      const key = seedGig("4000001", { description: LISTING });
      remember();
      enqueueGigForApply(key, { db, now: NOW });

      const step = await runNextApplication(tailoredOpts(tailoring()));

      const [tailored] = listTailoredResumes(key, { db });
      expect(tailored).toMatchObject({ status: "ready" });
      expect(step).toMatchObject({ ran: true, result: { status: "submitted", resumeUsed: `tailored:${tailored!.id}` } });
      expect(listApplications({ db })).toMatchObject([{ gigKey: key, channel: "greenhouse", resumeUsed: `tailored:${tailored!.id}`, tailoredResumeId: tailored!.id }]);
      // What was true at the send is kept with it (#689).
      expect(getApplicationSnapshot(key, { db })).toMatchObject({
        capturedAt: NOW, resume: { id: `tailored:${tailored!.id}`, sha256: tailored!.pdfSha256 }, posting: { text: LISTING }, ask: { state: "unknown" },
      });
    });

    it("follows apply.tailorResumePerApplication over applyProfile.tailoring, and a run's own choice over both (#463)", async () => {
      careerGraph();
      remember();
      const run = async (id: string, cfg: Config, choice?: boolean) => {
        const key = seedGig(id, { description: LISTING, company: `Company ${id}` });
        enqueueGigForApply(key, { db, now: NOW });
        const step = await runNextApplication({ ...tailoredOpts(cfg), tailorResumePerApplication: choice });
        if (!step.ran) throw new Error("expected a run");
        return { tailoring: step.resumeTailoring, resumeUsed: step.result.resumeUsed, stored: listTailoredResumes(key, { db }) };
      };
      const toggled = (on: boolean, base = config({ default: "auto" })): Config => ({ ...base, apply: { ...base.apply, tailorResumePerApplication: on } });

      const on = await run("4000001", toggled(true));
      expect(on.tailoring).toEqual({ requested: true, tailoredResumeId: on.stored[0]!.id, reason: null });
      expect(on.resumeUsed).toBe(`tailored:${on.stored[0]!.id}`);

      const off = await run("4000002", toggled(false, tailoring()));
      expect(off).toEqual({ tailoring: { requested: false, tailoredResumeId: null, reason: null }, resumeUsed: "resume-platform", stored: [] });

      const asked = await run("4000003", config({ default: "auto" }), true);
      expect(asked.tailoring).toMatchObject({ requested: true, tailoredResumeId: asked.stored[0]!.id });

      const declined = await run("4000004", toggled(true), false);
      expect(declined).toMatchObject({ tailoring: { requested: false }, resumeUsed: "resume-platform", stored: [] });
    });

    it("says why a requested tailored resume was not used", async () => {
      careerGraph();
      remember();
      const short = seedGig("4000001", { description: "Kafka engineer.", company: "Contoso Robotics" });
      const picked = seedGig("4000002", { description: LISTING, company: "Tailspin Robotics" });
      setResumeOverride(picked, "resume-platform", { db });
      for (const key of [short, picked]) enqueueGigForApply(key, { db, now: NOW });
      const reasons = [];
      for (let i = 0; i < 2; i += 1) {
        const step = await runNextApplication(tailoredOpts(tailoring()));
        if (step.ran) reasons.push([step.item.gigKey, step.result.resumeUsed, step.resumeTailoring.reason]);
      }
      expect(reasons.sort()).toEqual([
        [short, "resume-platform", "the listing's description is too short to tailor to"],
        [picked, "resume-platform", "you picked a resume for this gig"],
      ].sort());
    });

    it("sends the stored resume without tailoring when the graph backs nothing the listing asks for (PANT-3062)", async () => {
      const key = seedGig("4000001", { description: LISTING });
      remember();
      enqueueGigForApply(key, { db, now: NOW });

      const step = await runNextApplication(tailoredOpts(tailoring()));

      expect(listTailoredResumes(key, { db })).toEqual([]);
      expect(step).toMatchObject({
        ran: true,
        result: { status: "submitted", resumeUsed: "resume-platform" },
        resumeTailoring: { requested: true, tailoredResumeId: null, reason: "the listing's description names no requirement the career graph backs" },
      });
      expect(listApplications({ db })).toMatchObject([{ gigKey: key, channel: "greenhouse", resumeUsed: "resume-platform", tailoredResumeId: null }]);
    });

    it("falls back to the stored resume when the tailored one is too sparse, and tailors from the base resume's bullets (PANT-2816)", async () => {
      const employer = upsertCareerNode({ kind: "employer", name: "Northwind Robotics", attributes: { start: "2019-03", end: "2023-06" } }, { db });
      const kafka = upsertCareerNode({ kind: "skill", name: "Kafka" }, { db });
      linkCareerNodes({ fromId: employer.id, toId: kafka.id, relation: "uses_skill" }, { db });
      addCareerEvidence({ nodeId: employer.id }, { sourceKind: "document", source: "resume.pdf", passage: "Led the Kafka migration for the Northwind fleet telemetry platform." }, { db });
      const thin = seedGig("4000001", { description: LISTING });
      remember();
      enqueueGigForApply(thin, { db, now: NOW });

      const step = await runNextApplication(tailoredOpts(tailoring()));

      expect(listTailoredResumes(thin, { db })).toMatchObject([{ status: "sparse" }]);
      expect(step).toMatchObject({ ran: true, result: { status: "submitted", resumeUsed: "resume-platform" } });

      // The same graph, with the stored base resume's bullets for Northwind, is rich enough to send.
      const base = saveResume(Buffer.from("Northwind Robotics — Staff Engineer\n• Built the alerting service that cut alert latency from 40s to 3s.\n"), "text/plain", "resume-base");
      const cfg = tailoring();
      cfg.applyProfile = { ...cfg.applyProfile!, resumes: [{ id: "resume-base", label: "Base", path: base.path, uploadedAt: NOW }], defaultResumeId: "resume-base" };
      const rich = seedGig("4000002", { description: LISTING, company: "Fabrikam Robotics" });
      enqueueGigForApply(rich, { db, now: NOW });

      const second = await runNextApplication(tailoredOpts(cfg));

      const [tailored] = listTailoredResumes(rich, { db });
      expect(tailored).toMatchObject({ status: "ready" });
      expect(tailored!.markdown).toContain("- Built the alerting service that cut alert latency from 40s to 3s.");
      expect(second).toMatchObject({ ran: true, result: { status: "submitted", resumeUsed: `tailored:${tailored!.id}` } });
    });

    it("does not tailor to a short description, with tailoring off, or over the owner's pick", async () => {
      careerGraph();
      const short = seedGig("4000001", { description: "Kafka engineer.", company: "Contoso Robotics" });
      const off = seedGig("4000002", { description: LISTING, company: "Fabrikam Robotics" });
      const picked = seedGig("4000003", { description: LISTING, company: "Tailspin Robotics" });
      setResumeOverride(picked, "resume-platform", { db });
      remember();
      for (const key of [short, off, picked]) enqueueGigForApply(key, { db, now: NOW });

      await runNextApplication(tailoredOpts(tailoring()));
      await runNextApplication(tailoredOpts(config({ default: "auto" })));
      await runNextApplication(tailoredOpts(tailoring()));

      for (const key of [short, off, picked]) expect(listTailoredResumes(key, { db })).toEqual([]);
      expect(listApplications({ db }).map(({ resumeUsed }) => resumeUsed)).toEqual(["resume-platform", "resume-platform", "resume-platform"]);
    });
  });

  it('under "auto": fills from answer memory, submits, and records the attempt, the consent and the application', async () => {
    const key = seedGig("4000001");
    remember();
    const { item } = enqueueGigForApply(key, { db, now: NOW });
    const { actuator, opts } = loop(config({ default: "auto" }));

    const step = await runNextApplication(opts);

    expect(step.ran).toBe(true);
    if (!step.ran) return;
    expect(step.result.status).toBe("submitted");
    expect(step.result.confirmation).toMatch(/^Thank you for applying\./);
    expect(actuator.visited.at(-1)).toBe("confirmation");
    expect(getApplyItem(item.id, { db })).toMatchObject({ state: "done", lastStatus: "submitted" });
    const attempts = listApplyAttempts({}, { db });
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ gigKey: key, platform: "greenhouse", driverId: "greenhouse", lane: "lane-1", status: "submitted", resumeUsed: "resume-platform" });
    expect(listConsents({}, { db })).toMatchObject([{ gigKey: key, platform: "greenhouse", consentText: PRIVACY, decision: "given" }]);
    expect(listApplications({ db })).toMatchObject([{ gigKey: key, channel: "greenhouse", resumeUsed: "resume-platform" }]);
  });

  it("the result log names which answers were used, never their values", async () => {
    const key = seedGig("4000001");
    remember();
    enqueueGigForApply(key, { db, now: NOW });

    await runNextApplication(loop(config({ default: "auto" })).opts);

    const logged = JSON.stringify(listApplyAttempts({}, { db }));
    expect(logged).toContain(SALARY);
    expect(logged).not.toContain("185");
    expect(logged).not.toContain("alex@example.com");
    expect(logged).not.toContain("warehouse automation");
  });

  it("a required question with no saved answer goes to the inbox and parks the item; nothing is typed", async () => {
    const key = seedGig("4000001");
    remember(SAVED.filter((a) => a.topic !== "visa-sponsorship"));
    const { item } = enqueueGigForApply(key, { db, now: NOW });
    const { actuator, opts } = loop(config({ default: "auto" }));

    const step = await runNextApplication(opts);

    expect(step.ran && step.result.status).toBe("needs-answer");
    expect(actuator.performed).toEqual([]);
    expect(getApplyItem(item.id, { db })).toMatchObject({ state: "parked", lastStatus: "needs-answer" });
    expect(listNeedsAnswer({ status: "open" }, { db })).toMatchObject([{ question: VISA, gigs: [{ gigKey: key, platform: "greenhouse" }] }]);
    expect(listApplications({ db })).toEqual([]);
  });

  it("answering the inbox item saves it to answer memory, requeues the application, and the next run submits", async () => {
    const key = seedGig("4000001");
    remember(SAVED.filter((a) => a.topic !== "visa-sponsorship"));
    const { item } = enqueueGigForApply(key, { db, now: NOW });
    const cfg = config({ default: "auto" });
    await runNextApplication(loop(cfg).opts);
    const [open] = listNeedsAnswer({ status: "open" }, { db });

    const answered = answerNeeded(open!.id, { answer: "No", topic: "visa-sponsorship" }, { db, now: NOW });

    expect(answered.saved).toMatchObject({ topic: "visa-sponsorship", question: VISA, answer: "No" });
    expect(answered.requeued.map((q) => q.id)).toEqual([item.id]);
    expect(listNeedsAnswer({ status: "open" }, { db })).toEqual([]);

    const second = await runNextApplication(loop(cfg).opts);
    expect(second.ran && second.result.status).toBe("submitted");
    expect(listApplyAttempts({}, { db }).map((a) => a.status).sort()).toEqual(["needs-answer", "submitted"]);
  });

  it('under "manual" the gig is never opened: the attempt is recorded as blocked', async () => {
    const key = seedGig("4000001");
    remember();
    const { item } = enqueueGigForApply(key, { db, now: NOW });
    const { openActuator, opts } = loop(config({ default: "manual" }));

    const step = await runNextApplication(opts);

    expect(step.ran && step.result.status).toBe("blocked");
    expect(openActuator).not.toHaveBeenCalled();
    expect(getApplyItem(item.id, { db })).toMatchObject({ state: "parked", lastStatus: "blocked" });
    expect(listApplications({ db })).toEqual([]);
  });

  it('under "on-approval" with an unapproved draft the form is filled and left unsent', async () => {
    const key = seedGig("4000001");
    remember();
    const { item } = enqueueGigForApply(key, { db, now: NOW });
    const { actuator, opts } = loop(config({ default: "on-approval" }));

    const step = await runNextApplication(opts);

    expect(step.ran && step.result.status).toBe("filled");
    expect(step.ran && step.result.submitAttempted).toBe(false);
    expect(actuator.performed.some((a) => a.type === "click" && a.selector === SUBMIT)).toBe(false);
    expect(getApplyItem(item.id, { db })).toMatchObject({ state: "parked", lastStatus: "filled" });
    expect(listApplications({ db })).toEqual([]);
  });

  it("the kill switch stops the loop before anything is claimed or opened", async () => {
    const key = seedGig("4000001");
    remember();
    const { item } = enqueueGigForApply(key, { db, now: NOW });
    const { openActuator, opts } = loop(config({ default: "auto" }, { autoFire: { killSwitch: true, rules: [] } }));

    const step = await runNextApplication(opts);

    expect(step).toMatchObject({ ran: false, reason: "kill-switch" });
    expect(openActuator).not.toHaveBeenCalled();
    expect(getApplyItem(item.id, { db })).toMatchObject({ state: "queued" });
    expect(listApplyAttempts({}, { db })).toEqual([]);
  });

  it("a security-code page after submit is handed to the owner: parked, an issue raised, no application recorded", async () => {
    const key = seedGig("4000001");
    remember();
    const { item } = enqueueGigForApply(key, { db, now: NOW });

    const step = await runNextApplication(loop(config({ default: "auto" }), page("code")).opts);

    expect(step.ran && step.result.status).toBe("needs-human");
    expect(step.ran && step.result.submitAttempted).toBe(true);
    expect(getApplyItem(item.id, { db })).toMatchObject({ state: "parked", lastStatus: "needs-human" });
    expect(listApplications({ db })).toEqual([]);
    expect(getApplyItem(item.id, { db })?.needsCheck).toBe(true);
    expect(listIssues({}, { db }).map((i) => i.title)).toContain("Check whether this application was sent");
  });

  describe("submit was clicked and no confirmation was seen", () => {
    // The click leaves the page on the filled form: the engine reports "failed" with submitAttempted.
    async function unknownOutcome() {
      const key = seedGig("4000001");
      remember();
      const { item } = enqueueGigForApply(key, { db, now: NOW });
      const cfg = config({ default: "auto" });
      const first = await runNextApplication(loop(cfg, page("filled")).opts);
      return { key, item, cfg, first };
    }
    const LATER = "2026-03-02T12:00:00.000Z";

    it("is parked for the owner to check and is not opened again, however much later", async () => {
      const { item, cfg, first } = await unknownOutcome();
      expect(first.ran && first.result.status).toBe("needs-human");
      expect(getApplyItem(item.id, { db })).toMatchObject({ state: "parked", lastStatus: "needs-human", needsCheck: true });
      expect(listIssues({}, { db }).map((i) => i.title)).toContain("Check whether this application was sent");

      const again = loop(cfg);
      const step = await runNextApplication({ ...again.opts, now: () => LATER });
      expect(step.ran).toBe(false);
      expect(again.openActuator).not.toHaveBeenCalled();
    });

    it('"it was sent" records the application and finishes the item', async () => {
      const { key, item } = await unknownOutcome();

      markApplicationSent(item.id, { db, now: LATER });

      expect(getApplyItem(item.id, { db })).toMatchObject({ state: "done", lastStatus: "submitted", needsCheck: false });
      expect(listApplications({ db })).toMatchObject([{ gigKey: key, channel: "greenhouse" }]);
    });

    it('"it was not sent" clears the flag and the next run opens the form again', async () => {
      const { item, cfg } = await unknownOutcome();

      requeueApplication(item.id, { db, now: LATER });
      expect(getApplyItem(item.id, { db })).toMatchObject({ state: "queued", needsCheck: false });

      const step = await runNextApplication({ ...loop(cfg).opts, now: () => LATER });
      expect(step.ran && step.result.status).toBe("submitted");
      expect(listApplications({ db })).toHaveLength(1);
    });
  });

  it("an item whose earlier attempt died mid-run is not opened again: it goes to the owner to check", async () => {
    const key = seedGig("4000001");
    remember();
    const { item } = enqueueGigForApply(key, { db, now: NOW });
    // A lane claims it, starts, and is never heard from again.
    const dead = nextApplyItem({ platform: "greenhouse", lane: "lane-dead", config: config({ default: "auto" }), now: NOW, leaseMs: 60_000 }, { db });
    startApplyAttempt({ queueId: dead.item!.id, gigKey: key, platform: "greenhouse", lane: "lane-dead" }, { db, now: NOW });
    const later = "2026-03-02T11:00:00.000Z";
    const { openActuator, opts } = loop(config({ default: "auto" }));

    const step = await runNextApplication({ ...opts, now: () => later });

    expect(step.ran && step.result.status).toBe("needs-human");
    expect(openActuator).not.toHaveBeenCalled();
    expect(getApplyItem(item.id, { db })).toMatchObject({ state: "parked", lastStatus: "needs-human" });
    expect(listApplications({ db })).toEqual([]);
    expect(listIssues({}, { db }).map((i) => i.title)).toContain("Check whether this application was sent");
  });

  it("a browser that will not open is a failed attempt, not a crash", async () => {
    const key = seedGig("4000001");
    remember();
    enqueueGigForApply(key, { db, now: NOW });
    const { opts } = loop(config({ default: "auto" }));

    const step = await runNextApplication({ ...opts, openActuator: () => Promise.reject(new Error("no browser")) });

    expect(step.ran && step.result.status).toBe("failed");
    expect(listApplyAttempts({}, { db })).toMatchObject([{ status: "failed" }]);
  });

  it("records the ATS URL it applied on, and does not apply again to the same ATS job under another title (#367)", async () => {
    const first = seedGig("4000001");
    // The same Greenhouse job, listed by a board under its own wording.
    const second = seedGig("4000001-board", { title: "Platform Engineer IV", company: "ExRo Inc", url: "https://boards.greenhouse.io/exro/jobs/4000001?gh_src=board" });
    remember();
    enqueueGigForApply(first, { db, now: NOW });
    const cfg = config({ default: "auto" });
    expect((await runNextApplication(loop(cfg).opts)).ran).toBe(true);
    expect(listApplications({ db })).toMatchObject([{ gigKey: first, atsUrl: "https://job-boards.greenhouse.io/examplerobotics/jobs/4000001" }]);

    enqueueGigForApply(second, { db, now: NOW });
    const { actuator, opts } = loop(cfg);
    const step = await runNextApplication(opts);

    // The queue closes the second listing as a duplicate when it is claimed
    // (the gigs share the Greenhouse posting, PANT-1963), so it never
    // reaches a browser.
    expect(step).toMatchObject({ ran: false, reason: "empty" });
    expect(listApplyQueue({}, { db }).map((q) => q.lastStatus)).toEqual(["submitted", "duplicate"]);
    expect(actuator.performed).toEqual([]);
    expect(listApplications({ db }).map((a) => a.gigKey)).toEqual([first]);
  });

  it("does not apply twice to the same company and role reached through another listing", async () => {
    const first = seedGig("4000001");
    const second = seedGig("4000002");
    remember();
    enqueueGigForApply(first, { db, now: NOW });
    const cfg = config({ default: "auto" });
    expect((await runNextApplication(loop(cfg).opts)).ran).toBe(true);

    enqueueGigForApply(second, { db, now: NOW });
    const { actuator, opts } = loop(cfg);
    const step = await runNextApplication(opts);

    // The queue closes the second listing as a duplicate when it is claimed, so it never reaches a browser.
    expect(step).toMatchObject({ ran: false, reason: "empty" });
    expect(actuator.performed).toEqual([]);
    expect(listApplyQueue({}, { db }).map((q) => q.lastStatus)).toEqual(["submitted", "duplicate"]);
    expect(listApplications({ db }).map((a) => a.gigKey)).toEqual([first]);
  });
});

describe("the send decision", () => {
  async function runWith(cfg: Config, before?: () => void) {
    const key = seedGig("4000001");
    remember();
    const { item } = enqueueGigForApply(key, { db, now: NOW });
    before?.();
    const l = loop(cfg);
    const step = await runNextApplication(l.opts);
    return { key, item, step, ...l };
  }
  const clickedSubmit = (performed: FillAction[]) => performed.some((a) => a.type === "click" && a.selector === SUBMIT);

  it("dry run fills the form and sends nothing", async () => {
    const { step, actuator } = await runWith(config({ default: "auto", dryRun: true }));
    expect(step.ran && step.result.status).toBe("filled");
    expect(clickedSubmit(actuator.performed)).toBe(false);
    expect(listApplications({ db })).toEqual([]);
  });

  it("the policy's daily cap stops the send once it is reached", async () => {
    const earlier = seedGig("3999999", { company: "Example Logistics" });
    recordApplication({ gigKey: earlier, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-03-02T08:00:00.000Z" }, { db });
    const { step, actuator } = await runWith(config({ default: "auto", dailyCap: 1 }));
    expect(step.ran && step.result.status).toBe("filled");
    expect(step.ran && step.result.reasons.join(" ")).toMatch(/daily cap reached/);
    expect(clickedSubmit(actuator.performed)).toBe(false);
  });

  it("a lane that lost its lease does not send", async () => {
    const key = seedGig("4000001");
    remember();
    const { item } = enqueueGigForApply(key, { db, now: NOW });
    const actuator = page();
    const { opts } = loop(config({ default: "auto" }), actuator);
    // Another lane takes the item over while this one is filling the form.
    const perform = actuator.perform.bind(actuator);
    let stolen = false;
    actuator.perform = async (action) => {
      if (!stolen) {
        stolen = true;
        db.prepare("UPDATE apply_queue SET lease_owner = 'lane-2', claim_seq = claim_seq + 1 WHERE id = ?").run(item.id);
      }
      return perform(action);
    };

    const step = await runNextApplication(opts);

    expect(step.ran && step.result.status).toBe("filled");
    expect(step.ran && step.result.reasons.join(" ")).toMatch(/no longer holds/);
    expect(clickedSubmit(actuator.performed)).toBe(false);
    expect(listApplications({ db })).toEqual([]);
  });

  it("reads the config again for every item, so the kill switch reaches a running drain", async () => {
    const keys = [seedGig("4000001"), seedGig("4000002", { company: "Example Logistics" })];
    remember();
    for (const k of keys) enqueueGigForApply(k, { db, now: NOW });
    let killed = false;
    const live = () => (killed ? config({ default: "auto" }, { autoFire: { killSwitch: true, rules: [] } }) : config({ default: "auto" }));
    const openActuator = vi.fn(() => page());

    const drained = await drainApplyQueue({ platform: "greenhouse", lane: "lane-1", config: live, db, now: () => NOW, openActuator, onStep: () => { killed = true; }, settle: { attempts: 2, delayMs: 0, sleep: async () => {} } });

    expect(drained.steps.map((s) => s.result.status)).toEqual(["submitted"]);
    expect(drained.stopped.reason).toBe("kill-switch");
    expect(openActuator).toHaveBeenCalledTimes(1);
  });

  it("opens no browser for a URL no driver recognises", async () => {
    seeded.push({ sourceId: SOURCE, externalId: "x1", title: "Staff Engineer", company: "Example Freight", url: "https://careers.example.com/jobs/x1", tier: "green", matchBand: "in-band" });
    recordScan([{ sourceId: SOURCE, gigs: [...seeded] }], { db, now: "2026-03-01T00:00:00.000Z" });
    enqueueGigForApply(`${SOURCE}:x1`, { db, now: NOW, platform: "greenhouse" });
    const { openActuator, opts } = loop(config({ default: "auto" }));

    const step = await runNextApplication(opts);

    expect(step.ran && step.result.status).toBe("skipped");
    expect(openActuator).not.toHaveBeenCalled();
  });
});

describe("what goes on the form", () => {
  it("never types the display name: a name question with no saved answer goes to the inbox", async () => {
    const key = seedGig("4000001");
    remember(SAVED.filter((a) => !a.topic.startsWith("legal-")));
    enqueueGigForApply(key, { db, now: NOW });
    const { actuator, opts } = loop(config({ default: "auto" }));

    const step = await runNextApplication(opts);

    expect(step.ran && step.result.status).toBe("needs-answer");
    expect(actuator.performed).toEqual([]);
    expect(listNeedsAnswer({ status: "open" }, { db }).map((n) => n.question).sort()).toEqual(["First Name", "Last Name"]);
  });

  it("an answer written for one posting is not reused on another posting that asks the same thing", async () => {
    const first = seedGig("4000001");
    const second = seedGig("4000002", { company: "Example Logistics" });
    remember(SAVED.filter((a) => a.topic !== "why-example-robotics"));
    const cfg = config({ default: "auto" });
    enqueueGigForApply(first, { db, now: NOW });
    await runNextApplication(loop(cfg).opts);
    const [open] = listNeedsAnswer({ status: "open" }, { db });
    expect(open).toMatchObject({ question: WHY, scope: "posting" });

    const answered = answerNeeded(open!.id, { answer: SAVED.find((a) => a.topic === "why-example-robotics")!.answer }, { db, now: NOW });
    expect(answered.saved.category).toBe(`posting:${first}`);
    const rerun = await runNextApplication(loop(cfg).opts);
    expect(rerun.ran && rerun.result.status).toBe("submitted");
    expect(listApplications({ db }).map((a) => a.gigKey)).toEqual([first]);

    enqueueGigForApply(second, { db, now: NOW });
    const { actuator, opts } = loop(cfg);
    const step = await runNextApplication(opts);

    expect(step.ran && step.result.status).toBe("needs-answer");
    expect(actuator.performed).toEqual([]);
    expect(listApplications({ db }).map((a) => a.gigKey)).toEqual([first]);
  });
});

describe("answerNeeded", () => {
  function raise(question: string, extra: { options?: string[]; kind?: string } = {}) {
    const key = seeded[0] ? `${SOURCE}:${seeded[0].externalId}` : seedGig("4000001");
    return raiseNeedsAnswer({ question, kind: extra.kind ?? "text", options: extra.options ?? null, gigKey: key, platform: "greenhouse" }, { db, now: NOW }).item;
  }

  it("refuses an unknown id and an item that is already answered", () => {
    expect(() => answerNeeded(999, { answer: "x" }, { db })).toThrow(/no item with id/);
    const item = raise("Do you have a driving licence?");
    answerNeeded(item.id, { answer: "Yes" }, { db, now: NOW });
    expect(() => answerNeeded(item.id, { answer: "No" }, { db, now: NOW })).toThrow(/already answered/);
    expect(listApplicantAnswers({ db }).map((a) => a.answer)).toEqual(["Yes"]);
  });

  it("takes only one of the choices for a choice question, spelled as the form spells it", () => {
    const item = raise("Are you over 18?", { kind: "select", options: ["Yes", "No"] });
    expect(() => answerNeeded(item.id, { answer: "Absolutely" }, { db })).toThrow(/not one of the choices/);
    expect(answerNeeded(item.id, { answer: "yes" }, { db, now: NOW }).saved.answer).toBe("Yes");
  });

  it("two questions whose default topics collide are both kept", () => {
    const a = raise("Do you have C++ experience?");
    const b = raise("Do you have C# experience?");
    const first = answerNeeded(a.id, { answer: "Yes" }, { db, now: NOW });
    const second = answerNeeded(b.id, { answer: "No" }, { db, now: NOW });

    expect(second.saved.topic).not.toBe(first.saved.topic);
    expect(listApplicantAnswers({ db }).map((x) => [x.question, x.answer]).sort()).toEqual([
      ["Do you have C# experience?", "No"],
      ["Do you have C++ experience?", "Yes"],
    ]);
  });

  it.each([NOW, null])("keeps an owner's answer when Sosia refuses graph evidence with switchedAt %s", (switchedAt) => {
    upsertCareerNode({ kind: "skill", name: "Kubernetes" }, { db });
    const item = raise("How many years of Kubernetes experience do you have?");
    applySosiaSwitch({ mode: "own", switchedAt, wayBackUntil: null }, { db });
    const answered = answerNeeded(item.id, { answer: "Four years running Kubernetes in production." }, { db, now: NOW });
    expect(answered.saved.savedBy).toBe("owner");
    expect(listApplicantAnswers({ db })).toContainEqual(answered.saved);
    expect(answered.item.status).toBe("answered");
    expect(answered.careerGraph.failures).toEqual([{ source: `answer:${answered.saved.topic}`, reason: expect.stringContaining("refused this insert on career_evidence") }]);
    expect(listAllCareerEvidence({ db })).toEqual([]);
  });

  it("writes the answer back to the career graph as owner-confirmed evidence on the nodes it names (PANT-2012)", () => {
    const k8s = upsertCareerNode({ kind: "skill", name: "Kubernetes" }, { db });
    const item = raise("How many years of Kubernetes experience do you have?");

    const answered = answerNeeded(item.id, { answer: "Four years running Kubernetes in production." }, { db, now: NOW });

    expect(answered.careerGraph.evidence).toBe(1);
    expect(listAllCareerEvidence({ db })).toMatchObject([
      { target: `node:${k8s.id}`, sourceKind: "owner", source: `answer:${answered.saved.topic}`, ownerConfirmed: true, stance: "affirms" },
    ]);
  });

  function seedKafkaPulsar() {
    const kafka = upsertCareerNode({ kind: "skill", name: "Kafka" }, { db });
    const pulsar = upsertCareerNode({ kind: "skill", name: "Pulsar" }, { db });
    addCareerEvidence({ nodeId: kafka.id }, { sourceKind: "document", source: "resume.pdf", passage: "Ran Kafka clusters for event streaming." }, { db });
    linkCareerNodes({ fromId: kafka.id, toId: pulsar.id, relation: "cross_knowledge", rationale: "both are partitioned log brokers" }, { db });
    return { kafka, pulsar };
  }
  const question = (label: string, kind: "select" | "textarea"): FormQuestion =>
    ({ id: "q1", label, kind, required: true, ...(kind === "select" ? { options: ["Yes", "No"] } : {}) }) as FormQuestion;

  it("an owner's No to a cross-knowledge-only skill leaves it cross_knowledge and resolves from the saved answer (PANT-2012 review)", () => {
    const { pulsar } = seedKafkaPulsar();
    const asked = "Do you have Pulsar experience?";
    const knowledge = () => applyKnowledgeFromConfig(config({ default: "manual" }), { db });
    expect(knowledge().careerGraph?.(asked)).toMatchObject([{ requirement: "Pulsar", status: "cross_knowledge" }]);
    expect(resolveAnswers([question(asked, "select")], knowledge()).unanswered).toHaveLength(1);

    const item = raise(asked, { kind: "select", options: ["Yes", "No"] });
    const answered = answerNeeded(item.id, { answer: "No" }, { db, now: NOW });

    expect(answered.careerGraph.written).toMatchObject([{ nodeId: pulsar.id, stance: "denies", created: false }]);
    // Status unchanged: the owner's No never counts as direct experience.
    expect(knowledge().careerGraph?.(asked)).toMatchObject([{ requirement: "Pulsar", status: "cross_knowledge", ownerAnswers: [answered.saved.topic] }]);
    expect(assessKnowledge("Pulsar", { db }).direct).toEqual([]);
    // Asked once: the same question now resolves from the saved answer.
    const again = resolveAnswers([question(asked, "select")], knowledge());
    expect(again.unanswered).toEqual([]);
    expect(again.resolved).toMatchObject([{ value: "No", source: `answer:${answered.saved.topic}` }]);
  });

  it("an owner's None in free text stands, while a bulk-imported None is still dropped for transferable experience", () => {
    seedKafkaPulsar();
    const asked = "Describe your Pulsar experience";
    const knowledge = () => applyKnowledgeFromConfig(config({ default: "manual" }), { db });
    rememberAnswer({ topic: "pulsar-imported", question: asked, answer: "None" }, { db, now: NOW });
    expect(resolveAnswers([question(asked, "textarea")], knowledge()).unanswered).toHaveLength(1);

    const item = raise(asked, { kind: "textarea" });
    const answered = answerNeeded(item.id, { answer: "None", topic: "pulsar-imported" }, { db, now: NOW });

    expect(answered.careerGraph.written).toMatchObject([{ name: "Pulsar", stance: "denies" }]);
    expect(knowledge().careerGraph?.(asked)).toMatchObject([{ status: "cross_knowledge" }]);
    expect(resolveAnswers([question(asked, "textarea")], knowledge()).resolved).toMatchObject([{ value: "None" }]);
  });

  it("an answer framed around related work is kept as transferable, never as direct", () => {
    const { pulsar } = seedKafkaPulsar();
    const item = raise("Do you have Pulsar experience?");
    answerNeeded(item.id, { answer: "Not directly, but four years of Kafka, which is similar." }, { db, now: NOW });
    expect(listAllCareerEvidence({ db }).filter((e) => e.target === `node:${pulsar.id}`)).toMatchObject([{ stance: "transferable" }]);
    expect(assessKnowledge("Pulsar", { db }).status).toBe("cross_knowledge");
  });

  it.each([
    ["Just Kafka", "transferable"],
    ["Mostly Kafka", "transferable"],
    ["Very little, I mainly used Kafka", "transferable"],
    ["Barely", "unclear"],
    ["Only read the docs", "unclear"],
    ["Unfortunately no", "unclear"],
    ["I have zero Pulsar experience", "unclear"],
    ["I have zero", "unclear"],
    ["I have yet to use it", "unclear"],
    ["I have heard of it", "unclear"],
    ["I had a look at the docs", "unclear"],
    ["I have been meaning to try it", "unclear"],
    ["I have friends who use it", "unclear"],
    ["1 day", "unclear"],
  ])("an owner's %j about Pulsar leaves it cross_knowledge (PANT-2012 review)", (reply, pulsarStance) => {
    const { pulsar } = seedKafkaPulsar();
    const asked = "Describe your Pulsar experience";
    const item = raise(asked, { kind: "textarea" });
    const answered = answerNeeded(item.id, { answer: reply }, { db, now: NOW });

    expect(answered.careerGraph.written?.find((w) => w.nodeId === pulsar.id)?.stance).toBe(pulsarStance);
    expect(assessKnowledge("Pulsar", { db })).toMatchObject({ status: "cross_knowledge", direct: [] });
    expect(applyKnowledgeFromConfig(config({ default: "manual" }), { db }).careerGraph?.(asked)).toMatchObject([
      { requirement: "Pulsar", status: "cross_knowledge" },
    ]);
  });

  it("a Yes to a question naming two nodes backs neither directly", () => {
    seedKafkaPulsar();
    const item = raise("Have you used Kafka or Pulsar?");
    const answered = answerNeeded(item.id, { answer: "Yes" }, { db, now: NOW });
    expect(answered.careerGraph.written?.map((w) => [w.name, w.stance]).sort()).toEqual([["Kafka", "unclear"], ["Pulsar", "unclear"]]);
    expect(assessKnowledge("Pulsar", { db }).status).toBe("cross_knowledge");
  });

  it("an unknown industry with no node gets a domain node holding the answer, and stays unknown on No", () => {
    upsertCareerNode({ kind: "skill", name: "Kubernetes" }, { db });
    const asked = "Any healthcare experience?";
    const item = raise(asked);
    const answered = answerNeeded(item.id, { answer: "No" }, { db, now: NOW });

    expect(answered.careerGraph.unlinkedAnswers).toEqual([]);
    expect(answered.careerGraph.written).toMatchObject([{ kind: "domain", stance: "denies", created: true }]);
    const knowledge = applyKnowledgeFromConfig(config({ default: "manual" }), { db });
    expect(knowledge.careerGraph?.(asked)).toMatchObject([{ status: "unknown", ownerAnswers: [answered.saved.topic] }]);
  });

  it("a Yes to an unknown industry makes it direct", () => {
    upsertCareerNode({ kind: "skill", name: "Kubernetes" }, { db });
    const item = raise("Any healthcare experience?");
    answerNeeded(item.id, { answer: "Yes, two years building clinic scheduling software." }, { db, now: NOW });
    const knowledge = applyKnowledgeFromConfig(config({ default: "manual" }), { db });
    expect(knowledge.careerGraph?.("Any healthcare experience?")).toMatchObject([{ status: "direct" }]);
  });

  it("an answer naming no node is saved and reported unlinked, never forced onto the graph", () => {
    upsertCareerNode({ kind: "skill", name: "Kubernetes" }, { db });
    const item = raise("Do you have a driving licence?");
    const answered = answerNeeded(item.id, { answer: "Yes" }, { db, now: NOW });
    expect(answered.careerGraph.unlinkedAnswers).toEqual([answered.saved.topic]);
    expect(listAllCareerEvidence({ db })).toEqual([]);
  });

  it("refuses an explicit topic that already holds another question's answer", () => {
    rememberAnswer({ topic: "work-authorization", question: AUTH, answer: "Yes", savedBy: "owner" }, { db, now: NOW });
    const item = raise("Do you need relocation support?");
    expect(() => answerNeeded(item.id, { answer: "No", topic: "work-authorization" }, { db })).toThrow(/different question/);
    expect(listApplicantAnswers({ db })).toMatchObject([{ topic: "work-authorization", answer: "Yes" }]);
  });
});

describe("career graph in the apply loop (PANT-2012)", () => {
  function seedGraph() {
    const pos = upsertCareerNode({ kind: "project", name: "Tessellate POS" }, { db });
    const payments = upsertCareerNode({ kind: "domain", name: "payments" }, { db });
    const fintech = upsertCareerNode({ kind: "domain", name: "fintech" }, { db });
    const k8s = upsertCareerNode({ kind: "skill", name: "Kubernetes" }, { db });
    addCareerEvidence({ nodeId: k8s.id }, { sourceKind: "document", source: "resume.pdf", passage: "Ran Kubernetes clusters." }, { db });
    linkCareerNodes({ fromId: pos.id, toId: payments.id, relation: "in_domain" }, { db });
    const edge = linkCareerNodes({ fromId: pos.id, toId: fintech.id, relation: "cross_knowledge", rationale: "card-present payment flows" }, { db });
    addCareerEvidence({ edgeId: edge.id }, { sourceKind: "answer", source: "answer:fintech", passage: "POS work transfers to fintech", ownerConfirmed: true }, { db });
  }

  it("the knowledge port reports direct, transferable and unknown requirements of a question", () => {
    seedGraph();
    const knowledge = applyKnowledgeFromConfig(config({ default: "manual" }), { db });
    expect(knowledge.careerGraph?.("Do you have Kubernetes experience?")).toEqual([{ requirement: "Kubernetes", status: "direct", ownerAnswers: [] }]);
    expect(knowledge.careerGraph?.("Describe your fintech experience")).toEqual([{ requirement: "fintech", status: "cross_knowledge", ownerAnswers: [] }]);
    expect(knowledge.careerGraph?.("Any healthcare experience?")).toEqual([{ requirement: "Healthcare", status: "unknown", ownerAnswers: [] }]);
  });

  it("the overview shows what the graph holds on an open question, and nothing when it holds nothing", () => {
    seedGraph();
    const key = seedGig("4000009");
    raiseNeedsAnswer({ question: "Describe your fintech experience", kind: "textarea", options: null, gigKey: key, platform: "greenhouse" }, { db, now: NOW });
    raiseNeedsAnswer({ question: "Do you have a driving licence?", kind: "text", options: null, gigKey: key, platform: "greenhouse" }, { db, now: NOW });

    const overview = applyOverview({}, { db, now: NOW });
    const byQuestion = Object.fromEntries(overview.needsAnswer.map((n) => [n.question, n]));
    expect(byQuestion["Describe your fintech experience"]).toMatchObject({
      careerGraph: [{ requirement: "fintech", status: "cross_knowledge", direct: [], crossKnowledge: [{ from: "Tessellate POS", rationale: "card-present payment flows" }] }],
    });
    expect(byQuestion["Do you have a driving licence?"]).not.toHaveProperty("careerGraph");
  });
});

describe("second review", () => {
  it("a submit click that throws after landing is an unknown outcome: parked, flagged, never re-opened", async () => {
    const key = seedGig("4000001");
    remember();
    const { item } = enqueueGigForApply(key, { db, now: NOW });
    const actuator = page();
    const perform = actuator.perform.bind(actuator);
    actuator.perform = async (action) => {
      await perform(action);
      if (action.type === "click" && action.selector === SUBMIT) throw new Error("Timeout 30000ms exceeded waiting for navigation");
    };
    const cfg = config({ default: "auto" });

    const step = await runNextApplication(loop(cfg, actuator).opts);

    expect(step.ran && step.result.status).toBe("needs-human");
    expect(getApplyItem(item.id, { db })).toMatchObject({ state: "parked", needsCheck: true });
    const again = loop(cfg);
    expect((await runNextApplication({ ...again.opts, now: () => "2026-03-02T12:00:00.000Z" })).ran).toBe(false);
    expect(again.openActuator).not.toHaveBeenCalled();
  });

  it("the kill switch engaged while the form is being filled stops that send", async () => {
    const key = seedGig("4000001");
    remember();
    enqueueGigForApply(key, { db, now: NOW });
    let killed = false;
    const actuator = page();
    const perform = actuator.perform.bind(actuator);
    actuator.perform = async (action) => {
      killed = true;
      return perform(action);
    };
    const live = () => (killed ? config({ default: "auto" }, { autoFire: { killSwitch: true, rules: [] } }) : config({ default: "auto" }));

    const step = await runNextApplication({ ...loop(config({ default: "auto" }), actuator).opts, config: live });

    expect(step.ran && step.result.status).toBe("filled");
    expect(actuator.performed.some((a) => a.type === "click" && a.selector === SUBMIT)).toBe(false);
    expect(listApplications({ db })).toEqual([]);
  });

  it("a short question about this company is posting-specific; a standing fact is not", () => {
    expect(isPostingQuestion("text", "Why do you want to work here?")).toBe(true);
    expect(isPostingQuestion("text", "What interests you about this role?")).toBe(true);
    expect(isPostingQuestion("textarea", "Anything else?")).toBe(true);
    expect(isPostingQuestion("text", "First Name")).toBe(false);
    expect(isPostingQuestion("text", "What are your salary expectations in USD?")).toBe(false);
    expect(isPostingQuestion("select", "Why are you leaving your current role?")).toBe(false);
  });

  it("two postings whose default topics collide keep one answer each", () => {
    const a = seedGig("7");
    const b = seedGig("8", { company: "Example Logistics" });
    const qa = raiseNeedsAnswer({ question: WHY, kind: "textarea", options: null, gigKey: a, platform: "greenhouse", scope: "posting" }, { db, now: NOW }).item;
    const qb = raiseNeedsAnswer({ question: WHY, kind: "textarea", options: null, gigKey: b, platform: "greenhouse", scope: "posting" }, { db, now: NOW }).item;
    expect(qb.id).not.toBe(qa.id);

    answerNeeded(qa.id, { answer: "For the robots." }, { db, now: NOW });
    answerNeeded(qb.id, { answer: "For the trucks." }, { db, now: NOW });

    expect(listApplicantAnswers({ db }).map((x) => [x.category, x.answer]).sort()).toEqual([
      [`posting:${a}`, "For the robots."],
      [`posting:${b}`, "For the trucks."],
    ]);
  });

  it("a posting's answer never feeds another gig's draft, and a draft edit does not rewrite it", () => {
    const a = seedGig("4000001");
    const q = raiseNeedsAnswer({ question: WHY, kind: "textarea", options: null, gigKey: a, platform: "greenhouse", scope: "posting" }, { db, now: NOW }).item;
    answerNeeded(q.id, { answer: "For the robots." }, { db, now: NOW });
    rememberAnswer({ topic: "work-authorization", question: AUTH, answer: "Yes", savedBy: "owner" }, { db, now: NOW });

    expect(listConfirmedDraftAnswers(db).map((x) => x.question)).toEqual([AUTH]);
    saveCorrectedDraftAnswer(db, WHY, "A different company entirely.");
    expect(listApplicantAnswers({ db }).filter((x) => x.category === `posting:${a}`).map((x) => x.answer)).toEqual(["For the robots."]);
  });
});

describe("drainApplyQueue", () => {
  it("stops at the platform's daily cap and leaves the rest queued", async () => {
    const keys = [seedGig("4000001"), seedGig("4000002", { company: "Example Logistics" }), seedGig("4000003", { company: "Example Freight" })];
    remember();
    for (const k of keys) enqueueGigForApply(k, { db, now: NOW });
    const cfg = config({ default: "auto" }, { apply: { rateLimits: { greenhouse: { perDay: 2 } } } } as Partial<Config>);
    const openActuator = vi.fn(() => page());

    const drained = await drainApplyQueue({ platform: "greenhouse", lane: "lane-1", config: cfg, db, now: () => NOW, openActuator, settle: { attempts: 2, delayMs: 0, sleep: async () => {} } });

    expect(drained.steps.map((s) => s.result.status)).toEqual(["submitted", "submitted"]);
    expect(drained.stopped.reason).toBe("cap-reached");
    expect(openActuator).toHaveBeenCalledTimes(2);
    expect(applyOverview(cfg, { db, now: NOW }).platforms).toMatchObject([{ platform: "greenhouse", queued: 1, done: 2, dailyCap: 2, remainingToday: 0 }]);
  });
});

describe("applyOverview", () => {
  it("shows what waits on the owner", async () => {
    const key = seedGig("4000001");
    remember(SAVED.filter((a) => a.topic !== "visa-sponsorship"));
    enqueueGigForApply(key, { db, now: NOW });
    const cfg = config({ default: "auto" });
    await runNextApplication(loop(cfg).opts);

    const overview = applyOverview(cfg, { db, now: NOW });

    expect(overview.platforms).toMatchObject([{ platform: "greenhouse", parked: 1, queued: 0 }]);
    expect(overview.needsAnswer.map((n) => n.question)).toEqual([VISA]);
    // PANT-3136: an application waiting on an answer is stuck, so it is listed with its parked row.
    expect(overview.needsHuman).toMatchObject([{ gigKey: key, reason: "needs-answer", item: { state: "parked" } }]);
    expect(overview.stuckCount).toBe(1);
    expect(overview.blocked).toEqual([]);
  });
});

describe("LinkedIn Easy Apply through the daily queue", () => {
  const platform = "linkedin-easy-apply";
  const followText = "Follow Example Robotics to stay up to date with their page.";
  const linkedInFixture = (name: string): string =>
    fs.readFileSync(path.join(path.dirname(FIXTURES), "linkedin", `${name}.html`), "utf8");

  function enqueue(id = "8000001") {
    const key = seedGig(id, { url: `https://www.linkedin.com/jobs/view/${id}`, title: `Engineer ${id}` });
    return enqueueGigForApply(key, { db, now: NOW }).item;
  }

  function fixtureRun({ initial = "posting", afterNext = "resume", afterSubmit = "confirmation",
    filename = `gigradar-${createHash("sha256").update("%PDF-1.4 invented").digest("hex").slice(0, 24)}.pdf`, uncheckWorks = true, allowed = true } = {}) {
    const contact = linkedInFixture("contact");
    const review = linkedInFixture("review").replace("alex-rivera-resume.pdf", filename);
    const actuator = createFixtureActuator({
      initial,
      checkSelectors: true,
      states: {
        posting: linkedInFixture("posting"),
        contact,
        "contact-filled": contact.replace('type="email"', 'type="email" value="alex@example.com"'),
        "contact-error": linkedInFixture("contact-error"),
        resume: linkedInFixture("resume"),
        review,
        "review-unchecked": review.replace(" checked", ""),
        confirmation: linkedInFixture("confirmation"),
        "rate-limit": linkedInFixture("rate-limit"),
        "already-applied": linkedInFixture("already-applied"),
        closed: linkedInFixture("closed"),
      },
      transition(state, action) {
        if (state === "posting" && action.selector === '[id="easy-apply"]') return "contact";
        if (state === "contact" && action.type === "type") return "contact-filled";
        if (state === "contact-filled" && action.selector === '[id="next"]') return afterNext;
        if (state === "resume" && action.selector === '[id="review"]') return "review";
        if (state === "review" && action.type === "check" && !action.checked && uncheckWorks) return "review-unchecked";
        if (state === "review-unchecked" && action.selector === '[id="submit"]') return afterSubmit;
        return undefined;
      },
    });
    const opts = {
      ...loop(config({ default: allowed ? "auto" : "manual" }), actuator).opts,
      platform,
    };
    return { actuator, opts, run: () => runNextApplication(opts) };
  }

  it("fills each step, checks the chosen resume, logs the opt-out, and submits once", async () => {
    const item = enqueue();
    const { actuator, run } = fixtureRun();
    expect(await run()).toMatchObject({
      ran: true,
      result: { status: "submitted", confirmation: "Application submitted", resumeUsed: "resume-platform" },
    });
    expect(actuator.performed.map((action) => action.type)).toEqual(["click", "type", "click", "upload", "click", "check", "click"]);
    expect(listConsents({ gigKey: item.gigKey }, { db })).toEqual([
      expect.objectContaining({ platform, consentText: followText, decision: "declined", source: "rule:linkedin-easy-apply:decline-optional-consent" }),
    ]);
  });

  it.each(["contact-error", "contact-filled"])("stops after one unsuccessful Next click (%s)", async (afterNext) => {
    enqueue();
    const { actuator, run } = fixtureRun({ afterNext });
    const reasons = ['field on step: "Email address"'];
    if (afterNext === "contact-error") reasons.push("Enter a different email address.");
    expect(await run()).toMatchObject({
      ran: true,
      result: { status: "failed", submitAttempted: false, reasons: expect.arrayContaining(reasons) },
    });
    expect(actuator.performed.filter((action) => action.selector === '[id="next"]')).toHaveLength(1);
  });

  it("does not reopen the form if Next returns to the posting", async () => {
    enqueue();
    const { actuator, run } = fixtureRun({ afterNext: "posting" });
    expect(await run()).toMatchObject({ ran: true, result: { status: "failed", submitAttempted: false } });
    expect(actuator.performed.filter((action) => action.selector === '[id="easy-apply"]')).toHaveLength(1);
  });

  it("stops on the last-used resume if it differs from the chosen one", async () => {
    enqueue();
    const { run } = fixtureRun({ filename: "last-used-resume.pdf" });
    expect(await run()).toMatchObject({
      ran: true,
      result: { status: "failed", submitAttempted: false, reasons: expect.arrayContaining([expect.stringContaining("chosen resume")]) },
    });
  });

  it("stops if Follow company remains checked and records no opt-out", async () => {
    const item = enqueue();
    const { run } = fixtureRun({ uncheckWorks: false });
    expect(await run()).toMatchObject({ ran: true, result: { status: "failed", submitAttempted: false } });
    expect(listConsents({ gigKey: item.gigKey }, { db })).toEqual([]);
  });

  it("honors the manual submit policy", async () => {
    enqueue();
    const { actuator, run } = fixtureRun({ allowed: false });
    expect(await run()).toMatchObject({ ran: true, result: { status: "blocked", submitAttempted: false } });
    expect(actuator.opened).toEqual([]);
  });

  it.each([["already-applied", "duplicate"], ["closed", "closed"]])("records %s without opening the dialog", async (initial, status) => {
    enqueue();
    const { actuator, run } = fixtureRun({ initial });
    expect(await run()).toMatchObject({ ran: true, result: { status, submitAttempted: false } });
    expect(actuator.performed).toEqual([]);
  });

  it.each(["open", "next", "submit"])("stops on a daily-limit notice at %s and holds all LinkedIn items", async (where) => {
    enqueue();
    enqueue("8000002");
    const { actuator, opts, run } = fixtureRun({
      ...(where === "open" ? { initial: "rate-limit" } : {}),
      ...(where === "next" ? { afterNext: "rate-limit" } : {}),
      ...(where === "submit" ? { afterSubmit: "rate-limit" } : {}),
    });
    const until = "2026-03-03T09:00:00.000Z";
    expect(await run()).toMatchObject({
      ran: true,
      result: { status: "rate-limited", submitAttempted: where === "submit" },
      item: { needsCheck: where === "submit" },
      deferredUntil: until,
    });
    const clicks = actuator.performed.length;
    expect(await run()).toMatchObject({ ran: false, reason: "deferred", availableAt: until });
    expect(actuator.performed).toHaveLength(clicks);
    expect(nextApplyItem({ platform, config: opts.config, now: until, lane: "lane-1" }, { db }).item).not.toBeNull();
  });
});

describe("daily scheduled apply", () => {
  it.each([
    ["manual", false, false],
    ["on-approval", false, false],
    ["on-approval", true, true],
    ["graduated", false, false],
    ["graduated", true, true],
    ["auto", false, true],
  ] as const)("honors %s with approved=%s", async (mode, approved, sends) => {
    const key = seedGig("4000001");
    if (approved) setDraftStatus(key, "approved", { db, now: NOW });
    const { item } = enqueueGigForApply(key, { db, now: NOW });
    remember();
    const cfg = config({ default: mode }, {
      autoFire: { killSwitch: false, rules: [{ sourceId: SOURCE, tier: "green", enabled: true, minApprovals: 1, dailyCap: 2 }] },
    });
    const { opts, openActuator } = loop(cfg);
    await runDailyApply({ ...opts, timezone: "UTC", config: () => cfg });

    expect(openActuator).toHaveBeenCalledTimes(sends ? 1 : 0);
    expect(getApplyItem(item.id, { db })).toMatchObject(sends
      ? { state: "done", lastStatus: "submitted" }
      : { state: "deferred", lastStatus: "blocked", notBefore: "2026-03-03T00:00:00.000Z" });
    expect(listIssues({}, { db })).toMatchObject([{
      title: "Daily apply queue summary",
      context: { submitted: Number(sends), needsAnswer: 0, needsHuman: 0, deferred: Number(!sends) },
    }]);
  });

  it("stops with the kill switch on at startup or engaged during filling", async () => {
    const key = seedGig("4000001");
    enqueueGigForApply(key, { db, now: NOW });
    remember();
    const cfg = config({ default: "auto" }, { autoFire: { killSwitch: true, rules: [] } });
    const { opts, actuator, openActuator } = loop(cfg);
    await runDailyApply({ ...opts, timezone: "UTC", config: () => cfg });
    expect(openActuator).not.toHaveBeenCalled();
    expect(listApplyAttempts({}, { db })).toEqual([]);
    expect(listIssues({}, { db })[0]?.context).toMatchObject({ stopped: "kill-switch", deferred: 1 });

    cfg.autoFire!.killSwitch = false;
    await runDailyApply({
      ...opts,
      timezone: "UTC",
      now: () => "2026-03-03T09:00:00.000Z",
      config: () => cfg,
      openActuator: () => {
        cfg.autoFire!.killSwitch = true;
        return actuator;
      },
    });
    expect(actuator.performed.some((action) => action.type === "click" && action.selector === SUBMIT)).toBe(false);
    expect(listApplications({ db })).toEqual([]);
    expect(listIssues({}, { db })[0]?.context).toMatchObject({ stopped: "kill-switch", deferred: 1 });
  });

  it("a daily run the policy refuses never repeats the popup of an earlier stop (PANT-4782)", async () => {
    const key = seedGig("4000001");
    const { item } = enqueueGigForApply(key, { db, now: NOW });
    const stopped = "2026-03-02T08:00:00.000Z";
    reportBrowserApply({ reportId: "r1", gigKey: key, platform: item.platform, observedAt: stopped, status: "blocked", reason: "captcha" } as Parameters<typeof reportBrowserApply>[0], { now: stopped });
    const cfg = config({ default: "manual" });
    const { opts } = loop(cfg);
    const told = () => listNotificationEvents({ db }).filter((e) => e.kind === "needs-answer").map((e) => e.createdAt);
    expect(told()).toEqual([stopped]);
    await runDailyApply({ ...opts, timezone: "UTC", config: () => cfg, now: () => "2026-03-02T09:00:00.000Z" });
    sweepStuck("2026-03-02T09:05:00.000Z", { db });
    expect(told()).toEqual([stopped]);
    expect(listApplyAttempts({}, { db }).filter((a) => a.status === "blocked").length).toBeGreaterThan(0);
  });

  it("honors queue order and the rolling cap across local dates, with one run per local day", async () => {
    const first = seedGig("4000001", { company: "First Example" });
    const second = seedGig("4000002", { company: "Second Example" });
    enqueueGigForApply(second, { db, now: NOW });
    enqueueGigForApply(first, { db, now: "2026-03-02T08:00:00.000Z" });
    remember();
    const cfg = config({ default: "auto" }, { apply: { rateLimits: { greenhouse: { perDay: 1 } } } });
    const { opts } = loop(cfg);
    const openActuator = vi.fn(() => page());
    const run = (at: string) => runDailyApply({
      ...opts, timezone: "America/Los_Angeles", config: () => cfg, now: () => at, openActuator,
    });
    await run("2026-03-02T23:59:00.000Z");
    await run("2026-03-03T01:00:00.000Z"); // Same local date after UTC midnight.
    expect(listIssues({}, { db })).toHaveLength(1);
    expect(listApplications({ db }).map(({ gigKey }) => gigKey)).toEqual([first]);

    await run("2026-03-03T08:00:00.000Z"); // Next local date, still inside the rolling cap.
    expect(listIssues({}, { db })).toHaveLength(2);
    expect(openActuator).toHaveBeenCalledTimes(1);

    await run("2026-03-04T23:59:00.000Z");
    expect(openActuator).toHaveBeenCalledTimes(2);
    expect(listApplications({ db }).map(({ gigKey }) => gigKey)).toEqual([second, first]);
  });

  it("reports outcomes across platforms in one daily notification", async () => {
    const submit = seedGig("4000001", { company: "Submit Example" });
    const missing = seedGig("4000002", { company: "Answer Example" });
    const human = seedGig("4000003", { company: "Human Example" });
    const deferred = seedGig("4000004", { company: "Deferred Example" });
    enqueueGigForApply(submit, { db, now: NOW });
    enqueueGigForApply(deferred, { db, now: NOW });
    enqueueGigForApply(missing, { db, now: NOW, platform: "example-answers" });
    enqueueGigForApply(human, { db, now: NOW, platform: "example-review" });
    remember();
    const cfg = config({ default: "auto" }, { apply: { rateLimits: { greenhouse: { perDay: 1 } } } });
    const { opts } = loop(cfg);
    await runDailyApply({
      ...opts,
      timezone: "UTC",
      config: () => cfg,
      openActuator: ({ gigKey }) => {
        if (gigKey === missing) {
          const html = fixture("application-form").replace(VISA, "Do you hold a municipal electrician license?");
          return createFixtureActuator({ states: { form: html }, initial: "form" });
        }
        return gigKey === human ? page("confirmation", "code") : page();
      },
    });
    const summary = listIssues({}, { db }).filter(({ title }) => title === "Daily apply queue summary");
    expect(summary).toHaveLength(1);
    expect(summary[0]?.context).toMatchObject({ submitted: 1, needsAnswer: 1, needsHuman: 1, deferred: 1 });
  });

  it("runs at the configured local time and catches a time skipped by daylight saving", async () => {
    const cfg = config({ default: "manual" }, { apply: { dailyDrainTime: "02:15" } });
    cfg.profile.timezone = "America/Los_Angeles";
    const runDailyApplyFn = vi.fn(async () => {});
    let instant = Date.parse("2026-03-08T09:59:00Z"); // 01:59 PST
    const handle = startScheduler({ loadConfigFn: () => cfg, runDailyApplyFn, now: () => instant });
    try {
      const job = handle.getDailyApplyJob()!;
      await job.trigger();
      expect(runDailyApplyFn).not.toHaveBeenCalled();
      instant = Date.parse("2026-03-08T10:00:00Z"); // 03:00 PDT
      await job.trigger();
      await job.trigger();
      expect(runDailyApplyFn).toHaveBeenCalledTimes(1);
      expect(runDailyApplyFn).toHaveBeenCalledWith(expect.objectContaining({ timezone: cfg.profile.timezone }));
      expect(handle.getJob()).toBeUndefined();
    } finally {
      handle.stop();
    }
    expect(handle.getDailyApplyJob()?.isStopped()).toBe(true);
  });
});

describe("an application that stops on a challenge (PANT-1867)", () => {
  const RECAPTCHA = '<div style="visibility: visible"><iframe title="recaptcha challenge expires in two minutes" src="https://www.google.com/recaptcha/enterprise/bframe?k=fixture"></iframe></div>';

  /** The Greenhouse form with a reCAPTCHA challenge over it from the moment it opens. */
  function challengedPage() {
    return createFixtureActuator({
      states: { challenge: fixture("application-form").replace("</body>", `${RECAPTCHA}</body>`) },
      initial: "challenge",
      transition: (_state, action) => {
        throw new Error(`the engine acted on a challenge page: ${action.type} ${action.selector}`);
      },
    });
  }

  async function stopOnChallenge(extra: { handOff?: (...args: unknown[]) => boolean } = {}) {
    const key = seedGig("4000001");
    remember();
    const { item } = enqueueGigForApply(key, { db, now: NOW });
    const actuator = challengedPage();
    const { opts } = loop(config({ default: "auto" }), actuator);
    const step = await runNextApplication({ ...opts, ...extra });
    return { key, item, actuator, step };
  }

  it("parks the item (not failed) and raises an issue that points the co-pilot at it", async () => {
    const { key, item, actuator, step } = await stopOnChallenge();

    expect(step.ran && step.result).toMatchObject({ status: "needs-human", submitAttempted: false, humanVerification: { kind: "recaptcha" } });
    expect(actuator.performed).toEqual([]);
    expect(getApplyItem(item.id, { db })).toMatchObject({ state: "parked", lastStatus: "needs-human", needsCheck: false });
    expect(listApplications({ db })).toEqual([]);

    const issues = listIssues({ open: true }, { db }).filter((i) => i.title === HUMAN_VERIFICATION_ISSUE_TITLE);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      severity: "warning",
      source: `apply:${key}`,
      context: { applyQueueId: item.id, gigKey: key, blockedUrl: item.url, challengeKind: "recaptcha" },
    });
    expect(issues[0]?.message).toMatch(/reCAPTCHA/);
    expect(issues[0]?.message).toMatch(/never answers one itself/);
    // The generic "needs you" issue is not raised as well.
    expect(listIssues({ open: true }, { db }).map((i) => i.title)).not.toContain("Application needs you");
  });

  it("is not opened again while it is parked", async () => {
    await stopOnChallenge();
    const again = loop(config({ default: "auto" }));
    const step = await runNextApplication(again.opts);
    expect(step.ran).toBe(false);
    expect(again.openActuator).not.toHaveBeenCalled();
  });

  it("passes the live page to the hand-off and leaves it open when the hand-off takes it", async () => {
    const handOff = vi.fn((..._args: unknown[]) => true);
    const { item, actuator } = await stopOnChallenge({ handOff });

    expect(handOff).toHaveBeenCalledTimes(1);
    expect(handOff.mock.calls[0]?.[0]).toMatchObject({ id: item.id, gigKey: item.gigKey });
    expect(handOff.mock.calls[0]?.[1]).toEqual({ kind: "recaptcha" });
    expect(handOff.mock.calls[0]?.[2]).toBe(actuator);
    expect(actuator.closed).toBe(0);
  });

  it("resumes when the person is done: the item goes back in the queue and runs again", async () => {
    const { item } = await stopOnChallenge();

    const resumed = resumeAfterHumanVerification(item.id, { db, now: NOW });

    expect(resumed.resumed).toBe(true);
    expect(getApplyItem(item.id, { db })).toMatchObject({ state: "queued" });
    // The challenge is gone now: the next run fills and submits it.
    const next = loop(config({ default: "auto" }), page());
    const step = await runNextApplication(next.opts);
    expect(step.ran && step.result.status).toBe("submitted");
    expect(getApplyItem(item.id, { db })).toMatchObject({ state: "done", lastStatus: "submitted" });
  });

  it("does not resume an item whose submit was already clicked: it may have been sent", async () => {
    const key = seedGig("4000001");
    remember();
    const { item } = enqueueGigForApply(key, { db, now: NOW });
    const step = await runNextApplication(loop(config({ default: "auto" }), page("code")).opts);
    expect(step.ran && step.result).toMatchObject({ status: "needs-human", submitAttempted: true, humanVerification: { kind: "security-code" } });
    const issue = listIssues({ open: true }, { db }).find((i) => i.title === HUMAN_VERIFICATION_ISSUE_TITLE);
    expect(issue?.message).toMatch(/after the form was submitted/);

    const resumed = resumeAfterHumanVerification(item.id, { db, now: NOW });

    expect(resumed).toMatchObject({ resumed: false, reason: expect.stringMatching(/may already have been sent/) });
    expect(getApplyItem(item.id, { db })).toMatchObject({ state: "parked", needsCheck: true });
  });

  it("does not resume an item that is not waiting on a person", async () => {
    const key = seedGig("4000001");
    const { item } = enqueueGigForApply(key, { db, now: NOW });
    expect(resumeAfterHumanVerification(item.id, { db, now: NOW })).toMatchObject({ resumed: false, reason: expect.stringMatching(/not waiting on a person/) });
    expect(() => resumeAfterHumanVerification(999_999, { db })).toThrow(/no item with id 999999/);
  });
});
