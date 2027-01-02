import { describe, expect, it, vi, afterEach } from "vitest";
import { verifyCounterparty, fetchRdapMetadata, runDeterministicChecks, resolveScamAlertsConfig, scoreSignals } from "../index.js";

const now = "2027-01-02T00:00:00.000Z";
afterEach(() => vi.unstubAllGlobals());

describe("standalone counterparty checks", () => {
  it("scores supplied ledger evidence and domain age without fetching", async () => {
    const fetchRdap = vi.fn();
    const result = await verifyCounterparty({ domain: "example.com", distinctSendersOnDomain: 2 }, {
      now, fetchRdap,
      rdap: { domain: "example.com", createdAt: "2026-12-20T00:00:00Z", country: "US", registrar: null },
      incidents: [{ entity_name: "Example", category: "other", summary: "Known incident", verified: 1 }],
    });
    expect(fetchRdap).not.toHaveBeenCalled();
    expect(result.signals.map(s => s.code)).toEqual(["scam_ledger_match", "young_domain", "blast_ring_multi_sender"]);
    expect(result.riskScore).toBe(100);
    expect(result.verdict).toBe("high_risk");
  });

  it.each([{ rdap: null }, { cacheOnly: true }, { config: { scamAlerts: { rdapEnabled: false } } }])("supports offline options %j", async options => {
    const fetchRdap = vi.fn();
    const result = await verifyCounterparty({ domain: "example.com" }, { ...options, fetchRdap, now });
    expect(fetchRdap).not.toHaveBeenCalled();
    expect(result.verdict).toBe("unknown");
  });

  it("uses injected lookup and handles failure without throwing", async () => {
    const fetchRdap = vi.fn().mockRejectedValue(new Error("offline"));
    expect((await verifyCounterparty({ domain: "example.com" }, { now, fetchRdap })).verdict).toBe("unknown");
    expect(fetchRdap).toHaveBeenCalledWith("example.com", 4000);
    await verifyCounterparty({ sender: "someone@gmail.com" }, { now, fetchRdap });
    expect(fetchRdap).toHaveBeenCalledTimes(1);
  });

  it("keeps deterministic scoring independent of the caller's evidence", () => {
    const incidents = Object.freeze([{ entity_name: "Example", category: "other", summary: "Unconfirmed", verified: 0 }]);
    const signals = runDeterministicChecks({}, null, resolveScamAlertsConfig(), incidents, Date.parse(now));
    expect(scoreSignals(signals, false)).toEqual({ riskScore: 20, verdict: "caution" });
  });

  it("parses registration and country with endpoint fallback", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, json: async () => ({
      events: [{ eventAction: "registration", eventDate: "2000-01-01" }],
      entities: [{ roles: ["registrant"], vcardArray: ["vcard", [["adr", { cc: "US" }, "text", []]]] }],
    }) });
    vi.stubGlobal("fetch", fetchMock);
    expect(await fetchRdapMetadata("EXAMPLE.COM")).toEqual({ domain: "example.com", createdAt: "2000-01-01T00:00:00.000Z", country: "US", registrar: null });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://rdap.verisign.com/com/v1/domain/example.com");
  });
});
