import { parseHTML } from "linkedom";
import { pageShape, readRecipeRows, type TrackerRecipe } from "./recipe.js";
import type { TrackerRow } from "./tracker.js";

function matchingProfileValue(value: unknown, content: string): boolean {
  if (Array.isArray(value)) return value.some((item) => matchingProfileValue(item, content));
  if (value !== null && typeof value === "object") {
    return Object.values(value).some((item) => matchingProfileValue(item, content));
  }
  if (typeof value !== "string" && typeof value !== "number") return false;
  const normalized = String(value).normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
  if (!normalized) return false;
  const literal = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, "u").test(content);
}

export function assertSyntheticFixture(artifact: unknown, profiles: unknown[]): void {
  const text = JSON.stringify(artifact).normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
  const decoded = text.replace(/\\"/g, '"');
  const digits = decoded.replace(/[^\d]/g, "");
  function containsPhone(value: unknown): boolean {
    if (Array.isArray(value)) return value.some(containsPhone);
    if (value !== null && typeof value === "object") return Object.values(value).some(containsPhone);
    if (typeof value !== "string" || !/^\+?[\d(). -]+$/.test(value)) return false;
    const phone = value.replace(/\D/g, "");
    return phone.length >= 7 && digits.includes(phone);
  }
  if (/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(decoded) ||
    matchingProfileValue(profiles, decoded) || containsPhone(profiles)) {
    throw new Error("Tracker artifact contains contact information or a configured profile value. Nothing can be proposed.");
  }
}

export function makeTrackerFixture(html: string, recipe: TrackerRecipe, liveRows: TrackerRow[]) {
  const { document } = parseHTML(`<html>${pageShape(html)}</html>`);
  const rows = [...document.querySelectorAll(recipe.selectors.row)];
  if (!rows.length || rows.length !== liveRows.length) {
    throw new Error("The generated selectors do not reproduce the captured row structure.");
  }

  const expected = rows.map((row, index): TrackerRow => {
    const live = liveRows[index];
    if (!live) throw new Error("A fixture row has no matching captured row.");
    const n = index + 1;
    const selectors = recipe.selectors;
    const entry = {
      company: `Example Organization ${n}`,
      title: `Sample Position ${n}`,
      stageLabel: recipe.labels.find(({ label }) => label === live.stageLabel.toLowerCase())?.label ?? "Example unmapped status",
    };
    for (const field of ["company", "title", "stageLabel"] as const) {
      const element = row.querySelector(selectors[field]);
      if (!element) throw new Error("A fixture field is missing from the captured structure.");
      element.textContent = entry[field];
    }
    const date = selectors.updatedText && row.querySelector(selectors.updatedText);
    if (date && live.updatedText) date.textContent = "3 days ago";
    const application = selectors.applicationUrl && row.querySelector(selectors.applicationUrl);
    const job = selectors.jobUrl && row.querySelector(selectors.jobUrl);
    if (application && live.applicationUrl) application.setAttribute("href", `/example-applications/${n}`);
    if (job && live.jobUrl) job.setAttribute("href", `/example-jobs/${n}`);
    return {
      ...entry,
      ...(date && live.updatedText ? { updatedText: "3 days ago" } : {}),
      ...(application && live.applicationUrl ? { applicationUrl: `https://board.example/example-applications/${n}` } : {}),
      ...(job && live.jobUrl ? { jobUrl: `https://board.example/example-jobs/${n}` } : {}),
    };
  });
  const fixture = { html: document.toString(), expected };
  const parsed = readRecipeRows(fixture.html, { ...recipe, listUrl: "https://board.example/applications" });
  if (JSON.stringify(parsed) !== JSON.stringify(expected)) {
    throw new Error("The synthetic fixture could not reproduce the generated tracker fields.");
  }
  return fixture;
}
