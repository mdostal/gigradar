// GigRadar MCP Apps: the Today screen (PANT-3094). Renders the open_today
// payload: Needs-you issues, retainer and invoice alerts, plugin health.
// Read-only: no actions. The stuck band (data-slot="stuck-band") is left
// empty here and filled by a later story.
// Concatenated by src/mcp/apps/html.ts (viewSource()) into one function scope
// with ui/app.js, which defines state, h(), callTool and the other shared
// helpers used here. Plain browser JavaScript, no imports. Untrusted text
// goes into the DOM through textContent or form values only.

function renderToday() {
  var v = state.today;
  if (!v) return h("p", { class: "muted" }, "Loading Today…");
  var issues = v.openIssues || [];
  var alerts = v.alerts || [];
  var plugins = v.plugins || { plugins: [], activeCount: 0 };
  var issueCount = v.openIssuesCount != null ? v.openIssuesCount : issues.length;
  var alertCount = v.retainerAlertCount != null ? v.retainerAlertCount : alerts.length;

  var header = h("header", { class: "screen-head" },
    h("h1", null, "Today"),
    h("div", { class: "tiles" },
      tile("Needs you", issueCount, issueCount ? "warn" : null, null),
      tile("Retainer alerts", alertCount, alertCount ? "warn" : null, null),
      tile("Plugins connected", plugins.activeCount || 0, null, null)),
    h("p", { class: "muted small" }, "Updated " + fmtDate(v.generatedAt) + (v.periodYm ? " · period " + v.periodYm : "")));

  var needsYou = h("section", { class: "section" },
    h("h2", null, "Needs you"),
    issues.length
      ? h("table", { class: "list" },
          h("thead", null, h("tr", null, h("th", null, "Issue"), h("th", null, "Severity"), h("th", null, "Source"), h("th", null, "Raised"))),
          h("tbody", null, issues.map(function (i) {
            return h("tr", null,
              h("td", null, h("strong", null, i.title), h("div", { class: "muted small" }, i.message)),
              h("td", { "data-label": "Severity" }, levelBadge(i.severity)),
              h("td", { "data-label": "Source" }, i.source),
              h("td", { "data-label": "Raised" }, fmtDate(i.raisedAt)));
          })))
      : h("p", { class: "empty" }, "Nothing needs you right now."),
    issueCount > issues.length ? h("p", { class: "muted small" }, "Showing " + issues.length + " of " + issueCount + " open issues.") : null);

  var alertSection = h("section", { class: "section" },
    h("h2", null, "Retainer and invoice alerts"),
    alerts.length
      ? alerts.map(function (a) {
          var burn = a.burn || {};
          return h("article", { class: "card" },
            h("h3", null, a.clientName),
            h("p", null, burnLine(burn), " ", levelBadge(burn.warningLevel || "none", burnLevelLabel(burn.warningLevel))),
            findingList(a.findings));
        })
      : h("p", { class: "empty" }, "No retainer or invoice alerts."));

  var pluginSection = h("section", { class: "section" },
    h("h2", null, "Plugins"),
    (plugins.plugins || []).length
      ? h("table", { class: "list" },
          h("thead", null, h("tr", null, h("th", null, "Plugin"), h("th", null, "Health"), h("th", null, "Detail"))),
          h("tbody", null, plugins.plugins.map(function (p) {
            return h("tr", null,
              h("td", null, h("strong", null, p.name), h("div", { class: "muted small" }, p.tagline)),
              h("td", { "data-label": "Health" }, levelBadge(p.health)),
              h("td", { "data-label": "Detail" }, p.statusDetail));
          })))
      : h("p", { class: "empty" }, "No plugins registered."));

  return h("div", null, header,
    // Filled by the stuck band story; stays empty until then.
    h("div", { "data-slot": "stuck-band" }),
    needsYou, alertSection, pluginSection);
}

/** "12.5 of 20 h used (63%)" from a retainer burn summary. Shared with the Engagements screen. */
function burnLine(burn) {
  if (!burn || burn.totalHours == null) return "No hours logged.";
  if (burn.monthlyHoursCap == null) return fmtHours(burn.totalHours) + " h logged (no cap)";
  return fmtHours(burn.totalHours) + " of " + fmtHours(burn.monthlyHoursCap) + " h used" +
    (burn.percentUsed != null ? " (" + Math.round(burn.percentUsed) + "%)" : "");
}

function burnLevelLabel(level) {
  return { none: "within cap", warning_75: "75% of cap", critical_95: "95% of cap", over_cap: "over cap" }[level] || words(level);
}

/** Drift findings as a list, each with its severity glyph and word. Shared with the Engagements screen. */
function findingList(findings) {
  if (!findings || !findings.length) return null;
  return h("ul", { class: "findings" }, findings.map(function (f) {
    return h("li", null, levelBadge(f.severity), " ", f.message);
  }));
}
