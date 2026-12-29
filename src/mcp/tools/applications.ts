import { platformBrief } from "../../lib/daily/platform-brief.js";
import { sessionAlerts } from "../../lib/store/session-health.js";
import { DUE_PAGE_DEFAULT_LIMIT, listApplicationDue, pageApplicationDue } from "../../lib/store/application-due.js";
import { ApplicationDueConfigSchema } from "../../lib/config/schema.js";
import { readDailyConfig } from "../../lib/daily/settings.js";
import { RECORDABLE_STAGES, recordApplicationStage } from "../../lib/store/application-stage-record.js";
import { readRawConfig } from "../../lib/config/save.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ConfigObjectSchema } from "../../lib/config/schema.js";
import { applyTally } from "../../lib/store/apply-attempts.js";
import { listApplicationCohorts } from "../../lib/store/application-cohorts.js";
import { APPLICATION_STAGES } from "../../lib/store/application-stages.js";
import { APPROACHES, backfillApplicationApproach, setApplicationApproach } from "../../lib/analytics/approach.js";
import { backfillApplicationTags, gigForApplicationUrls, reconcileApplicationLedger, recordApplication } from "../../lib/store/applications.js";
import { buildApplicationSnapshot, getApplicationSnapshot, missingFromSnapshot, POSTING_TEXT_LIMIT, resolveResumeEvidence, type PayAsk, type ApplicationSnapshot, type SnapshotGap } from "../../lib/store/application-snapshot.js";
import { getGig } from "../../lib/store/gigs.js";
import { configuredSourceHosts } from "../../lib/sources/source-for-url.js";
import type { ApplyProfileConfig } from "../../lib/types.js";
import { linkJobUrls, unlinkJobUrls } from "../../lib/store/job-links.js";
import { readDailyBrief, readDailyBriefs } from "../../lib/daily/index.js";
import { ownerTimeZone, READ_ONLY, runTool, submittedAtSchema, WRITE_IDEMPOTENT } from "../tool-kit.js";
import { assessFromSavedConfig } from "./assess-option.js";

const coverLetterUsed = z.union([z.string().trim().min(1).max(200), z.literal(false)])
  .nullable().optional().describe("Identifier of the cover letter actually sent. Use false for no letter, or omit if unknown.");
const discoveryBoard = z.string().trim().min(1).max(100).optional()
  .describe("The board the job was found on, a platform id such as linkedin or wellfound. Omit to derive it from the channel and URLs.");
const applyPlatforms = z.array(z.string().trim().min(1).max(100)).min(1).max(10).optional()
  .describe("Where it was sent, entry hop first, as apply-platform ids such as greenhouse or linkedin-easy-apply. Omit to derive it from the channel and URLs.");
function platformAliases() {
  // Like ownerTimeZone(), optional config must never prevent recording.
  try {
    return ConfigObjectSchema.shape.platformAliases.safeParse(readRawConfig().platformAliases).data;
  } catch {
    return undefined;
  }
}

const answerSetUsed = z.string().trim().min(1).max(200).nullable().optional()
  .describe("Identifier of the answer set actually used. Supply a label without any answer text.");

/** The stored resumes, or none when config.json cannot be read: the record is kept without a hash. */
function applyProfile() {
  try {
    return readRawConfig().applyProfile as Pick<ApplyProfileConfig, "resumes"> | undefined;
  } catch {
    return undefined;
  }
}

const payAskedValue = z.union([
  z.object({ amount: z.number().positive(), unit: z.enum(["hour", "month", "year"]) }),
  z.literal("not-asked"),
]);
// Both take any value (`z.unknown()`), so one that cannot be stored is left out and named instead of refusing the record.
const postingText = z.union([z.string(), z.unknown()]).optional()
  .describe(`The posting's text as you have it open. Used when the stored gig has none. Text over ${POSTING_TEXT_LIMIT} characters is cut.`);
const payAsked = z.union([payAskedValue, z.unknown()]).optional().describe("The pay you asked for on this application, or \"not-asked\" when the form never asked. Omit when unknown; never invent a figure.");

const GAP_ARGUMENTS: Record<SnapshotGap, string> = {
  resume: "resume (resumeUsed)",
  ask: "ask (payAsked, or \"not-asked\")",
  posting: "posting (postingText)",
};

/** What a live record's snapshot still lacks (#689), as names only: no posting text and no figures. */
function snapshotReport(snapshot: ApplicationSnapshot | null, live: boolean): { missing: (SnapshotGap | "snapshot")[]; snapshotNote: string } {
  const missing = snapshot ? missingFromSnapshot(snapshot) : ["snapshot" as const];
  if (!live) return { missing, snapshotNote: "Not recorded as a live send, so no snapshot was kept or changed. Pass liveSend: true if you just sent it." };
  if (!snapshot) return { missing, snapshotNote: "This application was already on record without a snapshot and was sent more than 24 hours ago, so none is made now." };
  return {
    missing,
    snapshotNote: missing.length === 0
      ? "The snapshot has the resume, the ask and the posting."
      : `Recorded, but the snapshot is still missing: ${missingFromSnapshot(snapshot).map((gap) => GAP_ARGUMENTS[gap]).join(", ")}. Call again with what you know.`,
  };
}

/**
 * The configured sources' hosts, or none when config.json cannot be read: a
 * new gig then falls back to the `import` source, and the application is
 * still recorded (#501, CLAUDE.md).
 */
function readSourceHosts() {
  try {
    return configuredSourceHosts(readRawConfig());
  } catch {
    return [];
  }
}

export function registerApplicationTools(server: McpServer): void {
  server.registerTool("backfill_application_tags", {
    title: "Backfill application tags",
    description: "Preview missing discovery and apply tags in the local ledger. Show the dry-run counts by provenance to the owner before passing dryRun=false. Only NULL fields are filled. Recorded rows are skipped.",
    inputSchema: { dryRun: z.boolean().default(true) },
    annotations: WRITE_IDEMPOTENT,
  }, ({ dryRun }) => runTool(() => backfillApplicationTags({ dryRun }, { platformAliases: platformAliases() })));

  server.registerTool("backfill_application_approach", {
    title: "Backfill application approach",
    description: "Preview how each application was approached: direct_outreach, platform_apply, referral or inbound, read from a referrer linked to the gig, the first message on it (inbound before the application, or one the owner sent within 3 days of it), words in the channel label, else platform_apply. Pass channelMap to say what the owner's own channel labels mean (exact label, case-insensitive). Show the dry-run counts by approach and provenance to the owner before passing dryRun=false. Rows set with set_application_approach are never changed; backfilled rows are recomputed on each run.",
    inputSchema: {
      dryRun: z.boolean().default(true),
      channelMap: z.record(z.string().trim().min(1).max(200), z.enum(APPROACHES)).optional()
        .describe("Channel label -> approach, for labels the rules cannot read, e.g. {\"ateam-direct\": \"direct_outreach\"}."),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ dryRun, channelMap }) => runTool(() => backfillApplicationApproach({ dryRun, channelMap })));

  server.registerTool("set_application_approach", {
    title: "Set an application's approach",
    description: "Record how one application was approached, in the owner's words. Wins over backfill_application_approach, which never changes it afterwards.",
    inputSchema: { gigKey: z.string().trim().min(1), approach: z.enum(APPROACHES) },
    annotations: WRITE_IDEMPOTENT,
  }, ({ gigKey, approach }) => runTool(() => setApplicationApproach(gigKey, approach)));

  server.registerTool("list_application_due", {
    title: "List application deadlines and follow-ups",
    description: "Read one page of the local time-ordered due list, including pre-start assessment briefings with the take/decline/ask verdict under the owner's assessment policy (and the drafted reply to a declined invite), deadlines, replies needed and networking follow-ups. An assessment invite read from mail is linked to its application by sender domain, company and role; one linked to none carries its `sender` and `subject`. Expired assessments (deadline passed, or undated and older than applicationDue.assessmentExpireAfterDays) and `waiting` rows (applications awaiting a response) are left out unless asked for; `omitted` counts them. Pass `nextCursor` back as `cursor` for the next page.",
    inputSchema: {
      limit: z.number().int().min(1).max(100).optional().describe(`Rows per page. Default ${DUE_PAGE_DEFAULT_LIMIT}; a page is cut short to stay readable.`),
      cursor: z.string().trim().min(1).max(2000).optional().describe("The nextCursor of an earlier page."),
      includeWaiting: z.boolean().optional().describe("Include applications waiting for a response."),
      includeExpired: z.boolean().optional().describe("Include expired assessments, marked state: expired."),
    },
    annotations: READ_ONLY,
  }, ({ limit, cursor, includeWaiting, includeExpired }) => runTool(() => {
    const raw = readRawConfig();
    const { timezone, assessmentPolicy } = readDailyConfig(raw);
    const items = listApplicationDue(ApplicationDueConfigSchema.safeParse(raw?.applicationDue).data, Date.now(),
      { policy: assessmentPolicy, timezone, includeExpired: true });
    return pageApplicationDue(items, { limit, cursor, includeWaiting, includeExpired });
  }));

  server.registerTool("get_daily_brief", {
    title: "Read the daily brief per line of work",
    description: "What is due next. For what happened on a day use get_daily_report. Read today's brief for each line of work (config group): the top new opportunities ranked by posted pay, fit and closing date, the actions due from the owner (questions, captchas, unsent forms, interviews, deadlines, replies, follow-ups) and what was sent, answered and rejected since yesterday. Platform inboxes list actions in dashboard order. Session alerts include a dashboard resyncUrl for guided capture. The top list is the stored one the scheduler rebuilds up to four times a day; this read never rebuilds or changes it.",
    inputSchema: {
      groupId: z.string().trim().min(1).optional().describe("One line of work (a config group id). Omit for every line."),
    },
    annotations: READ_ONLY,
  }, ({ groupId }) => runTool(() => {
    const config = readRawConfig();
    const shared = {
      sessionAlerts: sessionAlerts(),
      platformInboxes: platformBrief(new Date(), readDailyConfig(config).timezone),
    };
    if (groupId === undefined) return { lines: readDailyBriefs(config), ...shared };
    const brief = readDailyBrief(config, groupId);
    if (!brief) throw new Error(`No group "${groupId}" in config. Use get_config to list the groups.`);
    return { lines: [brief], ...shared };
  }));

  server.registerTool("get_apply_tally", {
    title: "Read application counts",
    description: "Count applications by UTC day, platform and status. `submitted` counts every application sent on a known date, whether an apply attempt logged it or it was recorded directly, each gig once a day; the other statuses count attempts.",
    inputSchema: {
      sinceIso: z.iso.datetime({ offset: true }).optional().describe("Only count what happened after this timestamp."),
    },
    annotations: READ_ONLY,
  }, ({ sinceIso }) => runTool(() => applyTally({ sinceIso, byDay: true })));

  server.registerTool("record_application", {
    title: "Record a sent application",
    description: "Record an application right after it has been sent (a confirmed submit). Stores the actual channel, resume, cover letter, answers, observed confirmation, and the employer ATS URL and board URL, so a later check_submit matches the job on either. Give the gigKey, or the URLs with the title and company: it is recorded against the stored gig a URL names, else the one stored gig with the same company and role and no application yet, else a new gig under the configured source the board or ATS URL is on (the import source when none is), judged against your criteria on its title. The reply's gigMatch says which gig it matched or created and why. This local write never submits an application, and is never refused for an earlier application. A live send (no submittedAt, or liveSend: true) also keeps a snapshot of the resume, posting, posted pay, level and pay asked; the reply's `missing` names what it still lacks, and calling again with those values fills them. \"snapshot\" there means none was kept: the call was not a live send, or the application on record is older than 24 hours.",
    inputSchema: {
      gigKey: z.string().trim().min(1).optional().describe("The stored gig. Omit to find it by atsUrl/boardUrl, then by company and title."),
      atsUrl: z.string().url().optional().describe("The employer ATS page the form was on (Greenhouse, Lever, Ashby, Workday...)."),
      boardUrl: z.string().url().optional().describe("The board listing the job came through (LinkedIn, Ladders, Jobgether...), when it was not the ATS itself."),
      title: z.string().trim().min(1).max(300).optional().describe("The job title, needed when no stored gig matches the URLs."),
      company: z.string().trim().min(1).max(200).optional().describe("The employer, when no stored gig matches the URLs."),
      holder: z.string().trim().min(1).optional().describe("Work-together holder that submitted this application"),
      channel: z.string().trim().min(1).max(100),
      resumeUsed: z.string().trim().min(1).nullable().describe("Resume ID or filename actually used, or null if unknown or none."),
      coverLetterUsed,
      answerSetUsed,
      answersUsed: z.record(z.string(), z.string()).nullable().describe("Questions mapped to answers actually sent. Use an empty object for no answers or null if unknown."),
      confirmation: z.string().trim().min(1).nullable().describe("Observed confirmation text, URL or receipt reference, if available."),
      submittedAt: submittedAtSchema.optional().describe("Submission time with timezone, or just its date (YYYY-MM-DD, read as that day in the profile's timezone) when the time is unknown. Defaults to now."),
      sentFrom: z.string().trim().max(254).optional().describe("The email address the application was sent from, when known. Replies go there, so gigradar can say when no connected mailbox reads it."),
      discoveryBoard,
      applyPlatforms,
      aliasUrls: z.array(z.string().url()).max(10).optional().describe("Other URLs of this same job that share no id with the ones above, such as the marketplace's own page for a recruiter's LinkedIn repost. Stored as aliases, so a later check_submit on any of them finds this application."),
      payAsked,
      postingText,
      liveSend: z.boolean().optional().describe("True when you just sent this application and also give submittedAt. Without submittedAt it is taken as just sent."),
      correct: z.boolean().optional().describe("True to replace a wrong resume or payAsked recorded earlier for this application. Without it, what is stored is kept."),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ gigKey, title, company, aliasUrls, payAsked, postingText: givenText, liveSend, correct, ...details }) => runTool(() => {
    const gigMatch = gigKey
      ? { key: gigKey, created: false, by: "gigKey" as const, sourceId: getGig(gigKey)?.sourceId ?? null, reason: "the gigKey given" }
      : gigForApplicationUrls({ atsUrl: details.atsUrl, boardUrl: details.boardUrl, title, company }, { sources: readSourceHosts(), assess: assessFromSavedConfig() });
    const live = liveSend === true || details.submittedAt === undefined;
    const gig = live ? getGig(gigMatch.key) : undefined;
    const evidence = gig && resolveResumeEvidence(details.resumeUsed, applyProfile());
    const asked = payAskedValue.safeParse(payAsked);
    const ask: PayAsk | undefined = !asked.success ? undefined : asked.data === "not-asked" ? { state: "not-asked" } : { state: "stated", ...asked.data };
    const postingText = typeof givenText === "string" ? givenText : undefined;
    const recorded = recordApplication({ ...details, gigKey: gigMatch.key }, {
      timeZone: ownerTimeZone(),
      platformAliases: platformAliases(),
      ...(gig && evidence && {
        snapshot: buildApplicationSnapshot(gig, { resume: evidence.resume, ask, postingText }),
      }),
      snapshotRetry: { postingText, correct },
    });
    if (aliasUrls?.length) linkJobUrls([getGig(gigMatch.key)?.url, details.atsUrl, details.boardUrl, ...aliasUrls]);
    const snapshot = getApplicationSnapshot(gigMatch.key);
    const onRecord = recorded.resumeUsed ?? snapshot?.resume?.id;
    // The same resume may be on record under its label and named here by its id.
    const resumeKept = details.resumeUsed !== null && details.resumeUsed !== onRecord && (!evidence?.resume || evidence.resume.id !== snapshot?.resume?.id);
    const warnings = [
      ...(resumeKept ? [`Resume "${details.resumeUsed}" was not recorded: this application already has "${onRecord}". If that is wrong, call again with correct: true and liveSend: true.`] : []),
      ...(evidence?.warning && !resumeKept ? [evidence.warning] : []),
      ...(payAsked !== undefined && !asked.success ? ["payAsked was left out: it must be \"not-asked\", or an amount above 0 per hour, month or year."] : []),
      ...(givenText !== undefined && postingText === undefined ? ["postingText was left out: it must be text."] : []),
      ...(snapshot?.posting?.cut ? [`The posting is longer than ${POSTING_TEXT_LIMIT} characters, so the snapshot has it cut to that length.`] : []),
    ];
    return { ...recorded, gigMatch, ...snapshotReport(snapshot, live), ...(warnings.length > 0 && { warnings }) };
  }));

  server.registerTool("unlink_job_urls", {
    title: "Remove a wrong job URL alias",
    description: "Remove the alias links between the URLs given, stored by aliasUrls on check_submit or record_application, when they turn out not to be one job. Links to other URLs stay. Removing a link that is not there changes nothing. This local write sends nothing and leaves recorded applications as they are.",
    inputSchema: {
      urls: z.array(z.string().url()).min(2).max(11).describe("Two or more URLs that are not one job."),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ urls }) => runTool(() => ({ removed: unlinkJobUrls(urls) })));

  server.registerTool("import_applications", {
    title: "Import applications made elsewhere",
    description: "Record applications that were made outside gigradar (by hand, by another tool, a bulk run's ledger file, a board gigradar does not scan), up to 500 at a time, without running a scan. Each row is first matched to an application on record by URL (including alias URLs stored by check_submit or record_application), then by company and role sent within 45 days; a matched row (a near-duplicate included) is left as it is. A missing row is recorded with its own date as imported, against the stored gig named by sourceId + externalId, else the gig record_application would pick (one any of its URLs names, else the one stored gig with the same company and role and no application yet), else a new gig under the configured source its board or ATS host maps to (\"import\" when none does), judged against your criteria like a scanned one (tier, band, score; \"title-only\" when no description is given). Returns every row as matched or missing. dryRun reports the same and records nothing. All or nothing; importing the same rows again changes nothing. This local write never submits an application.",
    inputSchema: {
      applications: z.array(z.object({
        url: z.string().url().describe("The real listing or application URL, never a search page."),
        atsUrl: z.string().url().optional().describe("The employer ATS job URL, when known apart from url."),
        boardUrl: z.string().url().optional().describe("The board listing it came through, when known apart from url."),
        title: z.string().trim().min(1),
        company: z.string().trim().min(1).optional(),
        description: z.string().max(100_000).optional().describe("The listing's text, when known. A new gig is judged on it; without it the gig is judged on its title alone and labelled title-only."),
        sourceId: z.string().trim().min(1).optional().describe("With externalId, names the stored gig directly."),
        externalId: z.string().trim().min(1).optional(),
        channel: z.string().trim().min(1).max(100).describe("How it was sent: a platform id such as linkedin-easy-apply, or manual."),
        submittedAt: submittedAtSchema.optional().describe("Submission time with timezone, or just its date (YYYY-MM-DD, read as that day in the profile's timezone). Omit when unknown."),
        resumeUsed: z.string().trim().min(1).nullable().optional(),
        coverLetterUsed,
        answerSetUsed,
        confirmation: z.string().trim().min(1).nullable().optional(),
        stage: z.enum(APPLICATION_STAGES).optional().describe("Where it stands now, when known. Defaults to applied."),
        stageAt: z.iso.datetime({ offset: true }).optional().describe("When it reached that stage, when known."),
        discoveryBoard,
        applyPlatforms,
      })).min(1).max(500),
      dryRun: z.boolean().optional().describe("List which rows have no matching application without recording any. Defaults to false."),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ applications, dryRun }) => runTool(() => reconcileApplicationLedger(applications, { dryRun, assess: assessFromSavedConfig(), timeZone: ownerTimeZone(), platformAliases: platformAliases(), sources: readSourceHosts() })));

  server.registerTool("list_application_cohorts", {
    title: "List estimated application cohorts",
    description: "Read the estimated, unconfirmed application volume (#442): windows such as a blast service's run, with the platform, the dates, how many applications something on record proves (verifiedRelayedCount) and the estimated range. These are never applications: caps, duplicate checks and metrics leave them out. Store one with import_application_history's upsertCohort.",
    inputSchema: {},
    annotations: READ_ONLY,
  }, () => runTool(() => listApplicationCohorts()));

  server.registerTool("set_application_stage", {
    title: "Record an application stage after the fact",
    description: "Move an already recorded application to a stage that happened elsewhere, such as withdrawn, or record that its assessment was declined (\"assessment-declined\": an event that settles its assessment invites; the stage itself is unchanged). import_applications leaves a recorded application unchanged; use this instead. Setting the same stage again changes nothing. This local write sends nothing.",
    inputSchema: {
      gigKey: z.string().trim().min(1),
      stage: z.enum(RECORDABLE_STAGES),
      scam: z.object({
        reason: z.string().trim().min(1).max(500),
        exposed: z.array(z.enum(["phone", "email", "resume", "address", "name", "id", "bank", "other", "unknown"])),
      }).optional().describe("For withdrawn only. Give the scam reason and categories exposed, never the actual values."),
      at: z.iso.datetime({ offset: true }).optional().describe("When it happened, with timezone. Defaults to now."),
      note: z.string().trim().min(1).max(500).optional().describe("What backs it, such as where you withdrew. Never an answer or a secret."),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ gigKey, stage, at, note, scam }) => runTool(() => recordApplicationStage(gigKey, stage, at, note, { scam })));
}
