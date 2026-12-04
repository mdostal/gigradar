import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { applyKnowledgeFromConfig } from "../../../apply-loop.js";
import type { Config } from "../../../../types.js";
import { registerBuiltinAtsDrivers } from "../../register-builtin.js";
import { resolveAtsDriver } from "../../registry.js";
import { runApplyItem } from "../../run.js";
import { createFixtureActuator } from "../../testing/fixture-actuator.js";
import { ateamDriver } from "../ateam.js";

const mission = "https://platform.a.team/mission/000000000000000000000001";
const frame = "https://a.team/mission/000000000000000000000001/apply";
const fixture = (name: string) =>
  readFileSync(new URL(`../__fixtures__/ateam/${name}.html`, import.meta.url), "utf8");

const proposal = fixture("proposal");
const pitch = "I can design the observatory scheduling system.";
const filled = proposal.replace('id="rate"', 'id="rate" value="142.5"').replace("</textarea>", `${pitch}</textarea>`);

async function apply({ ask = true, confirmed = true, allowed = true, redirect = frame } = {}) {
  registerBuiltinAtsDrivers();
  const config = {
    applicationTerms: { hourlyFloor: 83, ...(ask ? { hourlyAsk: 142.5 } : {}) },
  } as Config;
  const knowledge = applyKnowledgeFromConfig(config);
  knowledge.recall = () => [
    { topic: "proposal", question: "Proposal", answer: pitch },
    { topic: "old-rate", question: "Hourly rate (USD)", answer: "83" },
  ];
  const actuator = createFixtureActuator({
    initial: "proposal",
    states: { proposal, filled, confirmed: fixture("confirmation") },
    checkSelectors: true,
    transition: (_state, action, performed) => {
      if (action.type === "click") return confirmed ? "confirmed" : undefined;
      return performed.length === 2 ? "filled" : undefined;
    },
  });
  // The parent page and the form have different origins. The fixture form
  // becomes available only after the engine opens its top-level URL.
  const read = actuator.html;
  const getUrl = actuator.url;
  actuator.html = async () => actuator.opened.length === 1 ? fixture("mission") : read();
  actuator.url = async () => actuator.opened.length === 1 ? getUrl() : redirect;

  const result = await runApplyItem({ gigKey: "invented-mission", url: mission }, {
    actuator, knowledge, resolveDriver: resolveAtsDriver,
    decideSubmit: () => ({ allowed, reasons: [] }), settle: { attempts: 1 },
  });
  return { result, actuator };
}

describe("A.Team mission proposals", () => {
  it("opens the cross-origin proposal directly and fills the configured ask", async () => {
    const { actuator, result } = await apply();
    expect(actuator.opened).toEqual([mission, frame]);
    expect(actuator.performed[0]).toMatchObject({ type: "type", questionId: "rate", value: "142.5" });
    expect(result).toMatchObject({ status: "submitted", driverId: "ateam", confirmation: "A.Team confirmed submission" });
    expect(result.answersUsed).toContainEqual({
      questionId: "rate", label: "Hourly rate (USD)", source: "config:hourlyAsk",
    });
  });

  it("stops for configuration when only a floor and a saved rate exist", async () => {
    const { actuator, result } = await apply({ ask: false });
    expect(result).toMatchObject({ status: "needs-human", submitAttempted: false });
    expect(result.reasons[0]).toContain("applicationTerms.hourlyAsk");
    expect(actuator.performed).toEqual([]);
  });

  it("follows the submit decision and requires confirmation after the click", async () => {
    expect((await apply({ allowed: false })).result).toMatchObject({ status: "filled", submitAttempted: false });
    expect((await apply({ confirmed: false })).result).toMatchObject({ status: "failed", submitAttempted: true });
  });

  it("ignores a foreign iframe and refuses a redirect to a different mission", async () => {
    expect(ateamDriver.embeddedFormUrl?.(fixture("mission").replace("https://a.team/", "https://example.org/"), mission))
      .toBeUndefined();
    const { result, actuator } = await apply({ redirect: frame.replace("000001/apply", "000002/apply") });
    expect(result).toMatchObject({ status: "failed", submitAttempted: false });
    expect(actuator.performed).toEqual([]);
  });
});
