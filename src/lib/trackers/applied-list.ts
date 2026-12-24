// Snapshot readers for the candidate-facing A.Team and Braintrust lists.
import { parseHTML } from "linkedom";
import { TrackerCountGap, TrackerParseFailed } from "./count-gap.js";
import type { StatusTracker, TrackerRow } from "./tracker.js";

interface AppliedList {
  id: string;
  listUrl: string;
  headings: readonly string[];
  requireHeading?: boolean;
  excludeSections?: readonly string[];
  jobPath: string;
  applicationPath: string;
  knownStatuses: readonly string[];
  defaultOpenStageLabel?: string;
  /**
   * Closed states a card can show. Only these mark a row closed, never the
   * page it is on: a history view can list open and closed cards together.
   * `when` is text the card must also show; `stageLabel` replaces `label`.
   */
  closedStates?: readonly { label: string; when?: string; stageLabel?: string }[];
  /** Read the company from the first plain text after the title when the card does not mark it. */
  companyAfterTitle?: boolean;
}

interface AppliedListPage {
  rows: TrackerRow[];
  cardCount: number;
  address: string;
}

function readAppliedListPage(doc: Document, list: AppliedList, checked = false): AppliedListPage {
  const view = (doc as unknown as { location?: { href?: string } }).location;
  const address = typeof view?.href === "string" && /^https?:/.test(view.href) ? view.href : "";
  const lowerHeadings = list.headings.map((h) => h.toLowerCase());
  const excluded = (list.excludeSections ?? []).map((s) => s.toLowerCase());
  const knownStatuses = list.knownStatuses.map((s) => s.toLowerCase());
  const actionText = /^(edit(\s+application)?|invite\s+teammates?|invite|view(\s+(application|job|mission))?|apply(\s+now)?|withdraw|details?|messages?)$/i;

  let scope: ParentNode | null = null;
  if (lowerHeadings.length > 0) {
    const tab = [...doc.querySelectorAll('[role=tab][aria-selected=true]')].find(
      (node) => lowerHeadings.includes((node.textContent ?? "").trim().toLowerCase()),
    );
    const panelId = tab?.getAttribute("aria-controls");
    const heading = [...doc.querySelectorAll("h1, h2, h3, [role=heading]")].find(
      (node) => lowerHeadings.includes((node.textContent ?? "").trim().toLowerCase()),
    );
    scope = (panelId ? doc.getElementById(panelId) : null)
      || heading?.closest("section, [role=tabpanel], main")
      || (heading ? doc : null);
    if (!scope && list.requireHeading) {
      return { rows: [], cardCount: 0, address };
    }
  }
  if (!scope) scope = doc;

  const base = new URL(list.listUrl);
  const jobPath = new RegExp(list.jobPath);
  const applicationPath = new RegExp(list.applicationPath);

  const rows: TrackerRow[] = [];
  let cardCount = 0;
  let reported = 0;
  if (list.id === "ateam") {
    // Work on a copy. The script also runs in the applicant's live tab.
    let sectionTotal = 0;
    const root = (doc.querySelector("main") ?? doc).cloneNode(true) as Element | Document;
    scope = root;
    for (const el of root.querySelectorAll('aside, nav, [hidden], [aria-hidden=true], [class*="notification" i], [class*="recommended" i], [data-testid*="notification" i], [aria-label*="notification" i]')) el.remove();
    for (const el of root.querySelectorAll("h1,h2,h3,h4,[role=heading],div,span")) {
      if (el.children.length && el.matches("div,span")) continue;
      const text = el.textContent?.trim() ?? "";
      if (excluded.includes(text.toLowerCase()) || /^notifications?( history)?$/i.test(text)) {
        const section = el.closest("section, [role=region]") ?? el.parentElement;
        if (section && section !== root && !section.matches("body,html")) section.remove();
      }
      const count = /^(active|on[ -]hold|concluded|applied|applications)\s*(?:applications)?\s*\(?(\d+)\)?$/i.exec(text);
      if (count) {
        if (/^applied|^applications/i.test(text)) reported = Math.max(reported, Number(count[2]));
        else sectionTotal += Number(count[2]);
      }
    }
    reported = Math.max(reported, sectionTotal);
    const links = new Map<Element, URL>();
    for (const link of root.querySelectorAll('a[href*="/mission-applications/fast-apply/"]')) {
      const url = URL.parse(link.getAttribute("href")!, base);
      if (!url || url.username || url.password || ![base.origin, "https://platform-v2.a.team"].includes(url.origin)) continue;
      if (/^\/mission-applications\/fast-apply\/[\w-]+\/?$/.test(url.pathname)) links.set(link, url);
    }
    for (const [link, url] of links) {
      if (!root.contains(link)) continue;
      let card = link;
      while (card.parentElement && card.parentElement !== root && !card.matches('article, li, [role=listitem], [class*="mission-card"], [class*="application-card"], [data-testid*="card"]')) {
        const parent = card.parentElement;
        if (parent.matches("section,main,ul,ol,body")) break;
        if ([...links].some(([other, target]) => parent.contains(other) && target.pathname !== url.pathname)) break;
        card = parent;
      }
      const sectionHeading = card.closest("section")?.querySelector("h2,h3,[role=heading]")?.textContent?.trim();
      card.remove();
      cardCount++;
      const applicationUrl = url.origin + url.pathname.replace(/\/$/, "");
      const mission = card.querySelector('a[href*="/mission/"]')?.getAttribute("href");
      const job = mission && URL.parse(mission, base);
      for (const action of card.querySelectorAll('button, [role=button], time, svg, [class*="actions"]')) action.remove();
      const fields = [...card.querySelectorAll("*")]
        .filter((el) => !el.children.length)
        .map((el) => el.textContent?.trim() ?? "")
        .filter((s) => s && !actionText.test(s) && !/^(view|withdraw|edit|invite|apply|updated|applied on|show more)\b/i.test(s));
      const values: Record<string, string> = {};
      const plain: string[] = [];
      for (let i = 0; i < fields.length; i++) {
        const value = fields[i]!;
        const field = /^(client|company|role|your role|reason|status|mission|title)(?:\s*:\s*(.*))?$/i.exec(value);
        if (field) values[field[1]!.toLowerCase()] = field[2] || fields[++i] || "";
        else if (!knownStatuses.includes(value.toLowerCase())) plain.push(value);
      }
      const stageLabel = card.querySelector('[data-role=status],.status,[role=status]')?.textContent?.trim()
        || values.status || fields.find((s) => knownStatuses.includes(s.toLowerCase()))
        || (/^on[ -]hold\b/i.test(sectionHeading ?? "") ? "On hold" : "");
      const statusReason = card.querySelector('[data-role=reason],.reason,.status-reason')?.textContent?.trim()
        || values.reason || fields.find((s) => /^(role cancelled|role canceled|skills mismatch|not selected)$/i.test(s) && s !== stageLabel);
      let title = card.querySelector('[data-role=title],.mission-title,h2,h3,h4')?.textContent?.trim() || values.title || values.mission;
      let company = card.querySelector('[data-role=company],[data-role=client],.company,.client,.client-name')?.textContent?.trim() || values.client || values.company;
      let role = card.querySelector('[data-role=role],.role,.role-name')?.textContent?.trim() || values.role || values["your role"];
      const remaining = plain.filter((s) => ![title, company, role, stageLabel, statusReason].includes(s));
      // For unlabelled cards use the Mission Control leaf order documented
      // in sources/ateam.ts. Explicit labels and headings take precedence.
      company ||= remaining.shift();
      title ||= remaining.shift();
      role ||= remaining.shift();
      if (!title || !company || !role || !stageLabel || actionText.test(title)) continue;
      const row: TrackerRow = { title, company, role, stageLabel, applicationUrl };
      if (statusReason) row.statusReason = statusReason;
      if (job && !job.username && !job.password && [base.origin, url.origin].includes(job.origin) && jobPath.test(job.pathname)) {
        row.jobUrl = job.origin + job.pathname;
      }
      if (rows.some((r) => r.applicationUrl === applicationUrl)) continue;
      rows.push(row);
    }
  }

  // Identify any excluded section containers (e.g. "Recommended missions", "Saved Jobs").
  const excludedContainers: Element[] = [];
  if (excluded.length > 0) {
    for (const el of scope.querySelectorAll("section, [role=tabpanel], div")) {
      const firstTextEl = el.querySelector("h1, h2, h3, h4, [role=heading], div, p, span");
      const ownText = el.children.length === 0 ? (el.textContent ?? "").trim().toLowerCase() : "";
      const headText = firstTextEl && firstTextEl.parentElement === el
        ? (firstTextEl.textContent ?? "").trim().toLowerCase()
        : "";
      if (excluded.includes(headText)) {
        excludedContainers.push(el);
      } else if (ownText && excluded.includes(ownText) && el.parentElement && el.parentElement !== scope) {
        excludedContainers.push(el.parentElement);
      }
    }
  }

  // Collect candidate cards from semantic elements and from job/application links.
  const cardSet = new Set<Element>();
  const semanticSelector = 'article, li, tbody tr, [role=row], [role=listitem], [data-testid*="card"], [data-testid*="application"], [class*="mission-card"], [class*="application-card"]';
  for (const item of scope.querySelectorAll(semanticSelector)) {
    if (item.closest("[hidden], [aria-hidden=true], nav, header, footer")) continue;
    if (excludedContainers.some((ex) => ex.contains(item))) continue;
    if (item.querySelector(semanticSelector)) continue;
    cardSet.add(item);
  }

  for (const link of scope.querySelectorAll("a[href]")) {
    if (link.closest("[hidden], [aria-hidden=true], nav, header, footer")) continue;
    if (excludedContainers.some((ex) => ex.contains(link))) continue;
    let url: URL;
    try {
      url = new URL(link.getAttribute("href")!, base);
    } catch {
      continue;
    }
    if (url.origin !== base.origin || url.username || url.password) continue;
    const jobMatch = jobPath.exec(url.pathname);
    const appMatch = applicationPath.exec(url.pathname);
    if (!jobMatch && !appMatch) continue;
    const myId = jobMatch?.[1] ?? appMatch?.[1] ?? url.pathname;

    if ([...cardSet].some((c) => c.contains(link))) continue;

    // Walk up to find the card container that holds only this mission/job id.
    let candidate: Element = link.parentElement ?? link;
    let cur = candidate;
    while (cur.parentElement && cur.parentElement !== scope && cur.parentElement !== doc.body && cur.parentElement !== doc.documentElement) {
      const parent = cur.parentElement;
      const tag = parent.tagName.toLowerCase();
      if (tag === "main" || tag === "section" || tag === "ul" || tag === "ol" || tag === "tbody" || tag === "table") break;
      const otherLink = [...parent.querySelectorAll("a[href]")].some((a) => {
        try {
          const u = new URL(a.getAttribute("href")!, base);
          if (u.origin !== base.origin) return false;
          const jm = jobPath.exec(u.pathname);
          const am = applicationPath.exec(u.pathname);
          if (!jm && !am) return false;
          const oid = jm?.[1] ?? am?.[1] ?? u.pathname;
          return oid !== myId;
        } catch {
          return false;
        }
      });
      if (otherLink) break;
      candidate = parent;
      cur = parent;
    }
    cardSet.add(candidate);
  }



  for (const item of cardSet) {
    let job: URL | undefined;
    let application: URL | undefined;
    let jobTitle = "";
    let hasBoardLink = false;

    for (const link of item.querySelectorAll("a[href]")) {
      let url: URL;
      try {
        url = new URL(link.getAttribute("href")!, base);
      } catch {
        continue;
      }
      if (url.origin !== base.origin || url.username || url.password) continue;
      const isJob = jobPath.test(url.pathname);
      const isApp = applicationPath.test(url.pathname);
      if (isJob || isApp) hasBoardLink = true;
      const linkText = (link.textContent ?? "").replace(/\s+/g, " ").trim();
      if (isJob) {
        if (!job || (applicationPath.test(job.pathname) && !isApp)) {
          job = url;
        }
        if (!jobTitle && linkText && !actionText.test(linkText)) {
          jobTitle = linkText;
        }
      }
      if (isApp && !application) {
        application = url;
        if (!jobTitle && linkText && !actionText.test(linkText)) {
          jobTitle = linkText;
        }
      }
    }

    const explicitCard = item.matches('article, tbody tr, [role=row], [data-testid*="card"], [data-testid*="application"], [class*="mission-card"], [class*="application-card"]');
    if (hasBoardLink || explicitCard) cardCount += 1;

    // A loose class match must be a leaf: a "company-info" wrapper can hold the title too.
    const companyEl = item.querySelector("[data-role=company], .company")
      ?? [...item.querySelectorAll('[data-testid*="company" i], [data-testid*="employer" i], [class*="company" i], [class*="employer" i]')]
        .find((el) => el.children.length === 0 && (el.textContent ?? "").trim());
    let company = companyEl?.textContent?.replace(/\s+/g, " ").trim() ?? "";

    const statusEl = item.querySelector("[data-role=status], .status, [role=status]");
    let stageLabel = statusEl?.textContent?.replace(/\s+/g, " ").trim() ?? "";
    if (!stageLabel && knownStatuses.length > 0) {
      for (const el of item.querySelectorAll("span, div, p, td, small, strong")) {
        if (el.children.length > 0) continue;
        const txt = (el.textContent ?? "").replace(/\s+/g, " ").trim();
        if (txt && knownStatuses.includes(txt.toLowerCase())) {
          stageLabel = txt;
          break;
        }
      }
    }

    const updatedEl = item.querySelector("[data-role=updated], .updated, time");
    const updated = updatedEl?.textContent?.replace(/\s+/g, " ").trim() ?? "";

    const headingTitle = item.querySelector("[data-role=title], h2, h3, h4")?.textContent?.replace(/\s+/g, " ").trim() ?? "";
    let title = (headingTitle && !actionText.test(headingTitle)) ? headingTitle : jobTitle;

    if (!title && (job || application)) {
      for (const el of item.querySelectorAll("div, p, span, td, strong")) {
        if (el.children.length > 0) continue;
        if (el.closest("a, button, time, [data-role=company], .company, [data-role=status], .status, [role=status]")) continue;
        const txt = (el.textContent ?? "").replace(/\s+/g, " ").trim();
        if (!txt) continue;
        if (actionText.test(txt)) continue;
        if (knownStatuses.includes(txt.toLowerCase())) continue;
        if (txt === company || txt === updated) continue;
        if (/^(updated|applied)\b/i.test(txt)) continue;
        title = txt;
        break;
      }
    }

    if (actionText.test(title)) title = "";

    const leaves = [...item.querySelectorAll("span, div, p, td, small, strong, em, b, li, a")]
      .filter((el) => el.children.length === 0)
      .map((el) => ({ el, text: (el.textContent ?? "").replace(/\s+/g, " ").trim() }))
      .filter((leaf) => leaf.text);
    const cardText = (item.textContent ?? "").replace(/\s+/g, " ").toLowerCase();
    let closedLabel = "";
    for (const state of list.closedStates ?? []) {
      const label = state.label.toLowerCase();
      const shown = stageLabel.toLowerCase() === label || leaves.some((leaf) => leaf.text.toLowerCase() === label);
      if (shown && (!state.when || cardText.includes(state.when.toLowerCase()))) {
        closedLabel = state.stageLabel ?? state.label;
        break;
      }
    }
    if (closedLabel) stageLabel = closedLabel;
    if (!stageLabel && list.defaultOpenStageLabel) stageLabel = list.defaultOpenStageLabel;

    if (!company && list.companyAfterTitle && title) {
      const titleAt = leaves.findIndex((leaf) => leaf.text === title);
      const states = (list.closedStates ?? []).flatMap((s) => [s.label, s.when ?? ""]).map((s) => s.toLowerCase());
      const next = titleAt < 0 ? undefined : leaves.slice(titleAt + 1).find(({ el, text }) =>
        !el.closest("a, button, time, [data-role=status], .status, [role=status], [data-role=updated], .updated")
        && !actionText.test(text) && !knownStatuses.includes(text.toLowerCase()) && !states.includes(text.toLowerCase())
        && !/^(updated|applied|submitted|posted)\b|\bago$|^yesterday$|^today$/i.test(text));
      company = next?.text ?? "";
    }

    if (!title || (!job && !application && !(company && stageLabel))) continue;

    const row: TrackerRow = { title, company, stageLabel };
    if (updated) row.updatedText = updated;
    if (job) row.jobUrl = job.href;
    if (application) row.applicationUrl = application.href;
    if (closedLabel) row.list = "closed";
    rows.push(row);
  }

  cardCount = Math.max(cardCount, reported);
  if (checked && list.id === "ateam" && rows.length && rows.length < cardCount) {
    throw new Error(`partial: read ${rows.length} of ${cardCount} A.Team applications. Nothing imported.`);
  }
  if (checked && cardCount > 0 && rows.length === 0) {
    const where = address || list.listUrl;
    throw new Error(`parse-failed: ${where} shows ${cardCount} application cards and none could be read. The page layout changed; nothing was imported.`);
  }

  return { rows, cardCount, address };
}

function snapshotTracker(
  tracker: Pick<StatusTracker, "id" | "label" | "labels" | "pageUrls">,
  list: AppliedList,
): StatusTracker {
  const origin = new URL(list.listUrl).origin;
  const path = new RegExp(list.jobPath);
  const appPath = new RegExp(list.applicationPath);
  const jobIdFromUrl = (value: string) => {
    try {
      const url = new URL(value);
      if (url.origin !== origin && !(list.id === "ateam" && url.origin === "https://platform-v2.a.team")) return undefined;
      return path.exec(url.pathname)?.[1] ?? appPath.exec(url.pathname)?.[1];
    } catch {
      return undefined;
    }
  };
  const extractorScript = `(${readAppliedListPage.toString()})(document, ${JSON.stringify(list)}, true).rows`;
  return {
    ...tracker,
    auth: "browser-session",
    listUrl: list.listUrl,
    parse(html: string): TrackerRow[] {
      const page = readAppliedListPage(parseHTML(html).document as unknown as Document, list, false);
      if (page.cardCount > 0 && page.rows.length === 0) {
        const where = page.address || list.listUrl;
        throw new TrackerParseFailed(where, page.cardCount, `${tracker.id} tracker: ${where} shows ${page.cardCount} application cards and none could be read. The page layout changed.`);
      }
      if (list.id === "ateam" && page.rows.length < page.cardCount) {
        throw new TrackerCountGap(page.rows.length, page.cardCount, `A.Team read ${page.rows.length} of ${page.cardCount} applications.`);
      }
      return page.rows;
    },
    extractorScript,
    jobIdFromUrl,
    normalizeRow(row) {
      const jobId = row.jobId ?? (row.jobUrl && jobIdFromUrl(row.jobUrl)) ?? (row.applicationUrl && jobIdFromUrl(row.applicationUrl));
      return jobId ? { ...row, jobId } : row;
    },
  };
}

export const ateamTracker = snapshotTracker({
  id: "ateam",
  label: "A.Team",
  labels: {
    applied: { stage: "applied" },
    "in review": { stage: "applied" },
    "under review": { stage: "applied" },
    shortlisted: { stage: "screen" },
    concluded: { event: "concluded" },
    canceled: { stage: "expired" },
    cancelled: { stage: "expired" },
    closed: { stage: "expired" },
    proposed: { stage: "proposed" },
    interview: { stage: "interview" },
    "on hold": { event: "on-hold" },
    "role canceled": { stage: "expired" },
    "role cancelled": { stage: "expired" },
    "skills mismatch": { stage: "rejected" },
    "not selected": { stage: "rejected" },
    withdrawn: { stage: "withdrawn" },
  },
}, {
  id: "ateam",
  listUrl: "https://platform.a.team/mission-control/applied",
  headings: [],
  requireHeading: false,
  excludeSections: ["recommended missions", "recommended", "saved missions", "saved"],
  jobPath: "^/mission/([a-zA-Z0-9-]+)(?:/apply/[a-zA-Z0-9-]+/edit/[a-zA-Z0-9-]+)?/?$",
  applicationPath: "^/mission/([a-zA-Z0-9-]+)/(?:apply/[a-zA-Z0-9-]+/edit/[a-zA-Z0-9-]+|application(?:/[a-zA-Z0-9-]+)?)/?$",
  knownStatuses: [
    "concluded", "closed", "canceled", "cancelled",
    "proposed",
    "shortlisted",
    "in review",
    "under review",
    "on hold",
    "role canceled",
    "role cancelled",
    "skills mismatch",
    "not selected",
    "interview",
    "applied",
    "withdrawn",
  ],
});

export const braintrustTracker = snapshotTracker({
  id: "braintrust",
  label: "Braintrust",
  pageUrls: [
    "https://app.usebraintrust.com/my-work/applications",
    "https://app.usebraintrust.com/my-work/applications?history=1",
  ],
  labels: {
    submitted: { stage: "applied" },
    applied: { stage: "applied" },
    "under review": { stage: "applied" },
    interview: { stage: "interview" },
    rejected: { stage: "rejected" },
    withdrawn: { stage: "withdrawn" },
    closed: { stage: "expired" },
    "job filled": { stage: "expired" },
    "not accepting applications": { stage: "expired" },
    "on hold": { event: "on-hold" },
  },
}, {
  id: "braintrust",
  listUrl: "https://app.usebraintrust.com/my-work/applications",
  headings: ["My work", "Open Applications"],
  requireHeading: true,
  excludeSections: ["saved jobs", "saved"],
  jobPath: "^/jobs/([a-zA-Z0-9-]+)/?$",
  applicationPath: "^/my-work/applications/([a-zA-Z0-9-]+)/?$",
  knownStatuses: ["submitted", "applied", "under review", "interview", "rejected", "withdrawn", "closed", "job filled", "on hold"],
  defaultOpenStageLabel: "Applied",
  // "Show closed applications" (?history=1) lists open cards too; each card says whether it is closed.
  closedStates: [
    { label: "Closed" },
    { label: "Job filled" },
    { label: "Withdrawn" },
    { label: "Rejected" },
    { label: "On hold", when: "not accepting applications", stageLabel: "Not accepting applications" },
  ],
  companyAfterTitle: true,
});
