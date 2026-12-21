// GigRadar MCP Apps: the Boards screen (PANT-3107, UI spec §1e and §3).
// Renders the open_board_health payload, in order: the red stuck band, the
// three oldest stuck applications as full cards, "+N more" that expands the
// rest in place, Closed today (one-line terminal cards), then one light per
// board with its fix and the seven-day platform chart.
// Boards owns the full stuck cards; Today keeps the compact band and links
// here through "All N on Boards". Both share stuckAction() from today.js.
// Every glyph, status word, count and color comes from STATUS and the shared
// components (stuckCard, lightsTable, fmtCount); nothing is formatted here.
// Fixes: Open in T3 tab asks the agent, ids only, through openInT3Tab();
// Retry source calls the existing retry_source tool (not read-only, so T3
// asks first) and then re-reads the board through open_board_health.
// Concatenated by src/mcp/apps/html.ts (viewSource()) into one function scope
// with ui/app.js. Plain browser JavaScript, no imports. Untrusted text goes
// into the DOM through textContent only.

var BOARDS_STUCK_CARDS = 3;

var BOARDS_FIX = {
  "open-in-t3-tab": { label: "Open in T3 tab", actionId: "open-in-t3-tab" },
  "retry-source": { label: "Retry source", actionId: "retry-source" },
};

/** Switches to Boards in place (from Today's overflow control) through the read-only open_board_health. */
function openBoards() {
  go("boards");
  state.boards = null;
  state.boardsAll = false;
  return act("Opening Boards", loadBoards);
}

function loadBoards(groupBy) {
  var v = state.boards;
  var args = v && v.chart ? { day: v.day, groupBy: groupBy || v.chart.groupBy } : {};
  return callTool("open_board_health", args).then(function (view) { state.boards = view; });
}

function renderBoards() {
  var v = state.boards;
  if (!v) return h("p", { class: "muted" }, "Loading Boards…");
  var stuck = v.stuck || [];
  var count = v.stuckCount != null ? v.stuckCount : stuck.length;
  return h("div", null,
    h("header", { class: "screen-head" },
      h("h1", null, "Boards"),
      h("p", { class: "muted small" }, "Updated " + fmtDate(v.generatedAt) + (v.day ? " · day " + v.day : ""))),
    boardsStuck(stuck, count),
    boardsClosedToday(v.closedToday || []),
    h("section", { class: "section", "aria-label": "Board lights" },
      h("h2", null, "Board lights"),
      lightsTable({ boards: (v.boards || []).map(boardsLightModel) }, { mode: "live", onAction: boardsFixAction, busy: !!state.busy }),
      (v.warnings || []).length ? h("ul", { class: "muted small" }, v.warnings.map(function (w) { return h("li", null, w); })) : null),
    v.chart ? platformLevelChart(v.chart, { label: "Applications by platform, last 7 days", onGroup: loadBoards }) : null);
}

/** The red band, the oldest cards in full, then "+N more" that shows the rest in place. Null with nothing stuck. */
function boardsStuck(items, count) {
  if (!items.length) return null;
  var all = !!state.boardsAll;
  var shown = all ? items : items.slice(0, BOARDS_STUCK_CARDS);
  var rest = items.length - shown.length;
  return h("section", { class: "section stuck-band", "aria-label": "Stuck applications" },
    h("h2", { class: "stuck-band-head" }, h("span", { "data-metric": "stuck-open" }, fmtCount(count)), (count === 1 ? " application stuck." : " applications stuck.") + " Each one needs you."),
    h("div", { class: "boards-stuck" }, shown.map(function (item) { return stuckCard(item, boardsCardOpts(item)); })),
    rest > 0
      ? h("button", {
          type: "button", class: "link", "data-action": "boards-more",
          onclick: function () { state.boardsAll = true; render(); },
        }, "+" + fmtCount(rest) + " more")
      : null);
}

function boardsClosedToday(items) {
  if (!items.length) return null;
  return h("section", { class: "section", "aria-label": "Closed today" },
    h("h2", null, "Closed today"),
    items.map(function (item) { return stuckCard(item, boardsCardOpts(item)); }));
}

/**
 * A card's buttons. With a stuck_work state (`item.work`) the card shows its
 * state's actions; without one it shows Open gig only, and none when the gig
 * is gone. The handlers are Today's (stuckAction).
 */
function boardsCardOpts(item) {
  var opts = { density: "card", onAction: stuckAction, busy: !!state.busy };
  if (!item.work) {
    opts.primary = item.gigFound === false ? null : "open-gig";
    opts.secondary = [];
  }
  return opts;
}

/** A BoardHealth row as the lightsTable board model. */
function boardsLightModel(b) {
  return {
    id: b.platformId,
    platformId: b.platformId,
    sourceIds: b.sourceIds || [],
    label: b.label,
    light: b.light,
    cause: b.cause,
    crawl: b.light === "no-data" ? "— unknown" : fmtCount(b.crawled),
    crawled: b.light === "no-data" ? null : b.evidence != null,
    fullyWorked: b.light === "no-data" ? null : b.fullyWorked,
    applied: { n: b.applied, known: b.light !== "no-data" && b.applied != null },
    openFit: { n: b.openCoverage, known: b.light !== "no-data" && b.openCoverage != null },
    fix: b.fix ? BOARDS_FIX[b.fix] || null : null,
  };
}

function boardsFixAction(actionId, board) {
  if (actionId === "open-in-t3-tab") return openInT3Tab({ kind: "board", platformId: board.platformId });
  if (actionId === "retry-source") {
    return act("Retrying " + board.label, function () {
      return board.sourceIds.reduce(function (p, sourceId) {
        return p.then(function () { return callTool("retry_source", { sourceId: sourceId }); });
      }, Promise.resolve()).then(function () {
        tellModel("retried the " + board.platformId + " board's sources from Boards.");
        return loadBoards();
      });
    });
  }
}
