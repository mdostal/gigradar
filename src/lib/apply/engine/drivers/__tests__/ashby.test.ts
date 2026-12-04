import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { registerBuiltinAtsDrivers, resolveAtsDriver, runApplyItem } from "../../index.js";
import { createFixtureActuator } from "../../testing/fixture-actuator.js";
import { ashbyDriver } from "../ashby.js";

const url = "https://jobs.ashbyhq.com/fictional-co/test-role/application";
const listing = url.replace(/\/application$/, "");
const fixture = (name: string) => readFileSync(new URL(`../__fixtures__/ashby/${name}.html`, import.meta.url), "utf8");
const application = fixture("application");
const confirmation = fixture("confirmation");
const sponsorship = "Do you require sponsorship?";
const location = "Which country will you work from?";
const numericQuestion = "How many production migrations have you led?";
const numeric = `
  <div class="ashby-application-form-field-entry">
    <label for="migrations">${numericQuestion}</label>
    <input id="migrations" type="number" required>
  </div>`;

function replay({ country = "Canada", extraField = "", allow = true, optionalLocation = false, itemUrl = url } = {}) {
  const form = optionalLocation
    ? application.replace('for="_systemfield_location" class="_required_fixture"', 'for="_systemfield_location"')
    : application;
  const initial = form.replace("</body>", `${extraField}</body>`);
  const named = initial.replace('required value=""', 'required value="Alex Example"');
  const answered = named.replace('aria-pressed="false" data-option="yes"', 'aria-pressed="true" data-option="yes"');
  const menu = answered.replace('aria-expanded="false"', 'aria-expanded="true" aria-controls="locations"')
    .replace("</body>", '<div role="listbox" id="locations"><div role="option">Canada (Remote)</div><div role="option">Canada</div></div></body>');
  const filled = answered.replace('aria-autocomplete="list" value=""', 'aria-autocomplete="list" value="Canada"');
  const actuator = createFixtureActuator({
    initial: "start",
    states: { start: initial, named, answered, menu, filled, confirmation },
    checkSelectors: true,
    transition(state, action) {
      if (state === "start" && action.type === "type") return "named";
      if (state === "named" && action.type === "click-option" && action.optionText === "Yes") return "answered";
      if (state === "answered" && action.type === "type") return "menu";
      if (state === "menu" && action.type === "click-option") return action.optionText === "Canada" ? "filled" : "answered";
      if (action.type === "click" && (state === "filled" || (optionalLocation && state === "answered"))) return "confirmation";
      return undefined;
    },
  });
  const decideSubmit = vi.fn(() => ({ allowed: allow, reasons: [] }));
  const onNeedsAnswer = vi.fn();
  registerBuiltinAtsDrivers();
  const result = runApplyItem({ gigKey: "test-role", url: itemUrl }, {
    actuator,
    resolveDriver: resolveAtsDriver,
    knowledge: {
      profile: { fullName: "Alex Example" },
      recall(question) {
        const answer = question === sponsorship ? "Yes" : question === location ? country : undefined;
        return answer ? [{ topic: question, question, answer }] : [];
      },
    },
    decideSubmit,
    onNeedsAnswer,
    settle: { attempts: 1 },
  });
  return { actuator, decideSubmit, onNeedsAnswer, result };
}

describe("Ashby driver", () => {
  it("routes application and listing URLs on the official host", async () => {
    const { result, actuator } = replay({ itemUrl: listing });
    expect((await result).driverId).toBe("ashby");
    expect(actuator.opened).toEqual([listing, url]);
    expect(ashbyDriver.matches("https://jobs.ashbyhq.com/fictional-co")).toBe(false);
    expect(ashbyDriver.matches(url.replace(".com", ".com.example.org"))).toBe(false);
    expect(ashbyDriver.matches(url.replace("https", "ftp"))).toBe(false);
  });

  it("reads labels and legends, chooses Yes despite No coming first, and selects the exact typeahead option", async () => {
    expect(ashbyDriver.snapshot(application, url).questions).toMatchObject([
      { label: "Name", required: true },
      { label: sponsorship, required: true, options: ["No", "Yes"] },
      { label: location, required: true, kind: "select" },
    ]);
    const { result, actuator } = replay();
    expect(await result).toMatchObject({ status: "submitted", confirmation: "Application submitted", submitAttempted: true });
    expect(actuator.performed).toMatchObject([
      { type: "type", value: "Alex Example" },
      { type: "click-option", optionText: "Yes" },
      { type: "type", value: "Canada" },
      { type: "click-option", optionText: "Canada" },
      { type: "click", questionId: "" },
    ]);
  });

  it("returns a required typeahead with only partial matches as unanswered", async () => {
    const { result, onNeedsAnswer, decideSubmit } = replay({ country: "Can" });
    expect(await result).toMatchObject({
      status: "needs-answer", submitAttempted: false, unanswered: [{ label: location }],
    });
    expect(onNeedsAnswer).toHaveBeenCalledWith(expect.objectContaining({ label: location }), expect.anything());
    expect(decideSubmit).not.toHaveBeenCalled();
  });

  it("continues past an optional typeahead with no matching option", async () => {
    const { result, onNeedsAnswer } = replay({ country: "Can", optionalLocation: true });
    const outcome = await result;
    expect(outcome).toMatchObject({ status: "submitted", unanswered: [{ label: location }] });
    expect(outcome.answersUsed.map((answer) => answer.label)).not.toContain(location);
    expect(onNeedsAnswer).not.toHaveBeenCalled();
  });

  it("stops on an unknown numeric question with its original label", async () => {
    const { result, actuator, onNeedsAnswer } = replay({ extraField: numeric });
    expect(await result).toMatchObject({
      status: "needs-answer", submitAttempted: false, unanswered: [{ label: numericQuestion, kind: "number" }],
    });
    expect(actuator.performed).toEqual([]);
    expect(onNeedsAnswer).toHaveBeenCalledWith(expect.objectContaining({ label: numericQuestion }), expect.anything());
  });

  it("defers to submit policy and only recognizes confirmation after the form is gone", async () => {
    const { result } = replay({ allow: false });
    expect(await result).toMatchObject({ status: "filled", submitAttempted: false });
    expect(ashbyDriver.snapshot(confirmation, url)).toMatchObject({ state: "confirmation", confirmationText: "Application submitted" });
    expect(ashbyDriver.snapshot(application.replace("</body>", "<h2>Application submitted</h2></body>"), url).state).toBe("form");
  });
});
