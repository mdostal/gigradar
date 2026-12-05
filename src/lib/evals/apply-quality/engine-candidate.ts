import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createPlaywrightActuator } from "../../apply/engine/playwright-actuator.js";
import { registerBuiltinAtsDrivers } from "../../apply/engine/register-builtin.js";
import { resolveAtsDriver } from "../../apply/engine/registry.js";
import { runApplyItem } from "../../apply/engine/run.js";
import { alreadyApplied, chooseResume } from "./reference-filler.js";
import type { AnswerSource, ApplyCandidate } from "./types.js";

function answerSource(ref: string | undefined): AnswerSource | undefined {
  if (ref?.startsWith("profile:")) return { kind: "profile", key: ref.slice("profile:".length) };
  if (ref?.startsWith("answer:")) return { kind: "answer-memory", id: ref.slice("answer:".length) };
  if (ref === "config:hourlyAsk") return { kind: "config", rateUnit: "hourly" };
  if (ref === "config:annualAsk") return { kind: "config", rateUnit: "annual" };
  if (ref?.startsWith("resume:")) return { kind: "resume", resumeId: ref.slice("resume:".length) };
  return undefined;
}

export const engineCandidate: ApplyCandidate = async (fixture, knowledge) => {
  registerBuiltinAtsDrivers();
  const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "engine");
  const [html, confirmation] = await Promise.all([
    readFile(path.join(fixtureDir, `${fixture.id}.html`), "utf8"),
    readFile(path.join(fixtureDir, `${fixture.platform}-confirmation.html`), "utf8"),
  ]);
  const resume = knowledge.resumes.find(({ id }) => id === chooseResume(fixture, knowledge));
  const resumeFilename = resume ? `${resume.id}.txt` : undefined;
  const browser = await chromium.launch({ args: ["--disable-gpu"] });
  let tempDir: string | undefined;
  try {
    const context = await browser.newContext({ serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(3000);
    let submitted: FormData | undefined;
    await context.route("**/*", async (route) => {
      const request = route.request();
      if (request.url() !== fixture.gig.url) return route.abort();
      if (request.method() === "GET") return route.fulfill({ contentType: "text/html; charset=utf-8", body: html });
      if (request.method() !== "POST") return route.abort();
      const body = request.postDataBuffer();
      if (!body) return route.abort();
      submitted = await new Request(request.url(), {
        method: "POST",
        headers: { "content-type": request.headers()["content-type"] ?? "" },
        body: new Uint8Array(body),
      }).formData();
      await route.fulfill({ contentType: "text/html; charset=utf-8", body: confirmation });
    });
    const actuator = createPlaywrightActuator(page, {
      keepOpen: true,
      async resolveFile(fileRef) {
        if (!resume || fileRef !== resumeFilename) throw new Error(`unknown eval resume: ${fileRef}`);
        tempDir ??= await mkdtemp(path.join(tmpdir(), "gigradar-eval-"));
        const filename = path.join(tempDir, fileRef);
        await writeFile(filename, resume.text);
        return filename;
      },
    });
    const result = await runApplyItem({ gigKey: fixture.id, ...fixture.gig }, {
      actuator,
      resolveDriver: resolveAtsDriver,
      discoverDriverOnPage: true,
      knowledge: {
        profile: knowledge.profile,
        rateAsks: knowledge.rateAsks,
        recall: () => knowledge.answers.map(({ id, question, answer }) => ({ topic: id, question, answer })),
        resumes: resume && resumeFilename ? { resume: { id: resume.id, fileRef: resumeFilename } } : undefined,
      },
      findDuplicate: () => alreadyApplied(fixture, knowledge) ? { reason: "already applied" } : null,
      decideSubmit: () => ({ allowed: true, reasons: [] }),
      settle: { attempts: 1 },
    });
    if (result.status !== "duplicate" && result.driverId !== fixture.platform) {
      throw new Error(`expected driver "${fixture.platform}", got "${result.driverId ?? "none"}"`);
    }
    if (result.submitAttempted !== Boolean(submitted) || (submitted && result.status !== "submitted")) {
      throw new Error(`submit replay did not complete: ${result.reasons.join("; ")}`);
    }
    if (result.status !== "submitted" && result.status !== "needs-answer" && result.status !== "duplicate") {
      throw new Error(`unexpected engine result "${result.status}": ${result.reasons.join("; ")}`);
    }

    // Use the actual POST payload, or the live controls when the engine stopped.
    const entries = submitted
      ? Array.from(submitted, ([key, value]) => [key, typeof value === "string" ? value : value.name] as const)
      : await page.evaluate(() => {
        const form = document.querySelector("form");
        return form ? Array.from(new FormData(form), ([key, value]) =>
          [key, typeof value === "string" ? value : value.name] as const) : [];
      });
    const fields = Object.fromEntries(fixture.steps.flatMap(({ fields }) => fields.map((field) => {
      const posted = entries.filter(([key]) => key === field.id).map(([, value]) => value).join("; ");
      const value = field.kind === "file" ? posted.replace(/\.txt$/, "") : posted;
      return [field.id, {
        value: value || null,
        source: answerSource(result.answersUsed.find(({ questionId }) => questionId === field.id)?.source),
      }] as const;
    })));
    const upload = fixture.steps.flatMap(({ fields }) => fields).find(({ kind }) => kind === "file");
    return {
      fixtureId: fixture.id,
      resumeId: upload ? fields[upload.id]?.value ?? null : null,
      fields,
      outcome: submitted ? "submitted" : "stopped",
      stopReason: result.reasons.join("; "),
      unanswered: result.unanswered.map(({ label }) => label),
    };
  } finally {
    try {
      await browser.close();
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true });
    }
  }
};
