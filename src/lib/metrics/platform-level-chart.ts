import type { UnleveledCause } from "../matching/priority-level.js";

interface ChartInput {
  rows: readonly {
    submittedAt: string;
    levelId?: string | null;
    unleveledCause?: UnleveledCause;
    dateKnown: boolean;
    dimensions: { platform: readonly string[] };
  }[];
  levels?: readonly { id: string; label: string; index: number }[];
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

/** Read-time dimensions only support applied-on until stored tags are available. */
export function platformLevelChartModel(input: ChartInput) {
  if (input.groupBy !== "applied-on") throw new Error("Found-on requires stored application tags.");
  const { day, range, timeZone = "UTC" } = input;
  const date = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const levels = (input.levels ?? []).map(({ id, label, index }) => ({ id, label, index }));
  const positions = new Map(levels.map((l, i) => [l.id, i]));
  const empty = () => Array<number>(levels.length + 1).fill(0);
  const totals = empty();
  const causes = new Map<UnleveledCause | "unknown", number>();
  const counts = new Map<string, number[]>();
  let totalApplications = 0;
  for (const row of input.rows) {
    if (!row.dateKnown) continue;
    const submitted = Date.parse(row.submittedAt);
    if (!Number.isFinite(submitted)) continue;
    const local = date.format(submitted);
    if (local < (day ?? range.from) || local > (day ?? range.to)) continue;
    totalApplications++;
    // Count once per application for the tile and causes, once per distinct platform below.
    const i = positions.get(row.levelId ?? "") ?? levels.length;
    totals[i]!++;
    if (levels.length && i === levels.length) {
      const cause = row.unleveledCause ?? "unknown";
      causes.set(cause, (causes.get(cause) ?? 0) + 1);
    }
    const labels = new Set(row.dimensions.platform.map(label => label.trim()).filter(Boolean));
    if (!labels.size) labels.add("Unknown");
    for (const label of labels) {
      const buckets = counts.get(label) ?? empty();
      buckets[i]!++;
      counts.set(label, buckets);
    }
  }
  const rows = [...counts].map(([label, buckets]) => ({
    key: label.toLowerCase().replaceAll(" ", "-"),
    label, total: buckets.reduce((sum, n) => sum + n, 0),
    segments: buckets.map((count, i) => ({ levelId: levels[i]?.id ?? null, count })),
  })).sort((a, b) => Number(a.key === "unknown") - Number(b.key === "unknown")
    || b.total - a.total || a.label.localeCompare(b.label));

  return {
    levels, totals, causes: [...causes].map(([cause, count]) => ({ cause, count })),
    rows, totalApplications, unknownLast: true as const,
    multiTagNote: "Applications on multiple platforms count once on each. Platform totals can exceed the number of applications.",
  };
}
