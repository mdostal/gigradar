interface ChartInput {
  rows: readonly {
    submittedAt: string;
    dateKnown: boolean;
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

/** Read-time dimensions only support applied-on until stored tags are available. */
export function platformLevelChartModel(input: ChartInput) {
  if (input.groupBy !== "applied-on") throw new Error("Found-on requires stored application tags.");
  const { day, range, timeZone = "UTC" } = input;
  const date = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const counts = new Map<string, number>();
  let totalApplications = 0;
  for (const row of input.rows) {
    if (!row.dateKnown) continue;
    const submitted = Date.parse(row.submittedAt);
    if (!Number.isFinite(submitted)) continue;
    const local = date.format(submitted);
    if (local < (day ?? range.from) || local > (day ?? range.to)) continue;
    totalApplications++;
    const labels = new Set(row.dimensions.platform.map(label => label.trim()).filter(Boolean));
    if (!labels.size) labels.add("Unknown");
    for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const rows = [...counts].map(([label, total]) => ({
    key: label.toLowerCase().replaceAll(" ", "-"),
    label, total, segments: [{ levelId: null, count: total }],
  })).sort((a, b) => Number(a.key === "unknown") - Number(b.key === "unknown")
    || b.total - a.total || a.label.localeCompare(b.label));

  return {
    rows, totalApplications, unknownLast: true as const,
    multiTagNote: "Applications on multiple platforms count once on each. Platform totals can exceed the number of applications.",
  };
}
