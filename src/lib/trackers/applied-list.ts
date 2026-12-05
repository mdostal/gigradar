// Snapshot readers for the candidate-facing A.Team and Braintrust lists.
// The selectors describe the fixture layouts pending a signed-in check.
import { pageExtractor } from "./extract.js";
import type { StatusTracker, TrackerRow } from "./tracker.js";

interface AppliedList {
  listUrl: string;
  heading: string;
  jobPath: string;
  applicationPath: string;
}

function extractAppliedList(doc: Document, list: AppliedList): TrackerRow[] {
  const label = list.heading.toLowerCase();
  const heading = [...doc.querySelectorAll("h1, h2, h3, [role=heading]")].find(
    (node) => node.textContent?.trim().toLowerCase() === label,
  );
  const tab = [...doc.querySelectorAll('[role=tab][aria-selected=true]')].find(
    (node) => node.textContent?.trim().toLowerCase() === label,
  );
  const panelId = tab?.getAttribute("aria-controls");
  const scope = (panelId && doc.getElementById(panelId))
    || heading?.closest("section, [role=tabpanel], main");
  if (!scope) return [];

  const base = new URL(list.listUrl);
  const jobPath = new RegExp(list.jobPath);
  const applicationPath = new RegExp(list.applicationPath);
  const rows: TrackerRow[] = [];
  for (const item of scope.querySelectorAll("article, li, tbody tr, [role=row]")) {
    if (item.closest("[hidden], [aria-hidden=true], nav")) continue;
    if (item.querySelector("article, li, tbody tr, [role=row]")) continue;

    let job: URL | undefined;
    let application: URL | undefined;
    let jobTitle = "";
    for (const link of item.querySelectorAll("a[href]")) {
      let url: URL;
      try {
        url = new URL(link.getAttribute("href")!, base);
      } catch {
        continue;
      }
      if (url.origin !== base.origin || url.username || url.password) continue;
      if (!job && jobPath.test(url.pathname)) {
        job = url;
        jobTitle = link.textContent?.trim() ?? "";
      }
      if (!application && applicationPath.test(url.pathname)) application = url;
    }
    const title = item.querySelector("[data-role=title], h2, h3, h4")?.textContent?.trim() || jobTitle;
    const company = item.querySelector("[data-role=company], .company")?.textContent?.trim() ?? "";
    const stageLabel = item.querySelector("[data-role=status], .status, [role=status]")?.textContent?.trim() ?? "";
    if (!title || (!job && !application && !(company && stageLabel))) continue;

    const row: TrackerRow = { title, company, stageLabel };
    const updated = item.querySelector("[data-role=updated], .updated, time")?.textContent?.trim();
    if (updated) row.updatedText = updated;
    if (job) row.jobUrl = job.href;
    if (application) row.applicationUrl = application.href;
    rows.push(row);
  }
  return rows;
}

function snapshotTracker(tracker: Pick<StatusTracker, "id" | "label" | "labels">, list: AppliedList): StatusTracker {
  const extractor = pageExtractor(extractAppliedList, list);
  const origin = new URL(list.listUrl).origin;
  const path = new RegExp(list.jobPath);
  const jobIdFromUrl = (value: string) => {
    try {
      const url = new URL(value);
      return url.origin === origin ? path.exec(url.pathname)?.[1] : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    ...tracker,
    auth: "browser-session",
    listUrl: list.listUrl,
    parse: extractor.parse,
    extractorScript: extractor.script,
    jobIdFromUrl,
    normalizeRow(row) {
      const jobId = row.jobId ?? (row.jobUrl && jobIdFromUrl(row.jobUrl));
      return jobId ? { ...row, jobId } : row;
    },
  };
}

export const ateamTracker = snapshotTracker({
  id: "ateam",
  label: "A.Team",
  labels: {
    applied: { stage: "applied" },
    "under review": { stage: "applied" },
    shortlisted: { stage: "screen" },
    interview: { stage: "interview" },
    "not selected": { stage: "rejected" },
    withdrawn: { stage: "withdrawn" },
  },
}, {
  listUrl: "https://platform.a.team/mission-control/applied",
  heading: "Applied Missions",
  jobPath: "^/mission/([a-f0-9]{24})/?$",
  applicationPath: "^/mission/[a-f0-9]{24}/application(?:/[a-zA-Z0-9-]+)?/?$",
});

export const braintrustTracker = snapshotTracker({
  id: "braintrust",
  label: "Braintrust",
  labels: {
    submitted: { stage: "applied" },
    applied: { stage: "applied" },
    "under review": { stage: "applied" },
    interview: { stage: "interview" },
    rejected: { stage: "rejected" },
    withdrawn: { stage: "withdrawn" },
  },
}, {
  listUrl: "https://app.usebraintrust.com/my-work/applications",
  heading: "Open Applications",
  jobPath: "^/jobs/([a-zA-Z0-9-]+)/?$",
  applicationPath: "^/my-work/applications/[a-zA-Z0-9-]+/?$",
});
