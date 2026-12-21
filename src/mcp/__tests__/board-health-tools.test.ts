// get_board_health and record_board_worked through the real server (#506),
// and the Boards app tool open_board_health (#507).
import { describe, expect, it, vi } from "vitest";
import { getDb, listSourceRuns, recordSourceRun } from "../../lib/store/index.js";
import { listIssues } from "../../lib/notify/issues.js";
import { callTool, expectToolError, parseJsonResult, useIsolatedGigradarHome, validConfigDoc, writeHandEditedConfig } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

type Report = { day: string; stuck: number; boards: { platformId: string; light: string; evidence: string | null; fix: string | null }[] };

describe("board health tools", () => {
  it("opens and reads the same day without saving a snapshot", async () => {
    writeHandEditedConfig(validConfigDoc());
    const args = { day: "2025-01-05" };
    const report = parseJsonResult(await callTool("get_daily_report", args));
    expect(report).toMatchObject({ ...args, reconstructed: true });
    expect((await callTool("open_daily_report", args)).structuredContent).toEqual(report);
    expect(getDb().prepare("SELECT * FROM daily_report_snapshots").all()).toEqual([]);
  });
  it("charts the selected local week without changing either analytics result", async () => {
    writeHandEditedConfig(validConfigDoc());
    const at = "2026-03-10T04:59:00Z";
    getDb().prepare(`INSERT INTO gigs (key, source_id, external_id, title, company, url, status, first_seen, last_seen)
      VALUES ('import:1', 'import', '1', 'Role', '', 'https://jobs.lever.co/example/1', 'applied', ?, ?)`).run(at, at);
    getDb().prepare(`INSERT INTO applications (gig_key, channel, submitted_at, stage, date_known)
      VALUES ('import:1', 'browser', ?, 'applied', 1)`).run(at);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-03-20T12:00Z"));
      const analytics = async () => [
        parseJsonResult(await callTool("get_analytics_scoreboard", {})),
        parseJsonResult(await callTool("get_apply_tally", { sinceIso: "2026-03-01T00:00:00Z" })),
      ];
      const before = await analytics();
      const result = await callTool("open_board_health", { day: "2026-03-09" });
      expect(result.structuredContent).toMatchObject({ chart: { totalApplications: 1, rows: [{ label: "Lever", total: 1 }] } });
      expect(result.structuredContent).toMatchObject({ chart: { recordedBeforeTagging: 1 } });
      getDb().exec(`UPDATE applications SET discovery_board='wellfound', apply_platforms='["ashby","lever"]'`);
      const args = { day: "2026-03-09", groupBy: "found-on" };
      const found = { groupBy: "found-on", recordedBeforeTagging: 0, rows: [{ label: "Wellfound", total: 1 }] };
      expect((await callTool("open_board_health", args)).structuredContent).toMatchObject({ chart: found });
      expect((await callTool("open_daily_report", args)).structuredContent).toMatchObject({ applied: found });
      expect(await analytics()).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a signed-in board read headless is partial until a T3-tab visit is recorded", async () => {
    writeHandEditedConfig(validConfigDoc({ sources: [{ id: "wellfound", enabled: true }, { id: "off", enabled: false }] }));
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
    recordSourceRun({ sourceId: "wellfound", outcome: "ok", complete: true });

    const before = parseJsonResult(await callTool("get_board_health", { day })) as Report;
    expect(before.day).toBe(day);
    expect(before.stuck).toBe(0);
    expect(before.boards).toEqual([expect.objectContaining({ platformId: "wellfound", light: "partial", fix: "open-in-t3-tab" })]);
    expect(listSourceRuns()).toHaveLength(1);

    expectToolError(await callTool("record_board_worked", { sourceId: "wellfound", tabUrl: "https://example.com/", listingsSeen: 4 }));
    expectToolError(await callTool("record_board_worked", { sourceId: "wellfound", listingsSeen: 4 }));
    parseJsonResult(await callTool("record_board_worked", { sourceId: "wellfound", tabUrl: "https://wellfound.com/jobs", listingsSeen: 4 }));

    const after = parseJsonResult(await callTool("get_board_health", { day })) as Report;
    expect(after.boards[0]).toMatchObject({ light: "worked", evidence: "agent-attested" });
  });

  it("open_board_health leads its summary with the stuck count, then the lights, and writes nothing", async () => {
    writeHandEditedConfig(validConfigDoc({ sources: [{ id: "wellfound", enabled: true }] }));
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
    recordSourceRun({ sourceId: "wellfound", outcome: "ok", complete: true });
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
    const twoHoursAgo = new Date(Date.now() - 7_200_000).toISOString();
    const block = getDb().prepare(`INSERT INTO apply_browser_reports(report_id,platform,gig_key,observed_at,status,reason)
      VALUES (?, 'ats-a', ?, ?, 'blocked', 'captcha')`);
    block.run("r1", "board-a:1", hourAgo);
    block.run("r2", "board-a:2", twoHoursAgo);

    const result = await callTool("open_board_health", { day });
    expect(result.isError ?? false).toBe(false);
    const text = (result.content as { type: string; text: string }[])[0]!.text;
    expect(text).toBe(`Boards: 2 stuck application(s). Lights for ${day}: 0 worked, 1 partial, 0 not worked, 0 not yet, 0 no data.`);
    const view = result.structuredContent as { stuckCount: number; stuck: { gigKey: string; state: string }[]; closedToday: unknown[]; boards: { platformId: string; light: string }[] };
    expect(view.stuckCount).toBe(2);
    // Oldest first.
    expect(view.stuck.map((i) => i.gigKey)).toEqual(["board-a:2", "board-a:1"]);
    expect(view.closedToday).toEqual([]);
    expect(view.boards).toEqual([expect.objectContaining({ platformId: "wellfound", light: "partial" })]);
    // Read-only: no stuck issue raised, no run recorded.
    expect(listIssues()).toHaveLength(0);
    expect(listSourceRuns()).toHaveLength(1);

    expectToolError(await callTool("open_board_health", { day: "today" }));
  });
});
