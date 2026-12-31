// Starts the built dashboard with made-up data, for measuring every page with
// Ariadne (docs/ariadne/pages.json). Build first: `npm run build`. Then:
//
//   node --experimental-sqlite --import tsx docs/ariadne/tools/serve.mjs SAMPLE PORT
//
// SAMPLE is one of:
//   full        something on every page: gigs of each tier, drafts, a queue, a
//               pipeline, people, engagements, open issues, a career profile
//   empty       a new install: no settings and no data
//   radar, editorial, terminal, signal-desk
//               the same data as "full" in that theme ("full" has the default theme)
//
// The rows are written with the app's own store functions, as in
// tests/e2e/global-setup.ts, into one temp folder. Ids that end up in a URL
// are the same on every run. SIGTERM stops the app and removes the folder.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SAMPLES = ["full", "empty", "radar", "editorial", "terminal", "signal-desk"];
const [sample, portArg] = process.argv.slice(2);
const port = Number(portArg);
if (!SAMPLES.includes(sample) || !Number.isInteger(port) || port <= 0) {
  console.error(`usage: serve.mjs ${SAMPLES.join("|")} PORT`);
  process.exit(2);
}

// Nothing from the caller's environment reaches the app: no key, no token, no service address.
const root = fileURLToPath(new URL("../../../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "gigradar-pages-"));
const remove = () => rmSync(dir, { recursive: true, force: true });
process.on("exit", remove);
let app;
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => (app ? app.kill("SIGTERM") : process.exit(0)));
const { PATH } = process.env;
for (const name of Object.keys(process.env)) delete process.env[name];
Object.assign(process.env, {
  PATH,
  HOME: dir,
  XDG_DATA_HOME: dir,
  XDG_CONFIG_HOME: join(dir, "config"),
  GIGRADAR_DB_PATH: join(dir, "gigradar", "gigs.db"),
  GIGRADAR_DISABLE_NOTIFICATIONS: "1",
  GIGRADAR_DISABLE_RESEARCH_FETCH: "1",
  NEXT_TELEMETRY_DISABLED: "1",
  NODE_ENV: "production",
  // Whatever still wants to go out finds nothing listening.
  HTTP_PROXY: "http://127.0.0.1:9",
  HTTPS_PROXY: "http://127.0.0.1:9",
});

if (sample !== "empty") await seed(sample === "full" ? undefined : sample);

const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
app = spawn(
  process.execPath,
  ["--experimental-sqlite", "--require", "./tests/sqlite.cjs", next, "start", "-H", "127.0.0.1", "-p", String(port)],
  { cwd: root, stdio: "inherit" },
);
app.on("exit", (code) => process.exit(code ?? 0));

async function seed(uiTheme) {
  const lib = (path) => import(`../../../src/lib/${path}.ts`);
  const { saveConfig } = await lib("config/save");
  const store = await lib("store/index");
  const gig = (n) => `braintrust:e2e-${n}`;
  const DAY = 86_400_000;
  const at = (days) => new Date(Date.now() + days * DAY).toISOString();

  const saved = saveConfig({
    ...(uiTheme && { uiTheme }),
    profile: { name: "Alex Example", roles: ["Fractional CTO"], skills: ["TypeScript", "Postgres"], timezone: "America/Chicago" },
    groups: [
      {
        id: "g1",
        label: "Fractional CTO",
        needs: {
          engagementProfiles: [
            { id: "p1", label: "Hourly", types: ["contract"], minRate: 150, highRate: 250, maxHours: 20, maxHoursAtHighRate: 40, rateUnit: "hour" },
          ],
          freshStageOnly: false,
          remoteOnly: true,
        },
        roleArea: { coreTitles: ["fractional cto"], keywords: [], redKeywords: [] },
      },
    ],
    sources: [{ id: "braintrust", enabled: true }],
    careerGrowth: { archetypes: [{ name: "Head of Platform", requirements: [{ name: "Kubernetes", weight: 3 }, { name: "TypeScript" }, { name: "Team leadership" }] }] },
    applyProfile: {
      email: "alex@example.com",
      resumes: ["Leadership", "AI Engineering"].map((label, index) => ({
        id: `resume-${index}`, label, path: `/fixture/resume-${index}.enc`, uploadedAt: "2026-11-01",
      })),
    },
  });
  if (!saved.ok) throw new Error(`settings were refused: ${saved.error}`);

  const listing = (n, company, tier, more = {}) => ({
    sourceId: "braintrust", externalId: `e2e-${n}`, title: `Fractional CTO at ${company}`, company, url: `https://example.com/jobs/${n}`, tier, ...more,
  });
  store.recordScan([
    {
      sourceId: "braintrust",
      gigs: [
        listing(1, "Acme Robotics", "green"),
        listing(2, "Northwind Labs", "yellow", {
          rate: { min: 97000, max: 115000, unit: "year" },
          compAnomaly: {
            status: "unit-corrected", source: "llm", triggers: ["hourly-over-1000"],
            originalRate: { min: 97000, max: 115000, unit: "hour" }, correctedRate: { min: 97000, max: 115000, unit: "year" },
            checkedAt: at(0), reason: "Annual salary",
          },
        }),
        listing(3, "Initech", "yellow", { rate: { min: 26, unit: "hour" }, remote: false }),
        listing(4, "Globex", "yellow", { rate: { min: 200, unit: "hour" }, contractToHire: true }),
        listing(5, "Umbrella Health", "green"),
        listing(6, "Hooli", "green"),
        ...Array.from({ length: 12 }, (_, i) => listing(i + 10, `Sample Company ${i + 1}`, i % 3 ? "yellow" : "green")),
      ],
    },
  ]);
  store.recordApplication({ gigKey: gig(5), channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(-20) });
  store.recordApplication({ gigKey: gig(6), channel: "manual", resumeUsed: "Leadership", answersUsed: null, confirmation: "Received", submittedAt: at(-3) });

  store.saveDraft(gig(1), { coverText: "Hello. I have led two platform teams and would like to help with yours.", answers: {}, resumeId: "resume-0" });
  store.saveDraft(gig(4), { coverText: "Hello. This is a sample cover letter.", answers: {}, resumeId: "resume-1" });
  store.setDraftStatus(gig(4), "approved");
  const queue = (n, platform, company) =>
    store.enqueueApplication({ gigKey: gig(n), platform, url: `https://example.com/jobs/${n}`, company, role: `Fractional CTO at ${company}` }).item;
  const acme = queue(1, "linkedin-easy-apply", "Acme Robotics");
  queue(2, "direct", "Northwind Labs");
  const { saveCoverLetterSettings } = await lib("store/cover-letters");
  saveCoverLetterSettings(acme.id, { override: null, form: "optional upload", recipient: "", interested: false });

  // People, the inbox and one reply to look over.
  const { upsertPerson, recordInteraction, setRelationshipContext } = await lib("store/people");
  const { recordPlatformInboxSweep, listUnifiedInbox } = await lib("store/unified-inbox");
  const { saveInboxDraft } = await lib("store/inbox-actions");
  const person = upsertPerson({
    name: "Robin Example", role: "Recruiter", company: { name: "Umbrella Health", kind: "company" },
    handles: [{ channel: "email", handle: "robin@example.com" }], applications: [{ gigKey: gig(5), relation: "recruiter" }],
  });
  setRelationshipContext(person.id, { connectionDegree: 1, howKnown: "Met at a sample meetup", warmthTier: "warm" });
  recordInteraction({ personId: person.id, gigKey: gig(5), kind: "call-note", occurredAt: at(-10), summary: "Talked about the role and the team.", source: "manual" });
  const thread = (id, subject, more = {}) => ({
    source: "braintrust", accountId: "sample", externalThreadId: id, sender: "Robin", subject, category: "direct-message", urgency: "normal",
    unread: true, gigKey: gig(5), applicationId: gig(5), personId: String(person.id), deepLink: "https://usebraintrust.com/messages/1",
    messages: [{ sender: "Robin", direction: "inbound", sentAt: at(-2), externalMessageId: `${id}-1`, excerpt: "Are you free for a call next week?" }],
    ...more,
  });
  recordPlatformInboxSweep({
    platformId: "braintrust", accountId: "sample",
    result: { authState: "ok", invites: [], threads: [thread("t1", "Availability", { urgency: "high" }), thread("t2", "A question about your rate", { unread: false })] },
  });
  recordPlatformInboxSweep({
    platformId: "linkedin", accountId: "sample",
    result: {
      authState: "ok", threads: [],
      invites: [{ externalInviteId: "invite-1", title: "Review project", receivedAt: at(-1), deepLink: "https://www.linkedin.com/messaging/thread/sample" }],
    },
  });
  const [invite] = listUnifiedInbox({ source: "linkedin" });
  saveInboxDraft(invite.id, "Thanks for the invitation. I would like to hear more.");

  // The interview pipeline.
  const { insertInterviewRound, saveRoundPrep } = await lib("store/interview-rounds");
  const { saveInterviewPrep } = await lib("store/prep");
  const round = (more) => insertInterviewRound(gig(5), { source: "manual", timeZone: "America/Chicago", people: [{ name: "Robin Example", role: "Recruiter" }], link: "https://meet.example.com/abc", notes: null, outcome: null, ...more });
  round({ type: "recruiter", startsAt: at(-12), endsAt: at(-12 + 1 / 48), outcome: "advanced", notes: "Asked about team size." });
  const second = round({ type: "technical", startsAt: at(3), endsAt: at(3 + 1 / 24) });
  saveRoundPrep(second.id, {
    topFixes: ["Give one number for each result"], verifiedGaps: ["Kubernetes"], practiceTopics: ["System design"], focus: "System design and team habits",
    likelyQuestions: ["How do you split a large service?"], talkingPoints: ["The move to one shared platform"],
    followUps: ["What did the move cost?"], questionsToAsk: ["What does the first month look like?"],
    carriedForward: [{ roundId: 1, type: "recruiter", startsAt: at(-12), timeZone: "America/Chicago", outcome: "advanced", notes: "Asked about team size.", questions: [{ question: "How large was your team?", answer: "Eight people." }] }],
  });
  saveInterviewPrep(gig(5), {
    score: 82, rationale: "Strong match on leadership, less on health care.", topStrengths: ["Led two platform teams"], keyGaps: ["No health care project yet"],
    recommendation: "Lead with the platform work.", predictedQuestions: ["Why health care?"], starlaStories: ["The shared platform: from five builds to one."],
    atsScore: { keywordOverlapScore: 71, matchedKeywords: ["TypeScript"], missingKeywords: ["HIPAA"], resumeTweaks: ["Name the team size"], parseabilityIssues: ["Two columns on page one"], resumeChecked: true },
    resumeSuggestion: { bestResumeId: "resume-0", rankings: [{ resumeId: "resume-0", label: "Leadership", fitScore: 84, reasoning: "Shows the team work first." }, { resumeId: "resume-1", label: "AI Engineering", fitScore: 60, reasoning: "Too narrow for this role." }] },
  });

  // Client work.
  const work = await lib("store/engagements");
  work.upsertEngagement({ id: "eng-1", clientName: "Sample Client", status: "active", billingCadence: "monthly", billingDay: 1, monthlyFeeCents: 500_000, monthlyHoursCap: 20 });
  work.upsertEngagement({ id: "eng-2", clientName: "Second Client", status: "paused", billingCadence: "hourly", monthlyFeeCents: 0 });
  const contract = (id, kind, status, title) => work.createContract({ id, engagementId: "eng-1", kind, status, title, monthlyFeeCents: 500_000, monthlyHoursCap: 20, effectiveDate: "2026-10-01" });
  contract("ctr-1", "msa", "signed", "Master agreement");
  contract("ctr-2", "sow", "sent", "Statement of work");
  contract("ctr-3", "change_order", "draft", "Extra reporting");
  ["pending", "in_progress", "completed", "waived", "overdue"].forEach((status, i) =>
    work.createContractObligation({ id: `obl-${i}`, contractId: "ctr-1", kind: ["review", "testimonial", "case_study", "logo_rights", "milestone"][i], description: `Sample item ${i + 1}`, dueDate: at(i * 7 - 14).slice(0, 10), status }));
  const month = at(0).slice(0, 7);
  [["feature", 9, "included"], ["bugfix", 8, "included"], ["advisory", 5, "overage"], ["other", 2, "change_order"]].forEach(([category, hours, billableMode], i) =>
    work.logTimeEntry({ id: `tim-${i}`, engagementId: "eng-1", periodYm: month, hours, category, billableMode, summary: `Sample ${category} work` }));
  ["draft", "sent", "viewed", "paid", "overdue", "void"].forEach((status, i) =>
    work.upsertInvoice({ id: `inv-${i}`, engagementId: "eng-1", contractId: "ctr-1", invoiceNumber: `INV-${i + 1}`, periodYm: `2026-0${i + 4}`, amountCents: 500_000, status, dueAt: at(i - 3), driftFlags: [] }));

  // Everything else that has a page.
  const { saveApplicantAnswer } = await lib("store/answers");
  saveApplicantAnswer({ topic: "work-authorization", question: "Are you authorized to work in the US?", answer: "Yes.", category: "eligibility", savedBy: "owner" });
  saveApplicantAnswer({ topic: "notice", question: "How soon can you start?", answer: "In two weeks.", savedBy: "agent" });
  const { saveAvenue } = await lib("store/avenues");
  saveAvenue({ kind: "meetup", title: "Sample meetup", stage: "confirmed", date: at(6).slice(0, 10), time: "18:00", venue: "Example Hall", contact: "Robin Example", notes: "Bring a question." });
  saveAvenue({ kind: "workshop", title: "Sample workshop", stage: "planned", date: at(20).slice(0, 10) });
  const { addContent } = await lib("store/content");
  addContent({ title: "How I plan a platform", kind: "writing", source: "manual", text: "A short sample article about planning a platform.", tags: ["platform"], date: "2026-11-02" });
  addContent({ title: "Short bio", kind: "bio", source: "manual:bio", text: "Alex Example leads small platform teams.", tags: [], date: "2026-11-01" });
  const meet = await lib("store/in-person");
  const event = (title, days, more = {}) => meet.addInPersonEvent({ title, startsAt: at(days), timeZone: "America/Chicago", venue: "Example Hall", sourceRef: `sample:${title}`, platform: "manual", ...more }).event;
  const past = event("Founders breakfast", -4);
  const soon = event("Platform engineering night", 5, { url: "https://events.example.com/platform-night" });
  event("Example career fair", 12, { kind: "career-fair" });
  meet.setInPersonStage(soon.id, "going");
  meet.recordPeopleMet(past.id, [{ name: "Sam Sample", note: "Runs a small studio.", promised: "Send the platform article" }], { followUpAt: at(1) });
  meet.saveNetworkingGroup({ name: "Sample founders group", url: "https://groups.example.com/founders", schedule: "First Tuesday" });
  const { persistIssue } = await lib("notify/issues");
  for (const [severity, title] of [["error", "A source could not be read"], ["warning", "A sign-in is about to end"], ["warning", "A new version is out"]])
    persistIssue({ severity, source: "sample", title, message: "This is a made-up message." });

  // The career profile, its interview and what is waiting for a decision.
  const evidence = (passage) => [{ source: "resume.md", passage, offset: 0 }];
  const node = (kind, name, children = [], dates = []) => ({ kind, name, evidence: evidence(`${name} in the sample resume`), children, dates });
  const years = (start, end) => ({ start, end, evidence: evidence(`${start} to ${end}`) });
  mkdirSync(join(dir, "gigradar", "profile"), { recursive: true });
  writeFileSync(join(dir, "gigradar", "profile", "tree.json"), JSON.stringify({
    tree: {
      people: [node("person", "Alex Example")],
      employers: [node("employer", "Northwind Labs", [node("role", "Head of Platform", [node("project", "Shared platform", [node("skill", "TypeScript")])], [years("2021", "2024"), years("2020", "2024")])], [years("2020", "2024")])],
      other: [node("skill", "Postgres")],
    },
    failures: [{ source: "old-notes.pdf", stage: "read", reason: "The file is empty" }],
  }));
  const { upsertEpisode, stageConsolidationProposal } = await lib("store/episodes");
  const { episode } = upsertEpisode({
    source: "manual", externalId: "call-1", occurredAt: at(-9), title: "Call with Umbrella Health", participants: [{ name: "Robin Example" }],
    body: "Robin asked how we moved five builds to one shared platform.", metadata: { transcript: true, durationSeconds: 1800 },
  });
  const from = { episodeId: episode.id, source: "manual", externalId: "call-1", occurredAt: at(-9), title: "Call with Umbrella Health", passage: "we moved five builds to one shared platform", filePath: null, extractor: "rules" };
  const stage = (kind, label, payload) => stageConsolidationProposal({ episodeId: episode.id, kind, dedupeKey: label, label, payload: { kind, ...payload }, provenance: from });
  stage("story", "One shared platform", { title: "One shared platform", text: "Five builds became one.", tags: ["platform"], date: "2026-11-03" });
  stage("person", "Robin Example", { name: "Robin Example", role: "Recruiter", company: "Umbrella Health" });
  stage("graph_node", "Shared platform", { nodeKind: "project", name: "Shared platform", summary: "One build for five teams" });
  const graph = await lib("store/career-graph");
  const project = graph.upsertCareerNode({ kind: "project", name: "Shared platform", summary: "One build for five teams" });
  graph.upsertCareerNode({ kind: "skill", name: "TypeScript", fluencyTier: "architect", lastPracticedAt: "2026-11" });
  graph.upsertCareerNode({ kind: "skill", name: "Kubernetes", fluencyTier: "exposure", lastPracticedAt: "2020-01" });
  const { createInterviewSession } = await lib("store/career-interviews");
  createInterviewSession({ topic: "Shared platform", focusNodeIds: [project.id], origin: "owner" });

  // Two runs of the apply checks, one with a failing check.
  const { runApplyEvals } = await lib("evals/apply-quality/run");
  const [report] = await runApplyEvals({});
  store.recordApplyEvalRun({ ...report, ranAt: at(-1) });
  const failing = structuredClone(report);
  const [first] = failing.results;
  first.pass = first.checks[0].pass = false;
  first.checks[0].problems = ["A sample problem: one answer has no source"];
  const total = failing.checkTotals[first.checks[0].check];
  total.passed = Math.min(total.passed, total.total - 1);
  store.recordApplyEvalRun({ ...failing, ranAt: at(0), fixturesPassed: failing.fixturesTotal - 1, score: 1 - 1 / failing.fixturesTotal });
  store.closeDb();
}
