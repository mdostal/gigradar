// Switching outreach approval on and off, and the mark that notices when the setting vanishes (PANT-3743).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../config/load.js";
import { peekRawConfig, saveConfig } from "../../config/save.js";
import { closeDb, getDb } from "../../store/db.js";
import { fakeVotum, type FakeVotum } from "../../votum/testing/fake-votum.js";
import { warmOutreachNextStep } from "../../../mcp/tools/warm-leads.js";
import { approvalOn, clearMarker, readMarker } from "../marker.js";
import { outreachApprovalCommand as run } from "../switch.js";

const EXAMPLE = { ...JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../../../config.example.json"), "utf8")) as Record<string, unknown>, sources: [] };
let votum: FakeVotum;
let dataHome: string;

beforeEach(async () => {
  dataHome = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-switch-"));
  vi.stubEnv("XDG_DATA_HOME", dataHome);
  fs.mkdirSync(path.join(dataHome, "gigradar"));
  writeConfig(EXAMPLE);
  votum = await fakeVotum();
});
afterEach(async () => {
  closeDb();
  await votum.close();
  vi.unstubAllEnvs();
  fs.rmSync(dataHome, { recursive: true, force: true });
});

/** As another process would: the whole file, whatever was in it. */
const writeConfig = (config: Record<string, unknown>) => fs.writeFileSync(path.join(dataHome, "gigradar", "config.json"), JSON.stringify(config));
const on = () => run(["on", "--person", "alice@example.com", "--socket", votum.settings.socket, "--opener-file", votum.settings.openerFile]);

describe("npm run outreach:approval", () => {
  it("switches on and off, and leaves the mark only while it is on", async () => {
    expect([approvalOn(loadConfig()), readMarker()]).toEqual([false, null]);
    expect(await on()).toBe("Outreach approval is on. Contracts for signature are not sent.");
    expect(readMarker()).toEqual(loadConfig().outreachApproval);
    expect(approvalOn(loadConfig())).toBe(true);
    expect(await run(["off"])).toBe("Outreach approval is off.\nNo replies are held.");
    expect([approvalOn(loadConfig()), readMarker()]).toEqual([false, null]);
  });

  it("notices when another process dropped the setting or somebody switched it off by hand", async () => {
    await on();
    const setting = loadConfig().outreachApproval!;
    for (const lost of [EXAMPLE, { ...EXAMPLE, outreachApproval: { ...setting, enabled: false } }]) {
      writeConfig(lost);
      expect(() => approvalOn(loadConfig())).toThrow("npm run outreach:approval -- on");
      // The mark knows the options, so the repair needs none.
      expect(await run(["on"])).toBe("Outreach approval is on. Contracts for signature are not sent.");
      expect(loadConfig().outreachApproval).toEqual(setting);
    }
    writeConfig(EXAMPLE);
    await run(["off"]);
    expect(approvalOn(loadConfig())).toBe(false);
  });

  it("refuses with a mark it can't read, also when the setting is on", async () => {
    await on();
    for (const broken of ["not json", "{}"]) {
      getDb().prepare("UPDATE outreach_approval_marker SET setting = ?").run(broken);
      expect(() => approvalOn(loadConfig())).toThrow("can't read");
      expect(() => approvalOn({})).toThrow("can't read");
    }
    expect(await on()).toBe("Outreach approval is on. Contracts for signature are not sent.");
    expect(approvalOn(loadConfig())).toBe(true);
    getDb().exec("DROP TABLE outreach_approval_marker");
    expect(() => approvalOn({})).toThrow("can't read");
  });

  it("changes nothing when Votum does not answer or the config can't be saved", async () => {
    await votum.stop();
    await expect(on()).rejects.toThrow("Not switched on");
    await votum.start();
    expect([readMarker(), peekRawConfig().outreachApproval]).toEqual([null, undefined]);
    writeConfig({ ...EXAMPLE, profile: {} });
    expect(saveConfig({}).ok).toBe(false);
    await expect(on()).rejects.toThrow("failed validation");
    expect(readMarker()).toBeNull();
  });

  it("says how many replies stay held, and takes the owner's word on each", async () => {
    await on();
    const db = getDb();
    const now = new Date().toISOString();
    const reply = db.prepare(`INSERT INTO scheduling_requests (id, channel, account, thread_id, message_id, sender, received_at, meeting_type, state, draft)
      VALUES (?, 'mail', 'alice@example.com', ?, 'm', 'priya@example.com', 1, 'call', ?, 'Hi')`);
    const request = db.prepare(`INSERT INTO outreach_messages (draft_key, attempt, source, source_ref, mode, opening, state, created_at, updated_at)
      VALUES (?, 1, ?, ?, 'auto', ?, 'waiting', '${now}', '${now}')`);
    const opening = JSON.stringify({ message: { to: ["priya@example.com"], subject: "Re: The menu" } });
    for (const [id, state] of [[1, "drafted"], [2, "drafted"], [3, "answered"]] as const) {
      reply.run(id, `t${id}`, state);
      request.run(`k${id}`, "scheduling", String(id), opening);
    }
    db.prepare("INSERT INTO assessment_requests (source, request_key, evidence, observed_at, details) VALUES ('mail', 'a \"b\"/ü', '', '', '{}')").run();
    request.run("k4", "assessment", JSON.stringify(["mail", 'a "b"/ü']), opening);

    const said = await run(["off"]);
    expect(said).toContain("3 replies put up for approval and not sent");
    expect(said).toContain("1  waiting  to priya@example.com  Re: The menu");
    expect(await run(["release", "1"])).toContain("is released");
    expect(await run(["drop", "2"])).toContain("never sends it");
    expect(await run(["held"])).toContain("1 reply put up");
    await run(["on"]);
    await expect(run(["release", "4"])).rejects.toThrow("only your approval in Votum");
  });

  it("keeps the key that stops older builds, whoever writes the policy, until off", async () => {
    const policy = () => peekRawConfig().schedulingPolicy;
    await on();
    expect(policy()).toEqual({ outreachApproval: true });
    expect(saveConfig({ schedulingPolicy: { mode: "auto", autoSenders: ["priya@example.com"] } }).ok).toBe(true);
    expect(policy()).toEqual({ mode: "auto", autoSenders: ["priya@example.com"], outreachApproval: true });
    // Not the owner's command, so the key stays, and nothing is sent.
    expect(saveConfig({ outreachApproval: { ...loadConfig().outreachApproval!, enabled: false }, schedulingPolicy: { mode: "manual" } }).ok).toBe(true);
    expect(policy()).toEqual({ mode: "manual", outreachApproval: true });
    clearMarker();
    expect(() => approvalOn(loadConfig())).toThrow("the setting is missing or off");
    await run(["off"]);
    expect(policy()).toEqual({ mode: "manual" });
    expect(saveConfig({ schedulingPolicy: { mode: "auto", outreachApproval: true } }).ok).toBe(true);
    expect(policy()).toEqual({ mode: "auto" });
  });

  it("removes the key also when the setting itself is gone", async () => {
    await on();
    writeConfig({ ...EXAMPLE, schedulingPolicy: { outreachApproval: true } });
    await run(["off"]);
    expect([peekRawConfig().schedulingPolicy, approvalOn(loadConfig())]).toEqual([{}, false]);
  });

  it("sends an agent with approved warm outreach on to the release, not to the send button", async () => {
    expect(warmOutreachNextStep()).toContain("may be sent now");
    await on();
    expect(warmOutreachNextStep()).toMatch(/^Do not send it yet.*file_outreach.*release_outreach/);
    writeConfig(EXAMPLE);
    expect(warmOutreachNextStep()).toMatch(/^Do not send it\. Nothing is sent/);
  });

  it("does not end up off when the mark was unreadable and saving fails", async () => {
    await on();
    getDb().prepare("UPDATE outreach_approval_marker SET setting = 'broken'").run();
    writeConfig({ ...EXAMPLE, profile: {} });
    await expect(on()).rejects.toThrow("failed validation");
    writeConfig(EXAMPLE);
    expect(() => approvalOn(loadConfig())).toThrow("Nothing is sent");
    await run(["on"]);
    expect(approvalOn(loadConfig())).toBe(true);
  });

  it("explains itself when it is called wrongly", async () => {
    await expect(run([])).rejects.toThrow("Say on, off");
    await expect(run(["on"])).rejects.toThrow("Give --person");
    await expect(run(["on", "--contracts", "yes"])).rejects.toThrow("--contracts send");
    await expect(run(["release", "x"])).rejects.toThrow("Say on, off");
    await expect(run(["drop", "7"])).rejects.toThrow("no reply with the number 7");
    expect(await run(["held"])).toBe("No replies are held.");
  });
});
