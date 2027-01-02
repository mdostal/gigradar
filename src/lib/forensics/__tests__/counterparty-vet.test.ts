import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateScamAlertGate,
  getCounterpartyVerification,
  setCounterpartyDisposition,
  verifyCounterparty,
  verifyCounterpartySync,
  type RdapFetcher,
} from "../counterparty-vet.js";
import { openIsolatedDb } from "../../store/db.js";
import { listScamIncidents } from "../../store/market-forensics.js";
import { ScamAlertsConfigSchema } from "../../config/schema.js";

const NOW = "2026-12-16T18:00:00.000Z";

function createTestDb(): DatabaseSync {
  return openIsolatedDb(":memory:");
}

describe("counterparty-vet (PANT-2895)", () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = createTestDb();
  });

  it("preserves stored cache, ledger matches and dispositions across the core boundary", async () => {
    const input = { domain: "cached-example.com", entityName: "Cached Example" };
    const fetchRdap = vi.fn(async (domain: string) => ({
      domain, createdAt: "2010-01-01T00:00:00Z", country: "US", registrar: null,
    }));
    await verifyCounterparty(input, { db, now: NOW, fetchRdap });
    setCounterpartyDisposition(input.domain, "record_scam", {
      db, now: NOW, entityName: input.entityName, note: "Confirmed incident",
    });
    const cached = await verifyCounterparty(input, { db, now: NOW, fetchRdap });
    expect(fetchRdap).toHaveBeenCalledTimes(1);
    expect(cached.signals.some(signal => signal.code === "scam_ledger_match")).toBe(true);
    const sync = verifyCounterpartySync(input, { db, now: NOW });
    expect(sync.signals).toEqual(cached.signals);
    expect(sync.userDisposition).toBe(cached.userDisposition);
    expect(sync.rdapCreatedAt).toBe(cached.rdapCreatedAt);
    await verifyCounterparty({ ...input, forceRefresh: true }, { db, now: NOW, fetchRdap });
    expect(fetchRdap).toHaveBeenCalledTimes(2);
    await verifyCounterparty(input, { db, now: "2026-12-24T18:00:00.000Z", fetchRdap });
    expect(fetchRdap).toHaveBeenCalledTimes(3);
  });

  it("1. flags sanitized Nuvellis-style fixture as high_risk with all 4+ forensic signals", async () => {
    const fetchRdap: RdapFetcher = async (domain) => ({
      domain,
      createdAt: "2026-12-04T00:00:00.000Z", // 12 days old
      country: "NG",
      registrar: "Cloudflare",
    });

    const result = await verifyCounterparty(
      {
        domain: "example-talent-partner.com",
        entityName: "Example Talent Partners",
        sender: "partner@example-talent-partner.com",
        subject: "Interim CTO mandate, Omaha",
        body: [
          "We are an executive search firm Established 2020 in New York, NY.",
          "Tell me if you are interested and I will send the full brief.",
          "Visit us at [example-talent-partner.com](https://example-talent.lovable.app/)",
          "Phone: +1-423-555-0199",
          "Privacy Policy: 1801 Main St., Kansas City, MO 64108",
        ].join("\n"),
        html: '<a href="https://example-talent.lovable.app/">example-talent-partner.com</a><script src="/__l5e/assets-v1/app.js"></script>',
      },
      { db, now: NOW, fetchRdap },
    );

    expect(result.verdict).toBe("high_risk");
    expect(result.riskScore).toBeGreaterThanOrEqual(80);
    const codes = new Set(result.signals.map((s) => s.code));
    expect(codes.has("young_domain")).toBe(true);
    expect(codes.has("claimed_age_contradiction")).toBe(true);
    expect(codes.has("jurisdiction_mismatch")).toBe(true);
    expect(codes.has("link_domain_mismatch")).toBe(true);
    expect(codes.has("throwaway_hosting_template")).toBe(true);
    expect(codes.has("virtual_bank_address")).toBe(true);
  });

  it("2. flags sanitized HireVentra / GlobalTalentRecruits blast-ring fixture as high_risk", async () => {
    const fetchRdap: RdapFetcher = async (domain) => ({
      domain,
      createdAt: "2026-08-15T00:00:00.000Z", // ~123 days (~4 months)
      country: "US",
      registrar: "Namecheap",
    });

    const result = await verifyCounterparty(
      {
        domain: "blast-recruits-example.com",
        entityName: "Global Blast Recruits",
        sender: "recruiter2@blast-recruits-example.com",
        subject: "Confidential Fractional CTO Mandate",
        body: "With two decades of experience placing executives, reply to receive the Job Description (JD). Bounce notice: 550 5.1.1 User unknown.",
        distinctSendersOnDomain: 3,
      },
      { db, now: NOW, fetchRdap },
    );

    expect(result.verdict).toBe("high_risk");
    const codes = new Set(result.signals.map((s) => s.code));
    expect(codes.has("young_domain")).toBe(true);
    expect(codes.has("claimed_age_contradiction")).toBe(true);
    expect(codes.has("blast_ring_multi_sender")).toBe(true);
    expect(codes.has("bounce_on_reply")).toBe(true);
  });

  it("3. flags sanitized Gmail-burner Nebraska JD-bait and Career Strategist coaching-bait without hard-blocking", async () => {
    const gmailBurner = await verifyCounterparty(
      {
        sender: "exec.search.nebraska@gmail.com",
        subject: "Fractional / Interim CTO, Nebraska",
        body: "Hi, I have an unnamed Interim CTO mandate in Nebraska. Let me know, and I'll share the JD.",
      },
      { db, now: NOW },
    );

    expect(gmailBurner.verdict).toBe("caution");
    expect(gmailBurner.signals.some((s) => s.code === "consumer_email_exec_pitch")).toBe(true);
    // Default warn mode never blocks
    const burnerGate = evaluateScamAlertGate(gmailBurner);
    expect(burnerGate.blocked).toBe(false);
    expect(burnerGate.warning).not.toBeNull();

    const coachingBait = await verifyCounterparty(
      {
        sender: "advisor.coach@gmail.com",
        subject: "Executive CTO role - happy to share the JD",
        body: "Reply to receive the job description. Best, Jane — Certified Career Strategist & Resume Writer.",
      },
      { db, now: NOW },
    );

    expect(coachingBait.verdict).toBe("high_risk");
    expect(coachingBait.signals.some((s) => s.code === "coaching_jd_bait")).toBe(true);
    expect(evaluateScamAlertGate(coachingBait).blocked).toBe(false);
  });

  it("4. marks legitimate small consultancy as verified, and Dismiss cleanly suppresses warnings", async () => {
    const fetchRdap: RdapFetcher = async (domain) => ({
      domain,
      createdAt: "2019-05-10T00:00:00.000Z", // >7 years old
      country: "US",
      registrar: "Gandi",
    });

    const legit = await verifyCounterparty(
      {
        domain: "acme-engineering-advisors.com",
        entityName: "Acme Engineering Advisors",
        sender: "founder@acme-engineering-advisors.com",
        subject: "Principal Architect role at Acme",
        body: "We are a small engineering consultancy based in Austin, TX. Would love to chat about our Q1 client project.",
      },
      { db, now: NOW, fetchRdap },
    );

    expect(legit.verdict).toBe("verified");
    expect(legit.riskScore).toBe(0);
    expect(evaluateScamAlertGate(legit).warning).toBeNull();

    // Now test Proceed Anyway / Dismiss on a high_risk domain
    const risky = await verifyCounterparty(
      {
        domain: "new-startup-recruiting.com",
        entityName: "New Startup Recruiting",
        body: "Established 2018",
      },
      {
        db,
        now: NOW,
        fetchRdap: async (domain) => ({ domain, createdAt: "2026-12-10T00:00:00.000Z", country: "US", registrar: null }),
      },
    );
    expect(risky.verdict).toBe("high_risk");
    expect(evaluateScamAlertGate(risky).warning).not.toBeNull();

    const { verification: dismissed } = setCounterpartyDisposition("new-startup-recruiting.com", "dismissed", {
      db,
      note: "Verified founder on LinkedIn",
      now: NOW,
    });
    expect(dismissed.userDisposition).toBe("dismissed");
    const afterDismiss = evaluateScamAlertGate(dismissed);
    expect(afterDismiss.blocked).toBe(false);
    expect(afterDismiss.warning).toBeNull();
  });

  it("5. never blocks in default warn mode even on high_risk, but blocks on explicit blocked disposition or block-confirmed mode", async () => {
    const cfg = ScamAlertsConfigSchema.parse({});
    expect(cfg.enabled).toBe(true);
    expect(cfg.mode).toBe("warn");
    expect(cfg.rdapEnabled).toBe(true);
    expect(cfg.rdapTimeoutMs).toBe(4000);
    expect(cfg.youngDomainDays).toBe(180);
    expect(cfg.highRiskDomainDays).toBe(90);

    const risky = await verifyCounterparty(
      {
        domain: "sketchy-agency.com",
        entityName: "Sketchy Agency",
        body: "1801 Main St., Kansas City, MO 64108",
      },
      {
        db,
        now: NOW,
        fetchRdap: async (domain) => ({ domain, createdAt: "2026-12-01T00:00:00.000Z", country: "NG", registrar: null }),
      },
    );
    expect(risky.verdict).toBe("high_risk");

    // Default mode: "warn" -> NEVER blocks
    const warnGate = evaluateScamAlertGate(risky, { scamAlerts: { mode: "warn" } });
    expect(warnGate.blocked).toBe(false);
    expect(warnGate.warning?.verdict).toBe("high_risk");

    // Opt-in config mode: "block-confirmed" -> DOES block on high_risk
    const strictGate = evaluateScamAlertGate(risky, { scamAlerts: { mode: "block-confirmed" } });
    expect(strictGate.blocked).toBe(true);
    expect(strictGate.reason).toContain("block-confirmed");

    // Explicit per-domain blocked disposition -> DOES block even in warn mode
    const { verification: blocked } = setCounterpartyDisposition("sketchy-agency.com", "blocked", {
      db,
      note: "Confirmed phishing domain",
      now: NOW,
    });
    const explicitBlockGate = evaluateScamAlertGate(blocked, { scamAlerts: { mode: "warn" } });
    expect(explicitBlockGate.blocked).toBe(true);
    expect(explicitBlockGate.reason).toContain("blocked by user disposition");

    // record_scam writes a verified scam_incidents row by domain/entity
    const { incidentId } = setCounterpartyDisposition("sketchy-agency.com", "record_scam", {
      db,
      category: "impersonation",
      summary: "Confirmed executive recruiter impersonation",
      now: NOW,
    });
    expect(incidentId).toBeTruthy();
    const incidents = listScamIncidents({ entityName: "Sketchy Agency" }, { db });
    expect(incidents.length).toBe(1);
    expect(incidents[0]?.verified).toBe(true);
    expect(incidents[0]?.senderDomain).toBe("sketchy-agency.com");

    // Verify 7-day SQLite caching: second call within 7 days does not invoke fetchRdap again
    let rdapCalls = 0;
    const countingRdap: RdapFetcher = async (domain) => {
      rdapCalls += 1;
      return { domain, createdAt: "2026-12-01T00:00:00.000Z", country: "NG", registrar: null };
    };
    await verifyCounterparty({ domain: "sketchy-agency.com" }, { db, now: NOW, fetchRdap: countingRdap });
    expect(rdapCalls).toBe(0);
    expect(getCounterpartyVerification("sketchy-agency.com", { db })?.rdapCountry).toBe("NG");
  });
});
