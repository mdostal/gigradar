export const DEADLINE_KINDS = ["assessment", "reply", "scheduled"] as const;
export type DeadlineKind = (typeof DEADLINE_KINDS)[number];

const labels: ReadonlyArray<[DeadlineKind, RegExp]> = [
  ["assessment", /\b(?:(?:assessment|test|take-home|quiz)\s+(?:deadline|expires|is due)|(?:complete|submit) (?:the |your |this )?(?:assessment|test|take-home|quiz))\s*(?:by|in|within|on|at|:)?\s*[:=]?\s*/gi],
  ["reply", /\b(?:reply|respond|confirm)\s+(?:by|within)\s+/gi],
  ["scheduled", /\b(?:interview|call|meeting)\s+(?:(?:is )?scheduled (?:for|on|at)|(?:time|starts at)\s*:?)\s*/gi],
];

const absolute = /^(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?\s*(?:Z|UTC|GMT|[+-]\d{2}:?\d{2})|[A-Za-z]{3,9} \d{1,2},? \d{4}(?:,| at)? \d{1,2}:\d{2}\s*(?:[ap]m\s*)?(?:UTC|GMT|[+-]\d{2}:?\d{2}))\b/i;
function normalizeDate(value: string): string {
  if (!/^\d{4}-/.test(value)) return value.replace(/ at /i, " ");
  return value.replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T")
    .replace(/\s*(?:UTC|GMT)$/i, "Z")
    .replace(/\s+(?=[+-]\d{2}:?\d{2}$)/, "");
}

const relative = /^(\d{1,4})\s*(hours?|days?)\b/i;

/** Only extract labelled times. Absolute times require a zone, and relative times require a stable message timestamp. */
export function extractDeadlines(text: string, relativeTo?: number): { kind: DeadlineKind; dueAt: string }[] {
  const result: { kind: DeadlineKind; dueAt: string }[] = [];
  for (const [kind, label] of labels) {
    for (const match of text.matchAll(label)) {
      const value = text.slice(match.index + match[0].length);
      const date = absolute.exec(value)?.[0];
      const duration = relative.exec(value);
      const at = date
        ? Date.parse(normalizeDate(date))
        : duration && relativeTo !== undefined
          ? relativeTo + Number(duration[1]) * 3_600_000 * (/^day/i.test(duration[2] ?? "") ? 24 : 1)
          : NaN;
      if (Number.isFinite(at)) {
        result.push({ kind, dueAt: new Date(at).toISOString() });
        break;
      }
    }
  }
  return result;
}
