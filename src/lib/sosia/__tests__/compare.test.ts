import { describe, expect, it } from "vitest";
import { agrees, compareWithSosia, draftRequirements, SOSIA_CONCURRENCY, sosiaCommandClient, sosiaEnvironment, sosiaNote, SosiaUnavailableError, type SosiaClient, type SosiaProof } from "../compare.js";

const answering = (answers: Record<string, SosiaProof>): SosiaClient => ({
  prove: async (skill) => answers[skill] ?? { answer: "unknown" },
});

// A stand-in for `sosia prove <skill>`: prints what the script decides. Never a real twin.
const fakeSosia = (script: string) => [process.execPath, "-e", script, "--"];

describe("agrees", () => {
  it("matches direct with proven, transferable with not proven yet, unknown with unknown", () => {
    expect(agrees("direct", "proven")).toBe(true);
    expect(agrees("cross_knowledge", "not proven yet")).toBe(true);
    expect(agrees("unknown", "unknown")).toBe(true);
    expect(agrees("direct", "not proven yet")).toBe(false);
    expect(agrees("unknown", "proven")).toBe(false);
    expect(agrees("cross_knowledge", "disputed")).toBe(false);
  });
});

describe("draftRequirements", () => {
  it("reads each requirement once, with GigRadar's own status", () => {
    expect(draftRequirements({ coverText: "", answers: {} })).toEqual([]);
    expect(draftRequirements({
      coverText: "", answers: {},
      careerGraph: { direct: ["Kiln Firing"], crossKnowledge: [{ from: "Glazing", to: "Ceramics", rationale: "same studio" }], unknown: ["Welding"] },
    })).toEqual([
      { requirement: "Kiln Firing", status: "direct" },
      { requirement: "Ceramics", status: "cross_knowledge" },
      { requirement: "Welding", status: "unknown" },
    ]);
  });
});

describe("compareWithSosia", () => {
  const requirements = [
    { requirement: "Kiln Firing", status: "direct" as const },
    { requirement: "Ceramics", status: "cross_knowledge" as const },
    { requirement: "Welding", status: "unknown" as const },
  ];

  it("writes down only the answers that differ, and which of them matter", async () => {
    const result = await compareWithSosia(requirements, answering({
      "Kiln Firing": { answer: "not proven yet", link: "sosia:fact/3" },
      Ceramics: { answer: "not proven yet" },
      Welding: { answer: "disputed", link: "sosia:fact/9" },
    }));
    expect(result).toEqual({
      status: "asked",
      asked: 3,
      differences: [
        { requirement: "Kiln Firing", gigradar: "direct", sosia: "not proven yet", link: "sosia:fact/3", matters: true },
        { requirement: "Welding", gigradar: "unknown", sosia: "disputed", link: "sosia:fact/9", matters: true },
      ],
    });
  });

  it("marks a difference that changes no claim as not mattering", async () => {
    const result = await compareWithSosia([{ requirement: "Welding", status: "unknown" }], answering({ Welding: { answer: "not proven yet" } }));
    expect(result).toMatchObject({ differences: [{ matters: false }] });
  });

  it("is unavailable when no question is answered", async () => {
    const failing: SosiaClient = { prove: async () => { throw new Error("boom"); } };
    const result = await compareWithSosia(requirements, failing);
    expect(result).toEqual({ status: "unavailable", reason: "it could not be asked" });
    expect(sosiaNote(result)).toEqual({ asked: 0, differences: 0, note: "Sosia did not answer (it could not be asked). GigRadar used its own answer." });
  });

  it("keeps the answers that came back when one question fails, and says how many did not", async () => {
    const failing: SosiaClient = {
      prove: async (skill) => {
        if (skill === "Ceramics") throw new SosiaUnavailableError("timed out after 200 ms");
        return { answer: skill === "Kiln Firing" ? "not proven yet" : "unknown" };
      },
    };
    const result = await compareWithSosia(requirements, failing);
    expect(result).toEqual({
      status: "asked", asked: 2, unanswered: 1, reason: "timed out after 200 ms",
      differences: [{ requirement: "Kiln Firing", gigradar: "direct", sosia: "not proven yet", matters: true }],
    });
    expect(sosiaNote(result)).toEqual({
      asked: 2, differences: 1, note: "Sosia answered 2 of 3 questions (timed out after 200 ms). GigRadar used its own answer.",
    });
  });

  it(`asks at most ${SOSIA_CONCURRENCY} at once, and stops asking after a failure`, async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ requirement: `Skill ${i}`, status: "unknown" as const }));
    let inFlight = 0;
    let most = 0;
    const asked: string[] = [];
    const slow: SosiaClient = {
      prove: async (skill) => {
        asked.push(skill);
        most = Math.max(most, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return { answer: "unknown" };
      },
    };
    await expect(compareWithSosia(many, slow)).resolves.toMatchObject({ status: "asked", asked: 12 });
    expect(most).toBe(SOSIA_CONCURRENCY);

    asked.length = 0;
    const down: SosiaClient = { prove: async (skill) => { asked.push(skill); throw new SosiaUnavailableError("the configured command was not found"); } };
    await expect(compareWithSosia(many, down)).resolves.toEqual({ status: "unavailable", reason: "the configured command was not found" });
    expect(asked.length).toBe(SOSIA_CONCURRENCY);
  });
});

describe("sosiaCommandClient", () => {
  it("runs `<command> prove -- <skill>` and reads its JSON, even for a skill that starts with a dash", async () => {
    const client = sosiaCommandClient({
      enabled: true,
      command: fakeSosia(`const [cmd, sep, skill] = process.argv.slice(-3); console.log(JSON.stringify({ answer: cmd === "prove" && sep === "--" && skill.endsWith("Kiln Firing") ? "proven" : "unknown", link: "sosia:fact/1" }))`),
    });
    await expect(client.prove("Kiln Firing")).resolves.toEqual({ answer: "proven", link: "sosia:fact/1" });
    await expect(client.prove("-Kiln Firing")).resolves.toEqual({ answer: "proven", link: "sosia:fact/1" });
  });

  it("stops waiting on time and kills a command that ignores SIGTERM, with its children", async () => {
    const stubborn = fakeSosia(`
      process.on("SIGTERM", () => {});
      require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "inherit" });
      setInterval(() => {}, 1000);
    `);
    const started = Date.now();
    await expect(sosiaCommandClient({ enabled: true, command: stubborn, timeoutMs: 300 }).prove("Kiln Firing")).rejects.toThrow("timed out after 300 ms");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("passes only what the command needs from the environment", async () => {
    const env = sosiaEnvironment({ env: ["EXTRA_FOR_SOSIA"] }, {
      PATH: "/bin", HOME: "/home/pat", SOSIA_HOME: "/twin", EXTRA_FOR_SOSIA: "1", ANTHROPIC_API_KEY: "fake-key", GIGRADAR_SECRET: "fake",
    });
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/pat", SOSIA_HOME: "/twin", EXTRA_FOR_SOSIA: "1" });

    process.env.GIGRADAR_TEST_SECRET = "fake-secret";
    try {
      const client = sosiaCommandClient({
        enabled: true,
        command: fakeSosia(`console.log(JSON.stringify({ answer: process.env.GIGRADAR_TEST_SECRET === undefined ? "proven" : "unknown" }))`),
      });
      await expect(client.prove("Kiln Firing")).resolves.toEqual({ answer: "proven" });
    } finally {
      delete process.env.GIGRADAR_TEST_SECRET;
    }
  });

  it("says why when the command is missing, slow, failing or unreadable, without repeating its output", async () => {
    const ask = (command: string[], timeoutMs?: number) => sosiaCommandClient({ enabled: true, command, ...(timeoutMs ? { timeoutMs } : {}) }).prove("Kiln Firing");
    await expect(ask(["/nonexistent/sosia-for-tests"])).rejects.toThrow("the configured command was not found");
    await expect(ask(fakeSosia("setTimeout(() => {}, 10000)"), 200)).rejects.toThrow("timed out after 200 ms");
    await expect(ask(fakeSosia("console.error('private words'); process.exit(3)"))).rejects.toThrow("the command exited with code 3");
    await expect(ask(fakeSosia("console.log('private words')"))).rejects.toThrow("it returned an answer GigRadar could not read");
  });
});

describe("Config.sosia", () => {
  it("needs a command, and is strict", async () => {
    const { ConfigSchema } = await import("../../config/schema.js");
    const sosia = ConfigSchema.shape.sosia;
    expect(sosia.safeParse({ enabled: true, command: ["node", "cli.ts"], timeoutMs: 2000 }).success).toBe(true);
    expect(sosia.safeParse({ enabled: true, command: [] }).success).toBe(false);
    expect(sosia.safeParse({ enabled: true, command: ["sosia"], home: "/somewhere" }).success).toBe(false);
    expect(sosia.safeParse({ enabled: true }).success).toBe(false);
    expect(sosia.safeParse({ enabled: false }).success).toBe(true);
    expect(sosia.safeParse({ enabled: true, command: ["sosia"], env: ["SOSIA_EXTRA", "XDG_DATA_HOME"] }).success).toBe(true);
    expect(sosia.safeParse({ enabled: true, command: ["sosia"], env: ["NOT A NAME"] }).success).toBe(false);
  });
});
