import { describe, expect, it } from "vitest";
import { assertActionResolves, createFixtureActuator } from "../testing/fixture-actuator.js";
import type { FillAction } from "../types.js";

const HTML = `<html><body><form id="f">
  <input id="first" type="text" />
  <fieldset id="shift"><legend>Days</legend><label><input type="checkbox" name="s" /> Days</label><label><input type="checkbox" name="s" /> Nights</label></fieldset>
  <div class="select__control"><input id="lang" role="combobox" /></div>
</form></body></html>`;
const OPEN = HTML.replace("</form>", '<div id="react-select-lang-listbox" role="listbox"><div role="option">Go</div><div role="option">Rust</div></div></form>');

const type: FillAction = { type: "type", questionId: "first", selector: '[id="first"]', value: "Alex" };
const open: FillAction = { type: "click", questionId: "lang", selector: '.select__control:has([id="lang"])' };
const pick = (optionText: string): FillAction => ({ type: "click-option", questionId: "lang", selector: '[id="react-select-lang-listbox"]', optionText });

describe("assertActionResolves", () => {
  it("accepts an action whose selector matches an element", () => {
    expect(() => assertActionResolves(HTML, type, undefined)).not.toThrow();
    expect(() => assertActionResolves(HTML, open, type)).not.toThrow();
  });

  it("refuses a selector that matches nothing, or is not a selector", () => {
    expect(() => assertActionResolves(HTML, { ...type, selector: '[id="frist"]' }, undefined)).toThrow(/matches nothing.*\[id="frist"\]/);
    expect(() => assertActionResolves(HTML, { ...type, selector: "[[" }, undefined)).toThrow(/fixture actuator/);
  });

  it("checks a click-option text against the options the container renders", () => {
    expect(() => assertActionResolves(OPEN, pick("Rust"), open)).not.toThrow();
    expect(() => assertActionResolves(OPEN, pick("Ruby"), open)).toThrow(/no option "Ruby".*rendered: Go \| Rust/);
    expect(() => assertActionResolves(HTML, { type: "click-option", questionId: "shift", selector: '[id="shift"]', optionText: "Nights" }, undefined)).not.toThrow();
    expect(() => assertActionResolves(HTML, { type: "click-option", questionId: "shift", selector: '[id="shift"]', optionText: "Evenings" }, undefined)).toThrow(/no option "Evenings"/);
  });

  it("lets a click-option follow the click that opens its menu, since a static fixture cannot render it", () => {
    expect(() => assertActionResolves(HTML, pick("Go"), open)).not.toThrow();
    expect(() => assertActionResolves(HTML, pick("Go"), type)).toThrow(/matches nothing/);
    expect(() => assertActionResolves(HTML, pick("Go"), undefined)).toThrow(/matches nothing/);
  });
});

describe("createFixtureActuator with checkSelectors", () => {
  it("throws on an action a browser could not perform on the current state, and records nothing for it", async () => {
    const actuator = createFixtureActuator({ states: { form: HTML }, initial: "form", checkSelectors: true });
    await actuator.open("https://jobs.example.com/apply/1");

    await actuator.perform(type);
    await expect(actuator.perform({ ...type, selector: "#missing" })).rejects.toThrow(/matches nothing in state "form"/);

    expect(actuator.performed).toEqual([type]);
  });

  it("checks against the state the page is in after a transition", async () => {
    const actuator = createFixtureActuator({
      states: { form: HTML, open: OPEN },
      initial: "form",
      checkSelectors: true,
      transition: (state, action) => (state === "form" && action.type === "click" ? "open" : undefined),
    });
    await actuator.open("https://jobs.example.com/apply/1");

    await actuator.perform(open);
    await expect(actuator.perform(pick("Ruby"))).rejects.toThrow(/no option "Ruby"/);
    await actuator.perform(pick("Go"));

    expect(actuator.performed).toEqual([open, pick("Go")]);
  });
});
