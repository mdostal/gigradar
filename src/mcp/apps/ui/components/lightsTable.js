// GigRadar MCP Apps: the per-board lights table (PANT-3093). Boards shows it
// live, the daily report shows one day; both build it here so a light, its
// word and its counts can't differ between them. A light is always this table,
// never a chart (a per-board status isn't a quantity).
//
// Model: { boards: [board] }, board =
//   { id, label, light, cause, crawl, applied: { n, of, known },
//     openFit: { n, known }, crawled, fullyWorked, fix: { label, actionId } }
//   light       worked | partial | not-worked | not-yet | no-data (a STATUS key)
//   cause       why the light isn't green, plain text ("Crawl hasn't run since Tue.")
//   crawl       the crawl column in live mode ("ok 11:02", "page 1 of 7")
//   applied     applied today against the budget `of`; known false = "—"
//   openFit     open fit gigs left; known false = "—"
//   crawled, fullyWorked  booleans or null (day mode); null = "—"
//   fix         a button under the row (live mode), run through opts.onAction
//
// opts: { mode: "live" | "day", onAction, busy }
//   onAction(actionId, board) runs a fix button; with none, no buttons are drawn.
// The summary line counts every light; its numbers carry data-metric so the
// Boards and daily-report renders can be compared. Pure: no tool calls.

var LIGHT_ORDER = ["not-worked", "partial", "no-data", "not-yet", "worked"];

function lightsYesNo(v) {
  return v === true ? "yes" : v === false ? "no" : "—";
}

function lightsCount(c) {
  if (!c) return "—";
  return fmtCountOf(c.n, c.of, c.known);
}

/** "✕ 1 Not worked ◐ 2 Partial …": one chip per light that occurs, in a fixed order. */
function lightsSummary(boards, compact) {
  var counts = {};
  boards.forEach(function (b) { counts[b.light] = (counts[b.light] || 0) + 1; });
  return h("p", { class: "lights-summary", "data-metric": compact ? null : "lights" },
    LIGHT_ORDER.filter(function (k) { return counts[k]; }).map(function (k) {
      return h("span", { class: "lights-count", "data-metric": compact ? null : "light-" + k }, statusChip(k, { prefix: fmtCount(counts[k]) }));
    }));
}

function lightsRow(b, mode) {
  var light = STATUS[b.light] ? b.light : "no-data";
  if (mode === "day") {
    return h("tr", { "data-board": b.id, "data-light": light },
      h("td", { "data-label": "Board" }, b.label || b.id),
      h("td", { "data-label": "Crawled" }, lightsYesNo(b.crawled)),
      h("td", { "data-label": "Fully worked" }, lightsYesNo(b.fullyWorked)),
      h("td", { "data-label": "Applied", "data-metric": "applied-" + b.id }, lightsCount(b.applied)),
      h("td", { "data-label": "State" }, statusChip(light)));
  }
  return h("tr", { "data-board": b.id, "data-light": light },
    h("td", { "data-label": "State" }, statusChip(light)),
    h("td", { "data-label": "Board" }, b.label || b.id),
    h("td", { "data-label": "Crawl" }, b.crawl || "—"),
    h("td", { "data-label": "Applied", "data-metric": "applied-" + b.id }, lightsCount(b.applied)),
    h("td", { "data-label": "Open fit" }, lightsCount(b.openFit)));
}

function lightsFixRow(b, opts) {
  var fixButton = b.fix && typeof opts.onAction === "function"
    ? h("button", { type: "button", class: "btn", "data-action": b.fix.actionId, disabled: !!opts.busy, onclick: function () { opts.onAction(b.fix.actionId, b); } }, b.fix.label)
    : null;
  if (!b.cause && !fixButton) return null;
  return h("tr", { class: "lights-fix", "data-board": b.id },
    h("td", { colspan: "5" }, b.cause ? h("span", { class: "muted" }, b.cause) : null, b.cause && fixButton ? " " : null, fixButton));
}

/** lightsTable(model, { mode: "live" | "day", onAction, busy }) => Element */
function lightsTable(model, opts) {
  opts = opts || {};
  var mode = opts.mode === "day" ? "day" : "live";
  var boards = (model && model.boards) || [];
  var head = mode === "day"
    ? ["Board", "Crawled", "Fully worked", "Applied", "State"]
    : ["State", "Board", "Crawl", "Applied", "Open fit"];
  var rows = [];
  boards.forEach(function (b) {
    rows.push(lightsRow(b, mode));
    if (mode === "live") {
      var fix = lightsFixRow(b, opts);
      if (fix) rows.push(fix);
    }
  });
  return h("div", { class: "lights lights-" + mode },
    lightsSummary(boards),
    boards.length
      ? h("table", { class: "gigs lights-table" },
          h("thead", null, h("tr", null, head.map(function (t) { return h("th", { scope: "col" }, t); }))),
          h("tbody", null, rows))
      : h("p", { class: "empty" }, statusChip("no-data")));
}
