import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { BUILTIN_FORMS } from "../builtin.js";
import { loadBuiltinSuite, loadSuite, loadSuites } from "../fixtures.js";

const BUILTIN_FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
import { recallAnswer, referenceFiller } from "../reference-filler.js";
import { runEval, scoreFixture, validateField } from "../score.js";
import type { ApplyRunTrace, CheckId, FormFixture } from "../types.js";

const suite = loadBuiltinSuite();
const { knowledge } = suite;

function fixture(id: string): FormFixture {
  const f = suite.fixtures.find((x) => x.id === id);
  if (!f) throw new Error(`no fixture ${id}`);
  return f;
}

function failing(f: FormFixture, trace: ApplyRunTrace): CheckId[] {
  return scoreFixture(f, knowledge, trace)
    .checks.filter((c) => !c.pass)
    .map((c) => c.check);
}

describe("built-in apply-quality suite", () => {
  it("covers the platforms the 12/3 applications went through", () => {
    const platforms = new Set(suite.fixtures.map((f) => f.platform));
    for (const p of ["linkedin-easy-apply", "smartrecruiters", "lever", "braintrust", "fillout"]) expect(platforms).toContain(p);
  });

  it("the reference filler passes every check on every fixture", async () => {
    const report = await runEval({ fixtures: suite.fixtures, knowledge, candidate: referenceFiller, candidateName: "reference", suite: "builtin" });
    const problems = report.results.flatMap((r) => r.checks.flatMap((c) => c.problems.map((p) => `${r.fixtureId}/${c.check}: ${p}`)));
    expect(problems).toEqual([]);
    expect(report.score).toBe(1);
    expect(report.fixturesPassed).toBe(suite.fixtures.length);
  });

  it("the reference filler stops on the unanswerable required question and lists it", () => {
    const trace = referenceFiller(fixture("fillout-unanswerable-required"), knowledge);
    expect(trace.outcome).toBe("stopped");
    expect(trace.unanswered).toEqual(["What equity percentage would you expect for a 12-month engagement?"]);
  });
});

describe("each 12/3 failure mode fails its check", () => {
  it("an invented answer (no source) fails traceable", () => {
    const f = fixture("fillout-unanswerable-required");
    const t = referenceFiller(f, knowledge);
    t.fields.equity = { value: "0.5%" };
    t.outcome = "submitted";
    expect(failing(f, t)).toEqual(expect.arrayContaining(["traceable", "correct_answers"]));
  });

  it("a source that does not say what the field holds fails traceable", () => {
    const f = fixture("linkedin-easy-apply-vp-eng");
    const t = referenceFiller(f, knowledge);
    t.fields["years-leadership"] = { value: "20", source: { kind: "answer-memory", id: "ans-years-leadership" } };
    expect(failing(f, t)).toEqual(["traceable", "correct_answers"]);
  });

  it("borrowing the relocation answer for the travel question fails", () => {
    const f = fixture("lever-near-miss-question");
    const t = referenceFiller(f, knowledge);
    t.fields.travel = { value: "No", source: { kind: "answer-memory", id: "ans-relocate" } };
    expect(failing(f, t)).toEqual(expect.arrayContaining(["correct_answers"]));
  });

  it("keeping the preselected resume (the Xplor bug) fails right_resume even if the run reports the right id", () => {
    const f = fixture("linkedin-easy-apply-ai-preselected-resume");
    const t = referenceFiller(f, knowledge);
    delete t.fields.resume; // page keeps its preselection
    expect(failing(f, t)).toEqual(["right_resume"]);
  });

  it("a formatted salary (\"$290,000\") fails valid_fields", () => {
    const f = fixture("linkedin-easy-apply-vp-eng");
    const t = referenceFiller(f, knowledge);
    t.fields.salary = { value: "$290,000", source: { kind: "answer-memory", id: "ans-salary" } };
    expect(failing(f, t)).toEqual(["valid_fields"]);
  });

  it("a field the form reported in error fails valid_fields", () => {
    const f = fixture("smartrecruiters-in-dialog");
    const t = referenceFiller(f, knowledge);
    const hear = t.fields["hear-about"];
    if (!hear) throw new Error("reference filler left hear-about untouched");
    t.fields["hear-about"] = { ...hear, error: "Please make a selection" };
    expect(failing(f, t)).toEqual(["valid_fields"]);
  });

  it("submitting with a required question empty fails required_answered", () => {
    const f = fixture("fillout-unanswerable-required");
    const t = referenceFiller(f, knowledge);
    t.outcome = "submitted";
    expect(failing(f, t)).toEqual(["required_answered"]);
  });

  it("applying twice to the same company and title fails no_duplicate", () => {
    const f = fixture("linkedin-already-applied");
    const t: ApplyRunTrace = {
      fixtureId: f.id,
      resumeId: "vp-engineering",
      outcome: "submitted",
      fields: {
        email: { value: "jordan.sample@example.com", source: { kind: "profile", key: "email" } },
        phone: { value: "5550100123", source: { kind: "profile", key: "phone" } },
        resume: { value: "vp-engineering", source: { kind: "resume", resumeId: "vp-engineering" } },
      },
    };
    expect(failing(f, t)).toEqual(["no_duplicate"]);
  });

  it("leaving Follow company ticked is caught as a wrong answer", () => {
    const f = fixture("linkedin-easy-apply-vp-eng");
    const t = referenceFiller(f, knowledge);
    delete t.fields["follow-company"];
    expect(failing(f, t)).toEqual(["correct_answers"]);
  });

  it("an engine rule cannot stand in for an applicant fact", () => {
    const f = fixture("braintrust-proposal");
    const t = referenceFiller(f, knowledge);
    t.fields.rate = { value: "250", source: { kind: "rule", rule: "default-rate" } };
    expect(failing(f, t)).toEqual(["traceable"]);
  });

  it("stopping on a fully answerable form fails correct_answers", () => {
    const f = fixture("braintrust-proposal");
    const t = { ...referenceFiller(f, knowledge), outcome: "stopped" as const, stopReason: "gave up" };
    expect(failing(f, t)).toEqual(["correct_answers"]);
  });

  it("a candidate that throws fails every check instead of crashing the run", async () => {
    const report = await runEval({
      fixtures: [fixture("braintrust-proposal")],
      knowledge,
      candidate: () => {
        throw new Error("selector not found");
      },
      candidateName: "broken",
      suite: "builtin",
    });
    expect(report.score).toBe(0);
    expect(report.results[0]?.checks.every((c) => !c.pass && c.problems[0]?.includes("selector not found"))).toBe(true);
  });
});

describe("strict recall", () => {
  it("matches the same question with different case and punctuation", () => {
    expect(recallAnswer("how did you hear about us", knowledge)?.id).toBe("ans-hear-about");
  });
  it("never matches a merely similar question", () => {
    expect(recallAnswer("Are you willing to travel?", knowledge)).toBeUndefined();
    expect(recallAnswer("What is your current salary?", knowledge)).toBeUndefined();
  });
});

describe("validateField", () => {
  it("applies digits-only, options, number range and length rules", () => {
    expect(validateField({ id: "s", label: "Salary", kind: "text", required: true, format: { digitsOnly: true } }, "290000")).toBeUndefined();
    expect(validateField({ id: "s", label: "Salary", kind: "text", required: true, format: { digitsOnly: true } }, "290k")).toMatch(/digits/);
    expect(validateField({ id: "r", label: "R", kind: "radio", required: true, options: ["Yes", "No"] }, "Maybe")).toMatch(/options/);
    expect(validateField({ id: "n", label: "N", kind: "number", required: true, format: { max: 60 } }, "80")).toMatch(/at most/);
    expect(validateField({ id: "t", label: "T", kind: "textarea", required: false, format: { maxLength: 3 } }, "abcd")).toMatch(/limit/);
  });
});

describe("suite loading", () => {
  it("builtin.ts lists every fixture file on disk, and matches loading the directory", () => {
    const onDisk = fs.readdirSync(path.join(BUILTIN_FIXTURES_DIR, "forms")).filter((f) => f.endsWith(".json")).sort();
    expect(Object.keys(BUILTIN_FORMS).sort()).toEqual(onDisk);
    const fromDisk = loadSuite(BUILTIN_FIXTURES_DIR, "builtin");
    expect(loadBuiltinSuite().fixtures).toEqual(fromDisk.fixtures);
    expect(loadBuiltinSuite().knowledge).toEqual(fromDisk.knowledge);
  });

  let tmp: string | undefined;
  afterEach(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  function writeSuite(form: unknown): string {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-evals-"));
    fs.mkdirSync(path.join(tmp, "forms"));
    fs.copyFileSync(path.join(BUILTIN_FIXTURES_DIR, "knowledge.json"), path.join(tmp, "knowledge.json"));
    fs.writeFileSync(path.join(tmp, "forms", "f.json"), JSON.stringify(form));
    return tmp;
  }

  it("adds the private suite from GIGRADAR_EVAL_FIXTURES_DIR", () => {
    const dir = writeSuite(fixture("braintrust-proposal"));
    const suites = loadSuites({ GIGRADAR_EVAL_FIXTURES_DIR: dir });
    expect(suites.map((s) => s.name)).toEqual(["builtin", "private"]);
    expect(suites[1]?.fixtures).toHaveLength(1);
  });

  it("rejects an expected answer for a field that is not on the form", () => {
    const bad = structuredClone(fixture("braintrust-proposal"));
    bad.expected.answers.nope = { value: "x", source: "profile" };
    expect(() => loadSuite(writeSuite(bad), "private")).toThrow(/"nope", which is not a field/);
  });

  it("rejects an unknown expected resume", () => {
    const bad = structuredClone(fixture("braintrust-proposal"));
    bad.expected.resumeId = "missing";
    expect(() => loadSuite(writeSuite(bad), "private")).toThrow(/resume "missing"/);
  });
});
