// Runs once, before playwright.config.ts's webServer starts. Seeds a small,
// real, representative fixture -- a real Config (group + profile +
// applyProfile) and a few real gigs via the real store functions, never
// hand-rolled fake rows -- into the SAME isolated temp dir the webServer
// subprocess is pointed at (tests/e2e/env.ts). Requires NODE_OPTIONS=
// --experimental-sqlite on the process running `playwright test` itself
// (see package.json's test:e2e script) -- globalSetup runs in the SAME
// process as the config, not a fresh subprocess, so the flag must already
// be set when Playwright itself was launched.
import { E2E_DATA_DIR, E2E_DB_PATH } from "./env";

export default async function globalSetup(): Promise<void> {
  process.env.XDG_DATA_HOME = E2E_DATA_DIR;
  process.env.GIGRADAR_DB_PATH = E2E_DB_PATH;

  const { saveConfig } = await import("../../src/lib/config/save");
  const { recordApplication, recordScan, saveDraft, closeDb, enqueueApplication } = await import("../../src/lib/store");

  const saveResult = saveConfig({
    profile: { name: "E2E Test User", roles: ["Fractional CTO"], skills: ["TypeScript"], timezone: "America/Chicago" },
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
    applyProfile: {
      email: "e2e-test@example.test",
      resumes: ["Leadership", "AI Engineering"].map((label, index) => ({
        id: `e2e-resume-${index}`, label, path: `/fixture/resume-${index}.enc`, uploadedAt: "2026-11-01",
      })),
    },
  } as never);
  if (!saveResult.ok) throw new Error(`e2e global-setup: saveConfig failed: ${saveResult.error}`);

  recordScan([
    {
      sourceId: "braintrust",
      gigs: [
        { sourceId: "braintrust", externalId: "e2e-1", title: "Fractional CTO at Acme", company: "Acme Robotics", url: "https://example.test/e2e-1", tier: "green" },
        { sourceId: "braintrust", externalId: "e2e-2", title: "Fractional CTO at Northwind", company: "Northwind Labs", url: "https://example.test/e2e-2", tier: "yellow",
          rate: { min: 97000, max: 115000, unit: "year" },
          compAnomaly: {
            status: "unit-corrected", source: "llm", triggers: ["hourly-over-1000"],
            originalRate: { min: 97000, max: 115000, unit: "hour" },
            correctedRate: { min: 97000, max: 115000, unit: "year" },
            checkedAt: new Date().toISOString(), reason: "Annual salary",
          },
        },
        // gate-reasons-in-dashboard story: two gigs that genuinely fail the seeded config's gate
        // (rate below p1's $150/hr floor + not remote; contract-to-hire, which p1 doesn't accept)
        // -- see gate-reasons.spec.ts.
        { sourceId: "braintrust", externalId: "e2e-3", title: "Fractional CTO at Initech", company: "Initech", url: "https://example.test/e2e-3", tier: "yellow", rate: { min: 26, unit: "hour" }, remote: false },
        { sourceId: "braintrust", externalId: "e2e-4", title: "Fractional CTO at Globex", company: "Globex", url: "https://example.test/e2e-4", tier: "yellow", rate: { min: 200, unit: "hour" }, contractToHire: true },
        // Interview pipeline (#298): a gig with a recorded application, so rounds can be added to it -- see pipeline.spec.ts.
        { sourceId: "braintrust", externalId: "e2e-5", title: "Fractional CTO at Umbrella", company: "Umbrella Health", url: "https://example.test/e2e-5", tier: "green" },
      ],
    },
  ]);
  recordApplication({ gigKey: "braintrust:e2e-5", channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-12-01T15:00:00.000Z" });

  saveDraft("braintrust:e2e-1", { coverText: "Fixture cover letter", answers: {}, resumeId: "e2e-resume-0" });

  const { item: acme } = enqueueApplication({
    gigKey: "braintrust:e2e-1", platform: "linkedin-easy-apply", url: "https://example.test/e2e-1",
    company: "Acme Robotics", role: "Fractional CTO at Acme",
  });
  enqueueApplication({
    gigKey: "braintrust:e2e-2", platform: "direct", url: "https://example.test/e2e-2",
    company: "Northwind Labs", role: "Fractional CTO at Northwind",
  });
  const { saveCoverLetterSettings } = await import("../../src/lib/store/cover-letters");
  saveCoverLetterSettings(acme.id, { override: null, form: "optional upload", recipient: "", interested: false });
  const { recordPlatformInboxSweep, listUnifiedInbox } = await import("../../src/lib/store/unified-inbox");
  const { upsertPerson } = await import("../../src/lib/store/people");
  const person = upsertPerson({ name: "Alex Example", role: "Recruiter" });
  recordPlatformInboxSweep({
    platformId: "braintrust", accountId: "fixture",
    result: { authState: "ok", invites: [], threads: [{
      source: "braintrust", accountId: "fixture", externalThreadId: "thread-1",
      sender: "Alex", subject: "Availability", category: "direct-message", urgency: "normal",
      unread: true, gigKey: "braintrust:e2e-5", applicationId: "braintrust:e2e-5", personId: String(person.id),
      deepLink: "https://usebraintrust.com/messages/1",
      messages: [{ sender: "Alex", direction: "inbound", sentAt: "2025-01-01T12:00:00Z", externalMessageId: "m1" }],
    }] },
  });
  const { saveInboxDraft } = await import("../../src/lib/store/inbox-actions");
  recordPlatformInboxSweep({
    platformId: "linkedin", accountId: "fixture",
    result: { authState: "ok", threads: [], invites: [{
      externalInviteId: "fixture", title: "Review project", receivedAt: "2026-12-01T00:00:00Z",
      deepLink: "https://www.linkedin.com/messaging/thread/fixture?token=remove-me",
    }] },
  });
  const [invite] = listUnifiedInbox({ source: "linkedin" });
  saveInboxDraft(invite!.id, "Thanks for the invitation.");
  process.env.E2E_INBOX_ID = String(invite!.id);
  closeDb();
}
