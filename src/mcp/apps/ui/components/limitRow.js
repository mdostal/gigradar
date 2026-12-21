// GigRadar MCP Apps: one platform limit row (PANT-3093, UI spec §2a section 3).
// The daily report and later pacing sections show a platform's budget here, so
// "Budget from", the counts and the limit state read the same everywhere.
//
// Model: { platform, used, budget, left, state, resetAt, budgetFrom, learned,
//          evidence: { foundAt, kind, resetAt, text } }
//   used, budget, left  { n, known }; known false (or missing) = "—", never 0
//   state       limit-open | limit-near | limit-closed | limit-unknown (a STATUS key)
//   resetAt     the reset time shown in "Closed until {reset}"
//   budgetFrom  config | learned | learned-lower | learned-higher | null
//               (learned-higher names `learned`, the value that was not used)
//   evidence    the notice behind a learned limit; absent = no evidence row.
//               Its text is third-party: muted, capped, "Text from {platform}:".
//
// opts: none yet. limitRow() returns a <tbody> (the row plus its collapsed
// evidence row) so several sit in one limitTable(). Pure: no tool calls, no links.

var LIMIT_HEAD = ["Platform", "Used", "Budget", "Budget from", "Left", "State"];

function limitNumber(c) {
  return c ? fmtCount(c.n, c.known === undefined ? true : c.known) : "—";
}

function limitBudgetFrom(m) {
  if (m.budgetFrom === "your setting" || m.budgetFrom === "default" || m.budgetFrom === "learned (lower than yours)") {
    return m.budgetFrom + (m.learnedHigherIgnored && m.learnedHigherIgnored.known
      ? " (learned " + fmtCount(m.learnedHigherIgnored.value) + " is higher, not used)" : "");
  }
  if (m.budgetFrom === "config") return "your setting";
  if (m.budgetFrom === "learned") return "learned";
  if (m.budgetFrom === "learned-lower") return "learned (lower than yours)";
  if (m.budgetFrom === "learned-higher") return "your setting (learned " + fmtCount(m.learned) + " is higher, not used)";
  return "—";
}

function limitEvidence(m) {
  var e = m.evidence;
  if (!e) return null;
  var notice = e.thirdPartyText ? e.thirdPartyText.text : e.text;
  var facts = [
    e.foundAt ? "found " + e.foundAt : null,
    e.kind ? "kind: " + e.kind : null,
    e.resetAt ? "reset " + e.resetAt : null,
  ].filter(Boolean).join(" · ");
  return h("tr", { class: "limit-evidence", "data-platform": m.platform },
    h("td", { colspan: String(LIMIT_HEAD.length) },
      h("details", null,
        h("summary", { class: "muted small" }, "Evidence" + (facts ? ": " + facts : "")),
        notice ? quotedText(m.platform, notice) : null)));
}

/** limitRow(model) => <tbody class="limit-row">: the platform row and its evidence row. */
function limitRow(m) {
  m = m || {};
  var key = STATUS[m.state] ? m.state : "limit-unknown";
  var unknown = key === "limit-unknown";
  return h("tbody", { class: "limit-row", "data-platform": m.platform, "data-state": key },
    h("tr", null,
      h("td", { "data-label": "Platform" }, m.platform || "Unknown"),
      h("td", { "data-label": "Used", "data-metric": "limit-used-" + (m.platform || "unknown") }, unknown ? "—" : limitNumber(m.used)),
      h("td", { "data-label": "Budget" }, limitNumber(m.budget), m.window && m.window !== "day" ? " / " + m.window : null),
      h("td", { "data-label": "Budget from" }, limitBudgetFrom(m)),
      h("td", { "data-label": "Left" }, unknown ? "—" : limitNumber(m.left)),
      h("td", { "data-label": "State" }, statusChip(key, { vars: { reset: m.resetAt } }))),
    limitEvidence(m));
}

/** limitTable([model]) => <table>: the header plus one limitRow() per platform. */
function limitTable(models) {
  return h("table", { class: "gigs limit-table" },
    h("thead", null, h("tr", null, LIMIT_HEAD.map(function (t) { return h("th", { scope: "col" }, t); }))),
    (models || []).map(limitRow));
}
