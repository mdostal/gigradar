// GigRadar MCP Apps: the Today screen (PANT-3094). Renders the open_today
// payload: the stuck band, Needs-you issues, retainer and invoice alerts,
// plugin health.
// The stuck band (PANT-3098, UI spec §1e) shows up to three stuckCard rows,
// then “All N on Boards” for the rest. Only the agent takes a lease after the
// owner asks in chat. Stuck issues are kept out of Needs you so
// each shows once.
// Concatenated by src/mcp/apps/html.ts (viewSource()) into one function scope
// with ui/app.js, which defines state, h(), callTool and the other shared
// helpers used here. Plain browser JavaScript, no imports. Untrusted text
// goes into the DOM through textContent or form values only.

function renderToday() {
  var v = state.today;
  if (!v) return h("p", { class: "muted" }, "Loading Today…");
  var issues = (v.openIssues || []).filter(function (i) { return !isStuckIssue(i); });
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
    h("div", { "data-slot": "stuck-band" }, stuckBand(v.stuck)),
    needsYou, alertSection, pluginSection);
}

var STUCK_BAND_ROWS = 3;

function isStuckIssue(issue) {
  return !!(issue && issue.context && issue.context.kind === "stuck-application");
}

/** The band: "{glyph} N Stuck", up to three rows, then the overflow control. Null with nothing stuck. */
function stuckBand(stuck) {
  var items = (stuck && stuck.items) || [];
  var closed = (stuck && stuck.closed) || [];
  if (!items.length && !closed.length) return null;
  var count = stuck.count != null ? stuck.count : items.length;
  return h("section", { class: "section stuck-band", "aria-label": "Stuck applications" },
    h("h2", { class: "stuck-band-head" }, statusChip("stuck", { prefix: fmtCount(count) })),
    h("div", { class: "stuck-band-rows" }, items.slice(0, STUCK_BAND_ROWS).map(function (item) {
      var asked = item.state === "stuck" && state.askedIssues && state.askedIssues.has(item.issueId);
      var row = asked ? Object.assign({}, item, { state: "asked", action: "Watch the thread, then check status when the tab is open." }) : item;
      return h("div", null, stuckCard(row, {
        density: "row", expanded: !!item.episodeId,
        primary: item.episodeId ? undefined : "open-gig",
        onAction: item.gigFound === false ? null : stuckAction, busy: !!state.busy,
      }), state.abandon && state.abandon.issueId === item.issueId ? abandonStrip(item, stuck.abandonReasons) : null);
    })),
    count > STUCK_BAND_ROWS ? stuckBandOverflow(count) : null,
    closed.length ? h("details", null, h("summary", null, "Closed today"),
      closed.map(function (item) { return stuckCard(item, { onAction: stuckAction, busy: !!state.busy }); })) : null);
}

function refreshStuck() {
  return callTool("open_today").then(function (view) { state.today = view; state.askedIssues = new Set(); });
}

function saveWork(item, move, ignore) {
  return act("Updating application", async function () {
    if (item.questionId && move.state === "owner-cleared") move.questionId = item.questionId;
    await callTool("set_stuck_application_state", Object.assign({ gigKey: item.gigKey, episodeId: item.episodeId }, move));
    if (move.questionId) {
      await openInT3Tab({ kind: "stuck", gigKey: item.gigKey, episodeId: item.episodeId,
        platformId: item.applyPlatform, reason: item.blockerReason });
    }
    state.abandon = null;
    try {
      if (ignore) await callTool("update_gig_status", { key: item.gigKey, status: "ignored", reason: move.reason });
    } finally { await refreshStuck(); }
  });
}

function stuckAction(id, item) {
  if (id === "open-gig") return openGig(item.gigKey);
  if (id === "check-status") return act("Checking status", refreshStuck);
  if (id === "work-together" || id === "reopen-tab") {
    return act("Asking the agent", async function () {
      var sent = await openInT3Tab({ kind: "stuck", gigKey: item.gigKey, episodeId: item.episodeId,
        platformId: item.applyPlatform, reason: item.blockerReason });
      if (sent && id === "work-together") {
        if (!state.askedIssues) state.askedIssues = new Set();
        state.askedIssues.add(item.issueId);
      }
    });
  }
  if (id === "abandon") {
    state.abandon = { issueId: item.issueId, reason: item.declineAssessment ? "Assessment not worth it" : "", note: "", ignore: false };
    return render();
  }
  if (id === "undo") return saveWork(item, { state: "stuck", reason: "undo" });
  if (id === "cleared" || id === "not-cleared") return saveWork(item, { state: id === "cleared" ? "owner-cleared" : "reopened" });
}

function abandonStrip(item, extra) {
  var a = state.abandon;
  var reasons = ["Assessment not worth it", "Role closed", "Can't get past sign-in", "Not a fit after all", "Other…"].concat(extra || []);
  return h("div", { class: "card" },
    h("div", { class: "row-actions" }, reasons.map(function (reason) {
      return h("button", { type: "button", class: a.reason === reason ? "btn btn-primary" : "btn", "aria-pressed": String(a.reason === reason),
        onclick: function () { a.reason = reason; render(); } }, reason);
    })),
    h("input", { placeholder: "Optional note", "aria-label": "Note", value: a.note, oninput: function (e) { a.note = e.target.value; } }),
    h("label", null, h("input", { type: "checkbox", checked: a.ignore, onchange: function (e) { a.ignore = e.target.checked; } }), "Also ignore this gig (same reason)"),
    h("button", { class: "btn btn-danger", disabled: !a.reason || !!state.busy, onclick: function () {
      return saveWork(item, { state: "abandoned", reason: a.reason, note: a.note.trim() || undefined }, a.ignore);
    } }, "Abandon"),
    h("button", { class: "btn", onclick: function () { state.abandon = null; render(); } }, "Cancel"));
}

// The overflow control: "All N on Boards" switches to the Boards screen in
// place through the read-only open_board_health (openBoards in boards.js).
var stuckBandOverflow = function (count) {
  return h("button", {
    type: "button", class: "link", "data-action": "open-boards",
    onclick: function () { openBoards(); },
  }, "All " + fmtCount(count) + " on Boards");
};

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
