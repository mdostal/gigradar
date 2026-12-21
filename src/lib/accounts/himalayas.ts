import { parseHTML } from "linkedom";
import { readProfile } from "./profile-extractors.js";
import { HimalayasSchema, type ProfileFields } from "./profile-snapshot.js";

const origin = "https://himalayas.app";
export const overview = origin + "/profile/overview";
export const experience = origin + "/profile/experience";
export const preferences = origin + "/profile/preferences";
export const privacy = origin + "/settings/privacy";
type Evidence = NonNullable<ProfileFields["himalayas"]>;
type Page = { url?: string; html: string };

function talentLink(document: Document) {
  const candidates = new Set<string>();
  for (const link of document.querySelectorAll("a[href]")) {
    const url = URL.parse(link.getAttribute("href")!, overview);
    if (url?.origin === origin && !url.username && !url.password && /^\/@[\w.-]+\/?$/.test(url.pathname)) {
      candidates.add(origin + url.pathname.replace(/\/$/, ""));
    }
  }
  return candidates.size === 1 ? [...candidates][0] : undefined;
}

// Read selected values only. In particular, never treat a menu of visibility choices as evidence.
function values(document: Document, name: string, label: RegExp) {
  const result: string[] = [];
  const add = (text?: string | null) => {
    const value = text?.trim().replace(/\s+/g, " ");
    if (value) result.push(value);
  };
  for (const el of document.querySelectorAll(`[name="${name}"], [data-profile-field="${name}"], [data-field="${name}"]`)) {
    if (el.matches('input[type="radio"]:not([checked]), input[type="checkbox"]:not([checked])')) continue;
    if (el.matches("select")) {
      for (const option of el.querySelectorAll("option[selected]")) add(option.textContent);
    } else add(el.getAttribute("value") ?? el.textContent);
  }
  for (const el of document.querySelectorAll("dt, label, h2, h3, h4, strong")) {
    if (!label.test(el.textContent?.trim().replace(/:$/, "") ?? "")) continue;
    const next = el.nextElementSibling;
    if (next && !next.matches("select, input, label, dt, h2, h3, h4") && !next.querySelector("input, select")) add(next.textContent);
  }
  return result;
}

function work(document: Document) {
  const jobTypes = values(document, "jobTypes", /^(job|employment) types?$/i)
    .flatMap(value => value.split(/[,·/]/)).map(value => value.trim())
    .filter(value => /^[\p{L} -]{1,40}$/u.test(value));
  const availability = values(document, "availability", /^(availability|job search status)$/i)
    .find(value => /^[\p{L} -]{1,60}$|^\d{1,3}\s*(hours?|hrs?)\s*(per|\/)\s*(week|wk)$/iu.test(value));
  return { jobTypes: jobTypes.length ? [...new Set(jobTypes)].sort() : undefined, availability };
}

function jobs(document: Document, url: string) {
  const view = readProfile(document, url, { employmentItem: "main article, [data-experience]" }).views[0];
  const rows = view && "employment" in view ? view.employment : undefined;
  return rows?.filter(row => !/[$€£]|\d{4,}|salary|compensation/i.test([row.title, row.employer].join(" ")));
}

export function readHimalayas(pages: Page[]): Evidence {
  const evidence: Evidence = { overview: {}, controls: [] };
  const documents = new Map<string, Document>();
  for (const { url, html } of pages) {
    if (!url) continue;
    const { document } = parseHTML(html);
    if (document.querySelector('input[type="password"], form[action*="login"]') ||
        /^(sign in|log in|login)\b/i.test(document.querySelector("h1")?.textContent?.trim() ?? "")) continue;
    for (const node of document.querySelectorAll("script, style, [hidden], [aria-hidden=true]")) node.remove();
    documents.set(url, document);
  }
  const home = documents.get(overview);
  if (!home) throw new Error("Capture the signed-in Himalayas overview with the other pages.");
  evidence.overview.talentUrl = talentLink(home);
  for (const url of [overview, experience, preferences, privacy]) {
    const doc = documents.get(url);
    if (!doc) continue;
    const status = (label: Evidence["controls"][number]["label"], name: string, title: RegExp, allowed: RegExp) => {
      const matches = [...new Set(values(doc, name, title).filter(v => allowed.test(v)))];
      const value = matches.length === 1 ? matches[0] : undefined;
      if (value) evidence.controls.push({ label, value, url });
      return value?.toLowerCase();
    };
    if (url === privacy) {
      const value = status("visibility", "visibility", /^(profile )?visibility$/i, /^(public|unlisted|private)$/i);
      if (value === "public" || value === "unlisted" || value === "private") evidence.privacy = value;
    }
    status("verification", "verification", /^(email |identity |profile )?verification( status)?$/i, /^(verified|unverified|not verified|pending)$/i);
    status("plan", "plan", /^(current )?plan$/i, /^(free|pro|premium|basic|plus|standard|himalayas pro)$/i);
    status("connected agents", "connectedAgents", /^connected agents?$/i, /^(none|connected|disconnected|not connected|\d{1,3}( agents?)?)$/i);
    if (url === experience) evidence.experience = { employment: jobs(doc, url) };
    if (url === preferences) evidence.preferences = work(doc);
  }
  const url = evidence.overview.talentUrl;
  const talent = url && documents.get(url);
  if (talent && (evidence.privacy === "public" || evidence.privacy === "unlisted")) {
    const amounts = values(talent, "rate", /^(desired salary|salary( expectations?| range)?|compensation|hourly rate)$/i);
    const compensationVisible = amounts.some(value => /\d/.test(value)) ||
      /(?:salary|compensation|hourly rate)\s*:?\s*(?:USD|EUR|GBP|[$€£])?\s*\d/i.test(talent.textContent ?? talent.documentElement.textContent ?? "");
    evidence.talent = { ...work(talent), employment: jobs(talent, url), compensationVisible };
  }
  return HimalayasSchema.parse(evidence);
}
