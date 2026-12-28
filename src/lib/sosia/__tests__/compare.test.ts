import { describe, expect, it } from "vitest";
import { agrees, compareWithSosia, draftRequirements, sosiaCommandClient, sosiaNote, type SosiaClient, type SosiaProof } from "../compare.js";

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

  it("is unavailable when any question fails, and compares nothing", async () => {
    const failing: SosiaClient = { prove: async (skill) => { if (skill === "Ceramics") throw new Error("boom"); return { answer: "proven" }; } };
    const result = await compareWithSosia(requirements, failing);
    expect(result).toEqual({ status: "unavailable", reason: "it could not be asked" });
    expect(sosiaNote(result)).toEqual({ asked: 0, differences: 0, note: "Sosia did not answer (it could not be asked). GigRadar used its own answer." });
  });
});

describe("sosiaCommandClient", () => {
  it("runs `<command> prove <skill>` and reads its JSON", async () => {
    const client = sosiaCommandClient({
      enabled: true,
      command: fakeSosia(`const [cmd, skill] = process.argv.slice(-2); console.log(JSON.stringify({ skill, answer: cmd === "prove" && skill === "Kiln Firing" ? "proven" : "unknown", link: "sosia:fact/1" }))`),
    });
    await expect(client.prove("Kiln Firing")).resolves.toEqual({ answer: "proven", link: "sosia:fact/1" });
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
  });
});
