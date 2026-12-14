import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { registerBuiltinAtsDrivers } from "../../register-builtin.js";
import { resolveAtsDriver } from "../../registry.js";
import { runApplyItem } from "../../run.js";
import { createFixtureActuator } from "../../testing/fixture-actuator.js";
import type { FillAction } from "../../types.js";
import { indeedDriver, zipRecruiterDriver } from "../job-board-apply.js";

// Indeed Apply and ZipRecruiter 1-Click (PANT-1963). Every page, employer
// and person here is invented; no browser and no network.
const INDEED_URL = "https://www.indeed.com/viewjob?jk=a1b2c3d4e5f60718";
const ZIP_URL = "https://www.ziprecruiter.com/c/Globex/Job/Head-of-Data/-in-Remote?jid=AbCd1234EfGh";
const fixture = (board: string, name: string) => readFileSync(new URL(`../__fixtures__/${board}/${name}.html`, import.meta.url), "utf8");
const replaceAll = (html: string, pairs: [string, string][]) => pairs.reduce((out, [from, to]) => {
  if (!out.includes(from)) throw new Error(`fixture has no ${from}`);
  return out.replace(from, to);
}, html);

const indeed = Object.fromEntries(["posting", "offsite", "contact", "resume", "questions", "review", "confirmation", "applied", "closed"].map((n) => [n, fixture("indeed", n)]));
const indeedFilled: Record<string, string> = {
  "contact-filled": replaceAll(indeed.contact!, [
    ['id="first-name"', 'id="first-name" value="Avery"'],
    ['id="last-name"', 'id="last-name" value="Example"'],
    ['id="email"', 'id="email" value="avery@example.org"'],
    ['id="phone"', 'id="phone" value="555-0100"'],
  ]),
  "resume-filled": indeed.resume!,
  "questions-filled": replaceAll(indeed.questions!, [
    ['id="authorized-yes"', 'id="authorized-yes" checked'],
    ['id="sponsorship-no"', 'id="sponsorship-no" checked'],
  ]),
};
const INDEED_NEXT: Record<string, string> = {
  posting: "contact",
  "contact-filled": "resume",
  "resume-filled": "questions",
  "questions-filled": "review",
  review: "confirmation",
};

const zip = Object.fromEntries(["posting-1click", "posting-apply", "questions", "offsite", "confirmation", "applied"].map((n) => [n, fixture("ziprecruiter", n)]));
const zipFilled: Record<string, string> = {
  "questions-filled": replaceAll(zip.questions!, [['id="authorized-yes"', 'id="authorized-yes" checked']]),
};
const ZIP_NEXT: Record<string, string> = {
  "posting-1click": "confirmation",
  "posting-apply": "questions",
  "questions-filled": "confirmation",
};

const SAVED = [
  { topic: "authorized", question: "Are you legally authorized to work in the United States?", answer: "Yes" },
  { topic: "sponsorship", question: "Will you now or in the future require visa sponsorship?", answer: "No" },
];

function replay(opts: {
  url: string;
  pages: Record<string, string>;
  filled: Record<string, string>;
  next: Record<string, string>;
  initial: string;
  saved?: typeof SAVED;
  allowed?: boolean;
}) {
  const actuator = createFixtureActuator({
    states: { ...opts.pages, ...opts.filled },
    initial: opts.initial,
    checkSelectors: true,
    transition(state, action: FillAction) {
      if (action.type === "click" && !action.questionId) return opts.next[state];
      return opts.filled[`${state}-filled`] !== undefined ? `${state}-filled` : undefined;
    },
  });
  const decideSubmit = vi.fn(() => ({ allowed: opts.allowed ?? true, reasons: opts.allowed === false ? ["submit policy: on-approval"] : [] }));
  const onNeedsAnswer = vi.fn();
  const result = runApplyItem({ gigKey: "board-gig", url: opts.url, resume: { id: "example-cv", fileRef: "/fixtures/avery-example.pdf" } }, {
    resolveDriver: resolveAtsDriver,
    actuator,
    knowledge: {
      profile: { firstName: "Avery", lastName: "Example", email: "avery@example.org", phone: "555-0100" },
      recall: () => opts.saved ?? SAVED,
    },
    decideSubmit,
    onNeedsAnswer,
    settle: { attempts: 1 },
  });
  return { result, actuator, decideSubmit, onNeedsAnswer };
}

const indeedReplay = (o: Partial<Parameters<typeof replay>[0]> = {}) =>
  replay({ url: INDEED_URL, pages: indeed, filled: indeedFilled, next: INDEED_NEXT, initial: "posting", ...o });
const zipReplay = (o: Partial<Parameters<typeof replay>[0]> = {}) =>
  replay({ url: ZIP_URL, pages: zip, filled: zipFilled, next: ZIP_NEXT, initial: "posting-1click", ...o });

describe("job board apply drivers: routing", () => {
  registerBuiltinAtsDrivers();

  it("routes board listings and apply flows to the board's driver, and nothing else", () => {
    expect(resolveAtsDriver(INDEED_URL)?.id).toBe("indeed");
    expect(resolveAtsDriver("https://smartapply.indeed.com/beta/indeedapply/form/contact-info")?.id).toBe("indeed");
    expect(resolveAtsDriver(ZIP_URL)?.id).toBe("ziprecruiter");
    expect(resolveAtsDriver("https://www.ziprecruiter.com/k/l/AAZZ998877yy")?.id).toBe("ziprecruiter");
    expect(resolveAtsDriver("https://www.indeed.com/jobs?q=cto")).toBeUndefined();
    expect(resolveAtsDriver("http://www.indeed.com/viewjob?jk=a1b2c3d4e5f60718")).toBeUndefined();
    expect(resolveAtsDriver("https://www.indeed.com.example.org/viewjob?jk=a1b2c3d4e5f60718")).toBeUndefined();
    expect(resolveAtsDriver("https://www.ziprecruiter.com/candidate/my-jobs")).toBeUndefined();
  });
});

describe("Indeed Apply", () => {
  registerBuiltinAtsDrivers();

  it("reads the posting's Indeed Apply button and each step's questions", () => {
    expect(indeedDriver.snapshot(indeed.posting!, INDEED_URL)).toMatchObject({ state: "form", step: "posting", advance: { selector: '[id="indeedApplyButton"]' } });
    const resume = indeedDriver.snapshot(indeed.resume!, INDEED_URL);
    expect(resume.questions.map(({ label, kind, required }) => [label, kind, required])).toEqual([
      ["Resume", "file", true],
      ["Email me job alerts for similar jobs", "consent", false],
    ]);
    expect(indeedDriver.snapshot(indeed.review!, INDEED_URL)).toMatchObject({ submit: { selector: '[id="submit-application"]' } });
  });

  it("fills every step from memory and submits once, through the submit decision", async () => {
    const { result, actuator, decideSubmit, onNeedsAnswer } = indeedReplay();
    expect(await result).toMatchObject({ status: "submitted", driverId: "indeed", confirmation: "Your application has been submitted!", resumeUsed: "example-cv", submitAttempted: true });
    expect(decideSubmit).toHaveBeenCalledOnce();
    expect(onNeedsAnswer).not.toHaveBeenCalled();
    expect(actuator.visited).toEqual(["posting", "contact", "contact-filled", "resume", "resume-filled", "questions", "questions-filled", "review", "confirmation"]);
    expect(actuator.performed).toContainEqual(expect.objectContaining({ type: "upload", questionId: "resume" }));
    expect(actuator.performed).toContainEqual(expect.objectContaining({ questionId: "sponsorship", optionText: "No" }));
    expect(actuator.performed.filter((a) => a.questionId === "job-alerts")).toEqual([{ type: "check", questionId: "job-alerts", selector: '[id="job-alerts"]', checked: false }]);
    expect(actuator.performed.at(-1)).toEqual({ type: "click", questionId: "", selector: '[id="submit-application"]' });
  });

  it("never clicks submit when the submit policy says no", async () => {
    const { result, actuator, decideSubmit } = indeedReplay({ allowed: false });
    const outcome = await result;
    expect(outcome.submitAttempted).toBe(false);
    expect(outcome.status).not.toBe("submitted");
    expect(decideSubmit).toHaveBeenCalledOnce();
    expect(actuator.performed.some((a) => a.selector === '[id="submit-application"]')).toBe(false);
  });

  it("stops with needs-answer on a question memory lacks, and never submits", async () => {
    const { result, decideSubmit, onNeedsAnswer } = indeedReplay({ saved: SAVED.filter((s) => s.topic !== "sponsorship") });
    expect(await result).toMatchObject({ status: "needs-answer", submitAttempted: false });
    expect(onNeedsAnswer).toHaveBeenCalledWith(expect.objectContaining({ label: "Will you now or in the future require visa sponsorship?" }), expect.anything());
    expect(decideSubmit).not.toHaveBeenCalled();
  });

  it("refuses a posting that applies on the employer's site", async () => {
    expect(() => indeedDriver.snapshot(indeed.offsite!, INDEED_URL)).toThrow(/employer's own site/);
    const { result, actuator, decideSubmit } = indeedReplay({ initial: "offsite" });
    expect((await result).status).toBe("failed");
    expect(actuator.performed).toEqual([]);
    expect(decideSubmit).not.toHaveBeenCalled();
  });

  it("reads an already-applied posting as a duplicate it never applies to again, and an expired one as closed", async () => {
    expect(indeedDriver.snapshot(indeed.applied!, INDEED_URL).state).toBe("already-applied");
    const applied = indeedReplay({ initial: "applied" });
    expect((await applied.result).status).not.toBe("submitted");
    expect(applied.actuator.performed).toEqual([]);
    expect(applied.decideSubmit).not.toHaveBeenCalled();
    expect(indeedDriver.snapshot(indeed.closed!, INDEED_URL).state).toBe("closed");
  });
});

describe("ZipRecruiter 1-Click", () => {
  registerBuiltinAtsDrivers();

  it("1-Click Apply is the posting's submit control", () => {
    expect(zipRecruiterDriver.snapshot(zip["posting-1click"]!, ZIP_URL)).toMatchObject({ state: "form", step: "posting", submit: { selector: '[id="one-click"]' }, questions: [] });
  });

  it("blocks blind 1-Click Apply when no review step or resume verification occurred", async () => {
    const { result, actuator, decideSubmit } = zipReplay();
    const outcome = await result;
    expect(outcome).toMatchObject({ status: "failed", driverId: "ziprecruiter", submitAttempted: false });
    expect(outcome.reasons.join(" ")).toMatch(/1-Click Apply/i);
    expect(decideSubmit).not.toHaveBeenCalled();
    expect(actuator.performed).toEqual([]);
  });

  it("never clicks 1-Click Apply when the submit policy says no", async () => {
    const { result, actuator } = zipReplay({ allowed: false });
    expect((await result).submitAttempted).toBe(false);
    expect(actuator.performed).toEqual([]);
  });

  it("answers ZipRecruiter's own apply form from memory, declining the partner opt-in", async () => {
    const { result, actuator, decideSubmit } = zipReplay({ url: "https://www.ziprecruiter.com/k/l/AAZZ998877yy", initial: "posting-apply" });
    expect(await result).toMatchObject({ status: "submitted", submitAttempted: true });
    expect(decideSubmit).toHaveBeenCalledOnce();
    expect(actuator.performed).toContainEqual(expect.objectContaining({ questionId: "authorized", optionText: "Yes" }));
    expect(actuator.performed).toContainEqual({ type: "check", questionId: "partner-offers", selector: '[id="partner-offers"]', checked: false });
    expect(actuator.performed.at(-1)).toEqual({ type: "click", questionId: "", selector: '[id="submit-application"]' });
  });

  it("blocks submission when ZipRecruiter's form does not show the chosen resume", async () => {
    const resume = { id: "example-cv", fileRef: "/fixtures/avery-example.pdf" };
    const withoutResume = zip.questions!.replace(/<p>Resume:.*?<\/p>/, "");
    const form = zipRecruiterDriver.snapshot(withoutResume, "https://www.ziprecruiter.com/candidate/apply/1");
    expect(zipRecruiterDriver.reviewErrors?.(form, resume)).toEqual(
      expect.arrayContaining([expect.stringMatching(/does not show exactly the chosen resume/i)]),
    );
  });

  it("blocks submission when Indeed's review step omits the resume filename", async () => {
    const resume = { id: "example-cv", fileRef: "/fixtures/avery-example.pdf" };
    const withoutResume = indeed.review!.replace(/<span[^>]*class="resume-file"[^>]*>.*?<\/span>/, "");
    const form = indeedDriver.snapshot(withoutResume, "https://smartapply.indeed.com/beta/indeedapply/form/review");
    expect(indeedDriver.reviewErrors?.(form, resume)).toEqual(
      expect.arrayContaining([expect.stringMatching(/does not show exactly the chosen resume/i)]),
    );
  });

  it("refuses an off-site posting and never re-applies to one already applied to", async () => {
    expect(() => zipRecruiterDriver.snapshot(zip.offsite!, ZIP_URL)).toThrow(/employer's own site/);
    expect(zipRecruiterDriver.snapshot(zip.applied!, ZIP_URL).state).toBe("already-applied");
    const { result, actuator } = zipReplay({ initial: "applied" });
    expect((await result).status).not.toBe("submitted");
    expect(actuator.performed).toEqual([]);
  });
});
