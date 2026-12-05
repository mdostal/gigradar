import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { registerBuiltinAtsDrivers, resolveAnswers, resolveAtsDriver, runApplyItem, smartRecruitersDriver } from "../../index.js";
import { createFixtureActuator } from "../../testing/fixture-actuator.js";

const ATS_URL = "https://jobs.smartrecruiters.com/oneclick-ui/company/ExampleRobotics/publication/123";
const BOARD_URL = "https://www.linkedin.com/jobs/view/123/";
const fixture = (name: string) => readFileSync(new URL(`../__fixtures__/smartrecruiters/${name}.html`, import.meta.url), "utf8");

const application = fixture("application");
const confirmation = fixture("confirmation");
const inDialog = (html: string) => html.replace("<body>", '<body><form><button type="submit">Search</button></form><dialog open>').replace("</body>", "</dialog></body>");
const filledApplication = application
  .replace('id="salary"', 'id="salary" value="185000"')
  .replace('id="robotics-start"', 'id="robotics-start" value="2020-02-29"')
  .replace('id="robotics-end"', 'id="robotics-end" value="2022-06"')
  .replace('id="logistics-start"', 'id="logistics-start" value="2022-07-01"');

const facts = [
  { question: "What is your desired annual salary (USD)?", answer: "$185,000 USD", topic: "annual salary" },
  { question: "Example Robotics — Systems Engineer: Start date", answer: "2020-02-29", topic: "robotics start" },
  { question: "Example Robotics — Systems Engineer: End date", answer: "2022-06", topic: "robotics end" },
  { question: "Sample Logistics — Staff Engineer: Start date", answer: "2022-07-01", topic: "logistics start" },
];

function setup(options: { dialog?: boolean; answers?: typeof facts; filled?: string } = {}) {
  registerBuiltinAtsDrivers();
  const wrap = options.dialog ? inDialog : (html: string) => html;
  const actuator = createFixtureActuator({
    initial: "application",
    states: { application: wrap(application), filled: wrap(options.filled ?? filledApplication), confirmation: wrap(confirmation) },
    checkSelectors: true,
    transition: (_state, action) => {
      if (action.questionId === "logistics-start") return "filled";
      if (action.type === "click" && action.questionId === "") return "confirmation";
      return undefined;
    },
  });
  const decideSubmit = vi.fn(() => ({ allowed: true, reasons: [] }));
  const onNeedsAnswer = vi.fn();
  const run = () => runApplyItem(
    { gigKey: "invented-gig", url: options.dialog ? BOARD_URL : ATS_URL },
    {
      actuator,
      resolveDriver: resolveAtsDriver,
      discoverDriverOnPage: options.dialog,
      decideSubmit,
      onNeedsAnswer,
      knowledge: { profile: {}, recall: () => options.answers ?? facts },
      settle: { attempts: 1 },
    },
  );
  return { actuator, decideSubmit, onNeedsAnswer, run };
}

describe("SmartRecruiters applications", () => {
  it("recognizes posting and application URLs and requires a SmartRecruiters action in a board dialog", () => {
    registerBuiltinAtsDrivers();
    expect(resolveAtsDriver(ATS_URL)?.id).toBe("smartrecruiters");
    expect(resolveAtsDriver("https://jobs.smartrecruiters.com/ExampleRobotics/123")?.id).toBe("smartrecruiters");
    expect(resolveAtsDriver("https://jobs.smartrecruiters.com.example.org/ExampleRobotics/123")).toBeUndefined();
    expect(resolveAtsDriver(BOARD_URL, application)).toBeUndefined();
    expect(resolveAtsDriver(BOARD_URL, inDialog(application))?.id).toBe("smartrecruiters");
  });

  it.each([false, true])("fills saved facts and observes confirmation (dialog=%s)", async (dialog) => {
    const { actuator, run } = setup({ dialog });
    expect(await run()).toMatchObject({
      status: "submitted",
      driverId: "smartrecruiters",
      confirmation: "Thank you for your application!",
    });
    expect(actuator.performed.map((action) => "value" in action ? [action.type, action.questionId, action.value] : [action.type])).toEqual([
      ["type-digits", "salary", "185000"],
      ["type", "robotics-start", "2020-02-29"],
      ["type", "robotics-end", "2022-06"],
      ["type", "logistics-start", "2022-07-01"],
      ["click"],
    ]);
  });

  it("asks for the missing position's date and never reuses the other position's date", async () => {
    const { actuator, decideSubmit, onNeedsAnswer, run } = setup({ answers: facts.slice(0, 3) });
    expect(await run()).toMatchObject({ status: "needs-answer", submitAttempted: false });
    expect(onNeedsAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ label: "Start date", exactAnswerLabel: facts[3]?.question }),
      expect.anything(),
    );
    expect(actuator.performed).toEqual([]);
    expect(decideSubmit).not.toHaveBeenCalled();
  });

  it("strips a named unit only when the question asks for that unit", () => {
    const label = "How many years of experience do you have?";
    const form = application.replace(facts[0]!.question, label);
    const salary = smartRecruitersDriver.snapshot(form, ATS_URL).questions.filter((q) => q.id === "salary");
    const resolve = (answer: string) => resolveAnswers(salary, {
      profile: {},
      recall: () => [{ topic: "experience", question: label, answer }],
    });

    expect(resolve("12 years").resolved[0]?.value).toBe("12");
    expect(resolve("12 months").unanswered).toHaveLength(1);
  });

  it("rejects an invalid saved date", async () => {
    const answers = facts.map((fact) => fact.topic === "robotics start" ? { ...fact, answer: "2021-02-29" } : fact);
    expect(await setup({ answers }).run()).toMatchObject({ status: "needs-answer", submitAttempted: false });
  });

  it("rejects a non-digit value held by the form before submit", async () => {
    const filled = filledApplication.replace('value="185000"', 'value="185,000"');
    expect(await setup({ filled }).run()).toMatchObject({ status: "failed", submitAttempted: false });
  });
});
