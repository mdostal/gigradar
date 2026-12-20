import { getPlatform } from "../accounts/platforms.js";
import { platformLabel } from "./application-dimensions.js";

interface ChartInput {
  rows: readonly {
    submittedAt: string;
    dateKnown: boolean;
    discoveryBoard?: string | null;
    applyPlatforms?: readonly string[] | null;
    dimensions: { platform: readonly string[] };
  }[];
  levels?: readonly { id: string }[];
  groupBy: "applied-on" | "found-on";
  /** Inclusive local calendar dates. A single day overrides the range. */
  range: { from: string; to: string };
  day?: string;
  timeZone?: string;
}

export function lastSevenDays(to: string) {
  const start = new Date(to);
  start.setUTCDate(start.getUTCDate() - 6);
  return { from: start.toISOString().slice(0, 10), to };
}

function tagLabel(id: string) {
  if (!id || id.toLowerCase() === "unknown") return "Unknown";
  return getPlatform(id)?.label ?? platformLabel(id);
}

function increment(counts: Map<string, number>, label: string) {
  counts.set(label, (counts.get(label) ?? 0) + 1);
}

function chartRows(counts: Map<string, number>) {
  return [...counts].map(([label, total]) => ({
    key: label.toLowerCase().replaceAll(" ", "-"),
    label, total, segments: [{ levelId: null, count: total }],
  })).sort((a, b) => Number(a.key === "unknown") - Number(b.key === "unknown")
    || b.total - a.total || a.label.localeCompare(b.label));
}

export function platformLevelChartModel(input: ChartInput) {
  const { day, range, timeZone = "UTC" } = input;
  const date = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const counts = new Map<string, number>();
  const discoveries = new Map<string, number>();
  const pairs = new Map<string, Map<string, number>>();
  let recordedBeforeTagging = 0;
  let totalApplications = 0;
  for (const row of input.rows) {
    if (!row.dateKnown) continue;
    const submitted = Date.parse(row.submittedAt);
    if (!Number.isFinite(submitted)) continue;
    const local = date.format(submitted);
    if (local < (day ?? range.from) || local > (day ?? range.to)) continue;
    totalApplications++;
    if (row.discoveryBoard == null || row.applyPlatforms == null) recordedBeforeTagging++;
    const inferred = row.dimensions.platform.map(label => label.trim()).filter(Boolean);
    const found = tagLabel(row.discoveryBoard?.trim() ?? inferred[0] ?? "Unknown");
    increment(discoveries, found);
    const hops = row.applyPlatforms ?? inferred;
    const labels = new Set(hops.map(id => id.trim()).filter(Boolean).map(tagLabel));
    if (!labels.size) labels.add("Unknown");
    const destinations = pairs.get(found) ?? new Map<string, number>();
    pairs.set(found, destinations);
    for (const label of labels) {
      increment(counts, label);
      increment(destinations, label);
    }
  }

  // Freeze discovery totals separately: a multi-hop application has several
  // pairs but only one discovery, even when reopening a closed day's report.
  const foundRows = chartRows(discoveries);
  const rows = input.groupBy === "found-on" ? foundRows : chartRows(counts);
  const foundByApplied = foundRows.flatMap(({ label: found }) =>
    [...pairs.get(found)!].map(([applied, count]) => ({ found, applied, count })));
  return {
    groupBy: input.groupBy, foundRows, foundByApplied, recordedBeforeTagging,
    rows, totalApplications, unknownLast: true as const,
    multiTagNote: "Applications on multiple platforms count once on each. Platform totals can exceed the number of applications.",
  };
}
