// GigRadar MCP Apps: applications by platform and priority level (PANT-3093,
// UI spec §2a section 1). Boards and the daily report both draw it here, so a
// platform's count can't differ between them.
//
// Horizontal stacked bars, one per platform, one segment per level, built with
// createElementNS (no SVG strings). The figure has role="img" and an aria
// sentence; a visually hidden table beside it holds the same numbers.
//
// Model: { rows: [row], levels: [level], footnote }
//   row     { key, label, segments: [{ level, n }], total, known }
//           key "unknown" is always drawn last, never merged into Other.
//           total defaults to the sum of the segments; known false = "—".
//   level   a levelPill() model, or null for "No level" (hatched)
//   levels  the configured levels in order; empty or missing = priority
//           levels not set: one plain bar per row and a "Set priority
//           levels" note.
//   footnote  e.g. the multi-tag rule ("An application on two platforms
//             counts in each row."), shown under the chart.
//
// opts: { label } the aria/heading noun ("Applied by platform and level").
// Each row's count carries data-metric="applied-{key}" and the overall total
// data-metric="applied-total". Pure: no tool calls, no links.

var chartSeq = 0;

function chartToggle(groupBy, onGroup) {
  function button(value, label) {
    return h("button", { type: "button", class: "seg-btn" + (groupBy === value ? " active" : ""), "aria-pressed": String(groupBy === value),
      disabled: !!state.busy, onclick: function () {
        if (value !== groupBy) return act("Grouping applications", function () { return onGroup(value); });
      } }, label);
  }
  return h("div", { class: "seg", role: "group", "aria-label": "Group applications" },
    button("applied-on", "Applied on"), button("found-on", "Found on"));
}

function chartPairs(pairs) {
  return h("details", null, h("summary", null, "Found by applied"),
    h("table", null,
      h("thead", null, h("tr", null, ["Found on", "Applied on", "Applications"].map(function (name) {
        return h("th", { scope: "col" }, name);
      }))),
      h("tbody", null, pairs.map(function (pair) {
        return h("tr", null, h("td", null, pair.found), h("td", null, pair.applied), h("td", null, fmtCount(pair.count)));
      }))));
}

function chartRowTotal(row) {
  if (row.total !== undefined && row.total !== null) return Number(row.total) || 0;
  return (row.segments || []).reduce(function (sum, s) { return sum + (Number(s.n) || 0); }, 0);
}

function chartRows(model) {
  var rows = ((model && model.rows) || []).slice();
  var unknown = rows.filter(function (r) { return r.key === "unknown"; });
  return rows.filter(function (r) { return r.key !== "unknown"; }).concat(unknown);
}

function chartBar(row, max, leveled, hatchId) {
  var bar = svg("svg", { class: "pc-bar", viewBox: "0 0 100 10", preserveAspectRatio: "none", "aria-hidden": "true", focusable: "false" });
  bar.appendChild(svg("defs", null,
    svg("pattern", { id: hatchId, width: "3", height: "3", patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" },
      svg("rect", { width: "3", height: "3", class: "pc-hatch-bg" }),
      svg("line", { x1: "0", y1: "0", x2: "0", y2: "3", class: "pc-hatch-line" }))));
  var x = 0;
  var segments = leveled ? (row.segments || []) : [{ level: undefined, n: chartRowTotal(row) }];
  segments.forEach(function (s) {
    var n = Number(s.n) || 0;
    if (n <= 0 || max <= 0) return;
    var w = (100 * n) / max;
    var rect = svg("rect", { "data-count": n, x: x.toFixed(3), y: "0", width: w.toFixed(3), height: "10" });
    if (!leveled) rect.setAttribute("class", "pc-plain");
    else if (s.level) applyLevelColor(rect, s.level);
    else { applyLevelColor(rect, null); rect.setAttribute("fill", "url(#" + hatchId + ")"); }
    bar.appendChild(rect);
    x += w;
  });
  return bar;
}

function chartLevelName(level) {
  return level ? (level.short || level.label || "Level") : "No level";
}

function chartSentence(label, rows) {
  var parts = rows.map(function (r) { return (r.label || r.key) + " " + fmtCount(chartRowTotal(r), r.known); });
  return label + ": " + (parts.length ? parts.join(", ") : "no data") + ".";
}

function chartTable(rows, levels, leveled) {
  var cols = leveled ? levels.concat([null]) : [];
  return h("table", { class: "sr-only pc-table" },
    h("thead", null, h("tr", null,
      h("th", { scope: "col" }, "Platform"),
      cols.map(function (l) { return h("th", { scope: "col" }, chartLevelName(l)); }),
      h("th", { scope: "col" }, "Total"))),
    h("tbody", null, rows.map(function (r) {
      return h("tr", { "data-row": r.key },
        h("th", { scope: "row" }, r.label || r.key),
        cols.map(function (l) {
          var n = (r.segments || []).filter(function (s) { return l ? s.level && s.level.id === l.id : !s.level; })
            .reduce(function (sum, s) { return sum + (Number(s.n) || 0); }, 0);
          return h("td", null, fmtCount(n, r.known));
        }),
        h("td", null, fmtCount(chartRowTotal(r), r.known)));
    })));
}

var causeLabels = new Map([
  ["no-levels", "Levels were not configured"], ["title-only", "Title only"],
  ["no-rate", "No rate listed"], ["not-comparable", "Rate cannot be compared"],
  ["hours-unknown", "Weekly hours not stated"],
  ["unknown-type", "Unknown engagement type"], ["below-floors", "Below minimums"],
  ["no-match", "No matching rule"],
]);

function chartCauses(causes) {
  if (!causes || !causes.length) return null;
  return h("details", null, h("summary", null, "No level by cause"),
    h("ul", null, causes.map(function (entry) {
      return h("li", null, causeLabels.get(entry.cause) || "No recorded cause", ": ", fmtCount(entry.count));
    })));
}

function appliedLevelTitle(model) {
  if (!model.levels || !model.levels.length || !model.totals) return null;
  return model.levels.concat([null]).map(function (level, i) {
    return chartLevelName(level) + ": " + fmtCount(model.totals[i]);
  }).join(", ");
}

/** platformLevelChart(model, { label }) => <figure class="pc"> */
function platformLevelChart(model, opts) {
  opts = opts || {};
  model = model || {};
  var label = opts.label || "Applied by platform and level";
  var grouping = model.groupBy === "found-on" ? "Found on" : "Applied on";
  if (model.groupBy) label = grouping + " · " + (opts.label || "Applications by platform");
  var rows = chartRows(model);
  var levels = (model.levels || []).map(function (l) {
    return Object.assign({ short: l.label, count: model.levels.length }, l);
  });
  var byId = new Map(levels.map(function (l) { return [l.id, l]; }));
  rows = rows.map(function (r) {
    return Object.assign({}, r, { segments: (r.segments || []).map(function (s) {
      return s.count == null ? s : { level: byId.get(s.levelId) || null, n: s.count };
    }) });
  });
  var leveled = levels.length > 0;
  var max = rows.reduce(function (m, r) { return Math.max(m, chartRowTotal(r)); }, 0);
  var allKnown = rows.every(function (r) { return r.known !== false; });
  var total = model.totalApplications != null ? model.totalApplications : rows.reduce(function (sum, r) { return sum + chartRowTotal(r); }, 0);
  var note = model.multiTagNote || model.footnote;
  var seq = ++chartSeq;

  var chart = h("div", { class: "pc-chart", role: "img", "aria-label": chartSentence(label, rows) },
    rows.map(function (r, i) {
      return h("div", { class: "pc-row", "data-row": r.key },
        h("span", { class: "pc-label" }, r.label || r.key),
        chartBar(r, max, leveled, "pc-hatch-" + seq + "-" + i),
        h("span", { class: "pc-n", "data-metric": "applied-" + r.key }, fmtCount(chartRowTotal(r), r.known)));
    }));

  var legend = leveled
    ? h("p", { class: "pc-legend small" }, levels.concat([null]).map(function (l) { return levelPill(l); }))
    : h("p", { class: "muted small" }, "Set priority levels to break this down.");

  return h("figure", { class: "pc" },
    h("figcaption", { class: "pc-head" },
      h("span", null, label),
      " ",
      h("span", { class: "muted", "data-metric": "applied-total" }, fmtCount(total, allKnown ? true : false))),
    model.groupBy && opts.onGroup ? chartToggle(model.groupBy, opts.onGroup) : null,
    rows.length ? chart : h("p", { class: "empty", role: "img", "aria-label": chartSentence(label, rows) }, statusChip("no-data")),
    rows.length ? chartTable(rows, levels, leveled) : null,
    rows.length ? legend : null,
    leveled ? chartCauses(model.causes) : null,
    note ? h("p", { class: "muted small pc-foot" }, note) : null,
    model.recordedBeforeTagging > 0 ? h("p", { class: "muted small" },
      model.recordedBeforeTagging + " applications were recorded before tagging; their platform is inferred.") : null,
    model.foundByApplied && model.foundByApplied.length ? chartPairs(model.foundByApplied) : null);
}
