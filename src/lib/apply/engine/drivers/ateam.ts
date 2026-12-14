import { parseHTML } from "linkedom";
import type { AtsDriver, FormQuestion, FormSnapshot } from "../types.js";

const PLATFORM = "https://platform.a.team";
const MISSION_PATH = /^\/mission\/[a-f0-9]{24}\/?$/i;

function urlFor(value: string, base?: string): URL | undefined {
  try {
    const url = new URL(value, base);
    if (url.username || url.password) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

function missionPath(url: URL): string {
  return url.pathname.replace(/\/$/, "");
}

function isProposalUrl(url: URL): boolean {
  return url.origin === "https://a.team" && MISSION_PATH.test(url.pathname.replace(/\/apply\/?$/, ""))
    && /\/apply\/?$/.test(url.pathname);
}

const RATE_UNITS: ReadonlyMap<string, FormQuestion["rateUnit"]> = new Map([
  ["Hourly rate (USD)", "hourly"],
  ["Annual rate (USD)", "annual"],
]);

function shown(element: Element): boolean {
  return !element.closest('[hidden], [aria-hidden="true"], [inert], template, [style*="display: none"], [style*="display:none"]');
}

export const ateamDriver: AtsDriver = {
  id: "ateam",
  label: "A.Team",
  matches(value) {
    const url = urlFor(value);
    return !!url && url.origin === PLATFORM && MISSION_PATH.test(url.pathname);
  },
  embeddedFormUrl(html, value) {
    if (!ateamDriver.matches(value)) return undefined;
    const { document } = parseHTML(html);
    const frames = Array.from(document.querySelectorAll('iframe[src]:not([srcdoc])')).filter(shown);
    const listing = new URL(value);
    const urls = frames.map((frame) => urlFor(frame.getAttribute("src") ?? "", value)).filter(
      (url): url is URL => !!url && isProposalUrl(url) && missionPath(url) === `${missionPath(listing)}/apply`,
    );
    return urls.length === 1 ? urls[0]?.href : undefined;
  },
  snapshot(html, value, listingUrl = value) {
    const url = urlFor(value);
    const listing = urlFor(listingUrl);
    if (!url || !listing || !ateamDriver.matches(listingUrl)
      || (ateamDriver.matches(value)
        ? missionPath(url) !== missionPath(listing)
        : !isProposalUrl(url) || missionPath(url) !== `${missionPath(listing)}/apply`)) {
      throw new Error("A.Team: unexpected proposal page");
    }
    const { document } = parseHTML(html);
    const snapshot: FormSnapshot = { driverId: "ateam", url: value, state: "form", questions: [], errors: [] };
    const hasStatus = (text: string) => Array.from(document.querySelectorAll('[role="status"], [role="alert"], h1, h2'))
      .some((el) => shown(el) && el.textContent?.trim() === text);

    if (hasStatus("Application submitted") || hasStatus("Proposal submitted")) {
      return { ...snapshot, state: "confirmation", confirmationText: "A.Team confirmed submission" };
    }
    if (hasStatus("You already applied")) return { ...snapshot, state: "already-applied" };
    if (hasStatus("Applications are closed")) return { ...snapshot, state: "closed" };
    if (hasStatus("Application limit reached")) return { ...snapshot, state: "rate-limited" };
    if (hasStatus("Verify you are human") || hasStatus("Sign in to apply")) {
      return { ...snapshot, state: "human-verification", humanVerification: { kind: "other" } };
    }

    const forms = Array.from(document.querySelectorAll('form[aria-label="Mission proposal"]')).filter(shown);
    const [form] = forms;
    if (forms.length !== 1 || !form) throw new Error("A.Team: mission proposal form was not recognised");

    const controls = Array.from(form.querySelectorAll('input:not([type="hidden"]), textarea, select, [contenteditable="true"]')).filter(shown);
    for (const input of controls) {
      const id = input.id;
      const label = Array.from(form.querySelectorAll("label"))
        .find((el) => el.getAttribute("for") === id || el.contains(input))?.textContent?.trim().replace(/\s*\*$/, "");
      if (!/^[\w-]+$/.test(id) || !label || document.querySelectorAll(`[id="${id}"]`).length !== 1) {
        throw new Error("A.Team: unrecognised proposal field");
      }
      const field = {
        id, label, selector: `[id="${id}"]`, control: "native",
        required: input.hasAttribute("required") || input.getAttribute("aria-required") === "true",
      };
      const rateUnit = RATE_UNITS.get(label);
      if (rateUnit && input.matches('input[type="number"]')) {
        snapshot.questions.push({ ...field, kind: "number", required: true, rateUnit, currentValue: input.getAttribute("value") ?? "" });
      } else if (label === "Proposal" && input.matches("textarea")) {
        const limit = input.getAttribute("maxlength");
        snapshot.questions.push({
          ...field, kind: "textarea", currentValue: input.textContent ?? "",
          ...(limit && /^\d+$/.test(limit) ? { format: { maxLength: Number(limit) } } : {}),
        });
      } else {
        throw new Error("A.Team: unsupported proposal field");
      }
    }

    const submit = 'form[aria-label="Mission proposal"] button[type="submit"]';
    const buttons = Array.from(document.querySelectorAll(submit));
    if (snapshot.questions.length === 0 || buttons.length !== 1 || !buttons[0] || !shown(buttons[0])
      || buttons[0].textContent?.trim() !== "Submit proposal") {
      throw new Error("A.Team: proposal controls were not recognised");
    }
    snapshot.submit = { selector: submit };
    snapshot.errors = Array.from(form.querySelectorAll('[role="alert"]')).filter(shown)
      .map((el) => el.textContent?.trim() ?? "").filter(Boolean);
    return snapshot;
  },
  plan(_snapshot, answers) {
    return answers.map(({ question, value }) => ({
      type: "type", questionId: question.id, selector: question.selector, value,
    }));
  },
  reviewErrors(snapshot, resume) {
    const expected = resume?.fileRef.split(/[/\\]/).at(-1);
    const badFileName = Boolean(expected && (/\.enc$/i.test(expected) || /\bgigradar-/i.test(expected)));
    return [
      ...(!snapshot.submit ? ["A.Team: no submit control found on the proposal form"] : []),
      ...(badFileName ? ["A.Team: refusing to submit with an encrypted or tool-prefixed resume filename"] : []),
    ];
  },
  submitAction(snapshot) {
    return snapshot.submit ? { type: "click", questionId: "", selector: snapshot.submit.selector } : null;
  },
};
