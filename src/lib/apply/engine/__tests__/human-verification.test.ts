// PANT-1867: a CAPTCHA, a Cloudflare check or an emailed security code
// always goes to the person. These tests pin that the engine stops on every
// challenge fixture, wherever in the attempt it shows (on open, after the
// fill, after the submit click): it reports needs-human with the kind,
// performs no further action on the page, never clicks submit past a
// challenge, and leaves the filled page open when it is handed to a person.
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ApplyKnowledge } from "../answers.js";
import { registerBuiltinAtsDrivers } from "../register-builtin.js";
import { resolveAtsDriver } from "../registry.js";
import { runApplyItem, type ApplyDeps, type ApplyItem } from "../run.js";
import { createFixtureActuator } from "../testing/fixture-actuator.js";
import type { FillAction, HumanVerificationKind } from "../types.js";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "drivers", "__fixtures__");
const fixture = (rel: string): string => readFileSync(path.join(FIXTURES, `${rel}.html`), "utf8");
const withChallenge = (page: string, challenge: string): string => page.replace("</body>", `${challenge}</body>`);

// --- Greenhouse: the full form, so the fill really runs before a challenge shows.
const GH_URL = "https://job-boards.greenhouse.io/examplerobotics/jobs/4000001";
const GH_FORM = fixture("greenhouse/application-form");
const GH_OPEN = fixture("greenhouse/application-form-select-open");
const GH_FILLED = fixture("greenhouse/application-form-filled");
const GH_SUBMIT = '[id="application-form"] [type="submit"]';
const isSubmit = (a: FillAction): boolean => a.type === "click" && a.selector === GH_SUBMIT;

const SAVED = [
  { topic: "work-authorization", question: "Are you legally authorized to work in the United States?", answer: "Yes" },
  { topic: "visa-sponsorship", question: "Will you now or in the future require visa sponsorship?", answer: "No" },
  {
    topic: "why-example-robotics",
    question: "Why do you want to work at Example Robotics?",
    answer: "I have run warehouse automation platforms for six years and want to do it at robot scale.",
  },
  { topic: "salary-expectation", question: "What are your salary expectations in USD? (numbers only)", answer: "$185,000" },
  { topic: "production-languages", question: "Which of these languages have you used in production?", answer: "Go; TypeScript" },
  { topic: "offices", question: "Which of our offices could you work from?", answer: "Remote only" },
  { topic: "example-robotics-privacy", question: "Candidate privacy I agree to the Example Robotics candidate privacy policy", answer: "Yes" },
];
const KNOWLEDGE: ApplyKnowledge = {
  profile: { firstName: "Alex", lastName: "Rivera", email: "alex@example.com", phone: "+1 555 0100", linkedin: "https://www.linkedin.com/in/alex-rivera-example" },
  recall: () => SAVED,
};
const GH_ITEM: ApplyItem = {
  gigKey: "greenhouse:4000001",
  url: GH_URL,
  company: "Example Robotics",
  role: "Staff Platform Engineer",
  resume: { id: "resume-platform", fileRef: "/files/alex-rivera-resume.pdf" },
};

/** Every challenge fixture, as the page that shows it in place of (or over) the Greenhouse form. */
const CHALLENGES: ReadonlyArray<{ name: string; kind: HumanVerificationKind; page: (base: string) => string }> = [
  { name: "reCAPTCHA", kind: "recaptcha", page: (base) => withChallenge(base, fixture("challenges/recaptcha")) },
  { name: "hCaptcha", kind: "hcaptcha", page: (base) => withChallenge(base, fixture("challenges/hcaptcha")) },
  { name: "Cloudflare", kind: "cloudflare", page: (base) => withChallenge(base, fixture("challenges/cloudflare")) },
  { name: "emailed security code", kind: "security-code", page: () => fixture("greenhouse/security-code") },
];

/**
 * A Greenhouse attempt where the page turns into `challenge` at `when`.
 * The dropdown opens its menu when clicked; the page shows the filled form
 * once the consent is checked, and the submit click lands on whatever
 * `afterSubmit` names.
 */
function greenhouse(when: "open" | "after-fill" | "after-submit", challenge: string, over: Partial<ApplyDeps> = {}) {
  const actuator = createFixtureActuator({
    checkSelectors: true,
    states: { form: GH_FORM, open: GH_OPEN, filled: GH_FILLED, challenge },
    initial: when === "open" ? "challenge" : "form",
    transition(state, action) {
      if (state === "challenge") throw new Error(`the engine acted on a challenge page: ${action.type} ${action.selector}`);
      if (state === "form" && action.type === "click" && action.questionId === "question_1004") return "open";
      if (state === "open" && action.type === "click-option") return "form";
      if (state === "form" && action.type === "check") return when === "after-fill" ? "challenge" : "filled";
      if (state === "filled" && isSubmit(action)) return "challenge";
      return undefined;
    },
  });
  const decideSubmit = vi.fn(() => ({ allowed: true, reasons: [] }));
  const deps: ApplyDeps = {
    resolveDriver: (url) => {
      registerBuiltinAtsDrivers();
      return resolveAtsDriver(url);
    },
    actuator,
    knowledge: KNOWLEDGE,
    decideSubmit,
    settle: { attempts: 2, delayMs: 0, sleep: async () => {} },
    ...over,
  };
  return { actuator, deps, decideSubmit };
}

describe.each(CHALLENGES)("the engine stops on a $name challenge", ({ kind, page }) => {
  it("on open: needs-human with the kind, nothing performed, nothing submitted", async () => {
    const { actuator, deps, decideSubmit } = greenhouse("open", page(GH_FORM));

    const result = await runApplyItem(GH_ITEM, deps);

    expect(result.status).toBe("needs-human");
    expect(result.humanVerification?.kind).toBe(kind);
    expect(result.submitAttempted).toBe(false);
    expect(actuator.performed).toEqual([]);
    expect(decideSubmit).not.toHaveBeenCalled();
    // Not handed to anyone: the engine closes the page as it always does.
    expect(actuator.closed).toBe(1);
  });

  it("after the fill: stops before the submit decision, with the form left filled", async () => {
    const { actuator, deps, decideSubmit } = greenhouse("after-fill", page(GH_FILLED));

    const result = await runApplyItem(GH_ITEM, deps);

    expect(result.status).toBe("needs-human");
    expect(result.humanVerification?.kind).toBe(kind);
    expect(result.submitAttempted).toBe(false);
    expect(actuator.performed.length).toBeGreaterThan(0);
    expect(actuator.performed.some(isSubmit)).toBe(false);
    expect(actuator.performed.at(-1)?.type).toBe("check");
    expect(decideSubmit).not.toHaveBeenCalled();
    expect(actuator.state).toBe("challenge");
  });

  it("after the submit click: needs-human with the submit recorded as attempted, and no further action", async () => {
    const { actuator, deps } = greenhouse("after-submit", page(GH_FILLED));

    const result = await runApplyItem(GH_ITEM, deps);

    expect(result.status).toBe("needs-human");
    expect(result.humanVerification?.kind).toBe(kind);
    expect(result.submitAttempted).toBe(true);
    expect(actuator.performed.filter(isSubmit)).toHaveLength(1);
    expect(isSubmit(actuator.performed.at(-1)!)).toBe(true);
  });

  it("hands the live page to a person and does not close it when the hand-off takes it", async () => {
    const handOff = vi.fn((..._args: unknown[]) => true);
    const { actuator, deps } = greenhouse("after-fill", page(GH_FILLED), { handOff });

    const result = await runApplyItem(GH_ITEM, deps);

    expect(handOff).toHaveBeenCalledTimes(1);
    expect(handOff.mock.calls[0]?.[0]).toBe(GH_ITEM);
    expect(handOff.mock.calls[0]?.[1]).toMatchObject({ kind });
    expect(handOff.mock.calls[0]?.[2]).toBe(actuator);
    expect(result.status).toBe("needs-human");
    expect(actuator.closed).toBe(0);
  });

  it("closes the page as usual when the hand-off declines it (headless)", async () => {
    const handOff = vi.fn((..._args: unknown[]) => false);
    const { actuator, deps } = greenhouse("open", page(GH_FORM), { handOff });

    await runApplyItem(GH_ITEM, deps);

    expect(handOff).toHaveBeenCalledTimes(1);
    expect(actuator.closed).toBe(1);
  });
});

describe("the engine stops on the other drivers' challenge fixtures", () => {
  function onOpen(url: string, html: string) {
    const actuator = createFixtureActuator({
      states: { challenge: html },
      initial: "challenge",
      transition: (_state, action) => {
        throw new Error(`the engine acted on a challenge page: ${action.type} ${action.selector}`);
      },
    });
    registerBuiltinAtsDrivers();
    const deps: ApplyDeps = {
      resolveDriver: resolveAtsDriver,
      actuator,
      knowledge: KNOWLEDGE,
      decideSubmit: () => ({ allowed: true, reasons: [] }),
      settle: { attempts: 2, delayMs: 0, sleep: async () => {} },
    };
    return { actuator, run: () => runApplyItem({ ...GH_ITEM, gigKey: "fixture:1", url }, deps) };
  }

  it.each([
    ["Lever hCaptcha", "https://jobs.lever.co/example-robotics/example-posting/apply", withChallenge(fixture("lever/application"), fixture("lever/challenge")), "hcaptcha"],
    ["Workable reCAPTCHA", "https://apply.workable.com/example-observatory/j/A1B2C3D4E5/apply/", fixture("workable/verification"), "recaptcha"],
  ] as const)("%s", async (_name, url, html, kind) => {
    const { actuator, run } = onOpen(url, html);

    const result = await run();

    expect(result).toMatchObject({ status: "needs-human", submitAttempted: false, humanVerification: { kind } });
    expect(actuator.performed).toEqual([]);
  });
});

describe("no code path solves or bypasses a challenge", () => {
  // The engine never fills a challenge's response token, calls a solving
  // service, or drives a challenge frame. Pin it at the source: none of the
  // apply code may name one.
  const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
  const FORBIDDEN = [
    /g-recaptcha-response/i,
    /h-captcha-response/i,
    /cf-turnstile-response/i,
    /2captcha/i,
    /anti-?captcha/i,
    /capsolver/i,
    /capmonster/i,
    /deathbycaptcha/i,
    /nopecha/i,
    /captcha[-_ ]?solv/i,
    /solve[-_ ]?captcha/i,
    /puppeteer-extra-plugin-(recaptcha|stealth)/i,
    /playwright-extra/i,
  ];

  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) return name === "__tests__" || name === "__fixtures__" || name === "node_modules" ? [] : sources(full);
      return /\.(ts|tsx|js|mjs)$/.test(name) ? [full] : [];
    });
  }

  it.each(["lib/apply", "lib/auth", "app/issues", "scheduler"])("src/%s names no solver or response token", (dir) => {
    const files = sources(path.join(SRC, dir));
    expect(files.length).toBeGreaterThan(0);
    const hits = files.flatMap((file) => {
      const text = readFileSync(file, "utf8");
      return FORBIDDEN.filter((re) => re.test(text)).map((re) => `${path.relative(SRC, file)}: ${re}`);
    });
    expect(hits).toEqual([]);
  });

  it("package.json depends on no solver or stealth plugin", () => {
    const pkg = readFileSync(path.join(SRC, "..", "package.json"), "utf8");
    expect(FORBIDDEN.filter((re) => re.test(pkg)).map(String)).toEqual([]);
  });
});
