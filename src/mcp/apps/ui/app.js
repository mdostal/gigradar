// GigRadar MCP Apps view code: the bootstrap (PANT-1557, split in PANT-3092).
// Plain browser JavaScript, inlined into the ui://gigradar/*.html resources by
// src/mcp/apps/html.ts after the ext-apps runtime (globalThis.McpExtApps). No
// build step, no framework, no imports.
//
// This file is not a script on its own: viewSource() in html.ts concatenates
// ui/components/*.js, ui/screens/*.js and then this file, in a fixed order,
// inside one strict-mode function, so the components (h() and the shared
// builders), the screens and the helpers here (state, callTool, banners,
// navigation) share one scope. The SCREENS table below picks the
// screen by `data-app` on <html>.
//
// Security rules for the view code:
// - Gig titles, descriptions and draft text are untrusted (scraped from job
//   sites or LLM output). Every string goes into the DOM through
//   textContent or a form field's value, never innerHTML.
// - Every action calls a gigradar MCP tool through the host
//   (app.callServerTool). Tools that change state are not read-only, so the
//   host (T3 Code) asks the user before each one runs.
// - Nothing here submits an application. "I submitted it" calls
//   mark_draft_submitted, which only records the user's own submission.
// - Links never reach the system browser: openInT3Tab()
//   (ui/components/openInT3Tab.js) sends the agent an ids-only chat message
//   and the agent opens the page in a T3 side tab. No app.openLink, no
//   window.open, no navigating this frame.

var ext = globalThis.McpExtApps;
var root = document.getElementById("root");
if (!ext || !ext.App) {
  root.textContent = "GigRadar: the MCP Apps runtime did not load.";
  return;
}

var app = new ext.App({ name: "gigradar", version: "1.0.0" }, {}, { autoResize: true });
var startScreen = document.documentElement.getAttribute("data-app") || "shortlist";

var STATUSES = ["new", "applied", "interview", "archived", "ignored"];
var TIERS = ["green", "yellow", "red"];

var state = {
  screen: startScreen,
  // Screens visited before the current one, for Back (shortlist -> gig -> draft).
  history: [],
  shortlist: null,
  filters: { view: "today" },
  selected: new Set(),
  gig: null,
  gigTab: "overview",
  draft: null,
  draftEdits: null,
  // The open Ignore reason strip: { keys, bulk, label, chip, note }, or null.
  ignore: null,
  busy: null,
  error: null,
  notice: null,
};

// ---------- DOM helpers ----------

// h() and append() live in ui/components/dom.js, shared with the components.

function button(label, onclick, opts) {
  opts = opts || {};
  return h("button", {
    type: "button",
    class: "btn" + (opts.kind ? " btn-" + opts.kind : ""),
    onclick: onclick,
    disabled: !!state.busy || !!opts.disabled,
    title: opts.title,
    "aria-label": opts.ariaLabel,
  }, label);
}

function select(options, value, onchange, ariaLabel) {
  return h("select", { onchange: function (e) { onchange(e.target.value); }, disabled: !!state.busy, "aria-label": ariaLabel },
    options.map(function (o) {
      var opt = h("option", { value: o.value }, o.label);
      if (o.value === value) opt.selected = true;
      return opt;
    }));
}

function badge(text, kind, title) {
  return h("span", { class: "badge" + (kind ? " badge-" + kind : ""), title: title || null }, text);
}

// Advisory flags on a gig: pay anomaly, the counterparty check and unknown pay. Same
// wording and tone as the dashboard; the server picks the scam badge
// (src/lib/forensics/scam-alert-badge.ts), this only maps its tone.
var SCAM_TONE = { danger: "red", warn: "warn", ok: "green", muted: "muted" };

function advisoryBadges(gig, scamBadge) {
  return [
    gig.compAnomaly ? badge("Pay " + gig.compAnomaly.status, "warn", gig.compAnomaly.reason) : null,
    scamBadge ? badge(scamBadge.label, SCAM_TONE[scamBadge.tone] || "muted", scamBadge.title) : null,
    gig.payUnknown ? badge("Pay unknown", "muted", "The listing posts no pay figure") : null,
    gig.fractionalPitch ? badge("Fractional pitch?", "muted", "Full-time role with unknown pay: a candidate to pitch as fractional. Nothing is sent.") : null,
  ].filter(Boolean);
}

function fmtRate(rate) {
  if (!rate) return "—";
  var unit = { hour: "/hr", month: "/mo", year: "/yr" }[rate.unit] || "";
  var n = function (x) { return "$" + Number(x).toLocaleString(); };
  if (rate.min != null && rate.max != null && rate.min !== rate.max) return n(rate.min) + "–" + n(rate.max) + unit;
  if (rate.min != null) return n(rate.min) + unit;
  if (rate.max != null) return "up to " + n(rate.max) + unit;
  return "—";
}

function fmtDate(iso) {
  if (!iso) return "";
  // A bare YYYY-MM-DD is a calendar date: parse it as local midnight, since
  // new Date() reads it as UTC midnight and shows the day before west of UTC.
  var ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  var d = ymd ? new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3])) : new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function fmtCents(cents) {
  if (cents === undefined || cents === null) return "—";
  return "$" + (Number(cents) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function fmtHours(n) {
  return n === undefined || n === null ? "—" : String(Math.round(Number(n) * 10) / 10);
}

/** "month_to_month" -> "month to month". */
function words(s) {
  return s ? String(s).replace(/_/g, " ") : "—";
}

// A status or severity word and the glyph + badge kind it shows with, so a
// status never relies on color alone (Today and Engagements).
var LEVELS = {
  critical: ["✕", "red"], error: ["✕", "red"], over_cap: ["✕", "red"], fail_closed: ["✕", "red"], overdue: ["✕", "red"],
  warning: ["⚠", "warn"], critical_95: ["⚠", "warn"], warning_75: ["⚠", "warn"], degraded: ["⚠", "warn"],
  info: ["ℹ", "muted"], unconfigured: ["○", "muted"],
  ended: ["○", "muted"], paused: ["○", "muted"], void: ["○", "muted"], superseded: ["○", "muted"], waived: ["○", "muted"],
  active: ["●", "green"], month_to_month: ["●", "green"],
  none: ["✓", "green"], connected: ["✓", "green"], paid: ["✓", "green"], signed: ["✓", "green"], completed: ["✓", "green"],
};

function levelBadge(level, label) {
  var l = LEVELS[level] || ["•", null];
  return badge(l[0] + " " + (label || words(level)), l[1]);
}

// ---------- host calls ----------

function resultText(result) {
  return (result && result.content ? result.content : [])
    .map(function (c) { return c && c.type === "text" ? c.text : ""; })
    .join("\n");
}

// Search profiles (#660): the profile the open_* tool ran for, read from the
// "Search profile: <label> (<id>)" line gigradar adds once an install runs
// more than one search. Every call from this app goes to that profile.
var searchProfile = null;

function searchProfileOf(result) {
  var match = /^Search profile: .* \(([a-z0-9-]+)\)$/m.exec(resultText(result));
  return match ? match[1] : null;
}

/** Calls a gigradar tool through the host. Returns structuredContent, or the parsed JSON text block. */
function callTool(name, args) {
  var sent = Object.assign({}, args || {});
  if (searchProfile && sent.searchProfile === undefined) sent.searchProfile = searchProfile;
  return app.callServerTool({ name: name, arguments: sent }).then(function (result) {
    if (result && result.isError) throw new Error(resultText(result).replace(/^Error:\s*/, "") || name + " failed");
    if (result && result.structuredContent) return result.structuredContent;
    var text = resultText(result);
    try { return JSON.parse(text); } catch (_e) { return text; }
  });
}

/** Runs one action with a busy label; shows the error (e.g. the user declined in T3's consent prompt) instead of throwing. */
function act(label, fn) {
  if (state.busy) return Promise.resolve();
  state.busy = label;
  state.error = null;
  state.notice = null;
  render();
  return Promise.resolve()
    .then(fn)
    .catch(function (e) { state.error = e && e.message ? e.message : String(e); })
    .then(function () { state.busy = null; render(); });
}

/** Tells the agent what the user just did in the app, so the thread stays in sync. Best effort. */
function tellModel(text) {
  try {
    var p = app.updateModelContext({ content: [{ type: "text", text: "GigRadar app: " + text }] });
    if (p && p.catch) p.catch(function () {});
  } catch (_e) { /* host without updateModelContext */ }
}

function copyText(text, textarea) {
  var done = function () { state.notice = "Copied."; render(); };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(textarea, done); });
  } else {
    fallbackCopy(textarea, done);
  }
}

function fallbackCopy(textarea, done) {
  if (!textarea) return;
  textarea.focus();
  textarea.select();
  var ok = false;
  try { ok = document.execCommand("copy"); } catch (_e) { ok = false; }
  if (ok) done();
  else { state.notice = "Select the text and copy it (the host blocked clipboard access)."; render(); }
}

// ---------- navigation and loading ----------

function go(screen) {
  state.history.push(state.screen);
  state.screen = screen;
  state.ignore = null;
  state.error = null;
  state.notice = null;
}

function back() {
  state.screen = state.history.pop() || "shortlist";
  state.ignore = null;
  state.error = null;
  state.notice = null;
  if (state.screen === "shortlist") return act("Refreshing", loadShortlist);
  if (state.screen === "gig-detail" && state.gig) return act("Refreshing", function () { return loadGig(state.gig.gig.key); });
  render();
}

function cleanFilters(f) {
  var out = {};
  Object.keys(f).forEach(function (k) { if (f[k] !== "" && f[k] != null) out[k] = f[k]; });
  return out;
}

function loadShortlist() {
  return callTool("open_shortlist", cleanFilters(state.filters)).then(function (view) {
    state.shortlist = view;
    var keys = new Set(view.rows.map(function (r) { return r.key; }));
    state.selected.forEach(function (k) { if (!keys.has(k)) state.selected.delete(k); });
  });
}

function loadGig(key) {
  var args = { key: key };
  if (state.filters.groupId) args.groupId = state.filters.groupId;
  return callTool("open_gig", args).then(function (view) { state.gig = view; });
}

function loadDraft(key) {
  return callTool("open_draft", { key: key }).then(function (view) { setDraft(view); });
}

function setDraft(view) {
  state.draft = view;
  state.draftEdits = view && view.draft && view.draft.status === "draft"
    ? { coverText: view.draft.content.coverText || "", answers: Object.assign({}, view.draft.content.answers || {}) }
    : null;
}

function openGig(key) {
  go("gig-detail");
  state.gigTab = "overview";
  return act("Opening gig", function () { return loadGig(key); });
}

function openDraft(key) {
  go("draft-review");
  return act("Opening draft", function () { return loadDraft(key); });
}

// ---------- actions shared by several screens ----------

function setStatus(key, status, reload) {
  return act("Saving status", function () {
    return callTool("update_gig_status", { key: key, status: status }).then(function () {
      tellModel("the user set gig " + key + " to " + status + ".");
      return reload();
    });
  });
}

// Ignoring a gig needs a reason (PANT-3100): every Ignore opens this inline
// strip instead of calling the tool directly. Not a modal: a modal fights the
// iframe's autoResize. The reason sent is the chip text, plus ": " and the
// note when given; a bulk ignore sends the same reason for every key.

/** Opens the Ignore strip for one gig (`keys` = [key]) or, with `bulk`, for the current selection. */
function openIgnore(keys, label, bulk) {
  state.ignore = { keys: keys, bulk: !!bulk, label: label, chip: null, note: "" };
  render();
}

function ignoreReason(ig) {
  var note = ig.note.trim();
  return ig.chip + (note ? ": " + note : "");
}

function submitIgnore(reload) {
  var ig = state.ignore;
  if (!ig || !ig.chip) return;
  var keys = ig.bulk ? Array.from(state.selected) : ig.keys;
  if (!keys.length) return;
  var reason = ignoreReason(ig);
  return act("Ignoring", function () {
    var call = ig.bulk
      ? callTool("bulk_update_gig_status", { keys: keys, status: "ignored", reason: reason })
      : callTool("update_gig_status", { key: keys[0], status: "ignored", reason: reason });
    return call.then(function (r) {
      state.ignore = null;
      if (ig.bulk) {
        state.selected.clear();
        if (r && r.errors && r.errors.length) state.error = r.errors.length + " gig(s) failed: " + r.errors[0].message;
      }
      tellModel("the user ignored " + (ig.bulk ? keys.length + " gig(s)" : "gig " + keys[0]) + " (reason: " + reason + ").");
      return reload();
    });
  });
}

/** The inline reason strip: chips, an optional note, Ignore (disabled until a chip is chosen) and Cancel. */
function ignoreStrip(reasons, reload) {
  var ig = state.ignore;
  if (!ig) return null;
  var label = ig.bulk ? state.selected.size + " selected gig(s)" : ig.label;
  var ready = !!ig.chip;
  return h("div", { class: "ignore-strip", role: "group", "aria-label": "Reason for ignoring " + label },
    h("p", { class: "small" }, "Why ignore " + label + "?"),
    h("div", { class: "chips" }, (reasons || []).map(function (text) {
      var on = ig.chip === text;
      return h("button", {
        type: "button", class: "chip" + (on ? " active" : ""), "aria-pressed": on ? "true" : "false",
        disabled: !!state.busy, onclick: function () { ig.chip = text; render(); },
      }, text);
    })),
    h("input", {
      type: "text", class: "ignore-note", placeholder: "Note (optional)", "aria-label": "Note (optional)",
      maxlength: "1800", value: ig.note, disabled: !!state.busy,
      oninput: function (e) { ig.note = e.target.value; },
      onkeydown: function (e) { if (e.key === "Enter" && ig.chip) submitIgnore(reload); },
    }),
    h("div", { class: "row-actions" },
      button("Ignore", function () { submitIgnore(reload); }, {
        kind: "primary", disabled: !ready,
        ariaLabel: ready ? "Ignore with reason: " + ignoreReason(ig) : "Ignore (choose a reason first)",
        title: ready ? null : "Choose a reason first",
      }),
      button("Cancel", function () { state.ignore = null; render(); }, { kind: "ghost" })));
}

/** A status <select> whose "ignored" choice opens the reason strip instead of saving. */
function statusSelect(key, label, status, reload) {
  return select(STATUSES.map(function (s) { return { value: s, label: s }; }), status, function (s) {
    if (s === "ignored") openIgnore([key], label, false);
    else setStatus(key, s, reload);
  }, "Status");
}

function confirmBucket(key, bucket, groupId, reload) {
  var args = { key: key, bucket: bucket === "" ? null : bucket };
  if (groupId) args.groupId = groupId;
  return act("Confirming rank bucket", function () {
    return callTool("confirm_rank_bucket", args).then(function () {
      tellModel("the user confirmed rank bucket " + (args.bucket || "(none)") + " for gig " + key + ".");
      return reload();
    });
  });
}

function bucketSelect(key, assignment, labels, groupId, reload) {
  if (!labels || !labels.length) return h("span", { class: "muted" }, assignment && assignment.bucket ? assignment.bucket : "—");
  var current = assignment && assignment.bucket ? assignment.bucket : "";
  var opts = [{ value: "", label: "—" }].concat(labels.map(function (l) { return { value: l, label: l }; }));
  return h("span", { class: "bucket" },
    select(opts, current, function (v) { confirmBucket(key, v, groupId, reload); }, "Rank bucket"),
    assignment && assignment.confirmed
      ? h("span", { class: "ok", title: "Confirmed" }, MARK.check)
      : assignment && assignment.bucket
        ? button("Confirm", function () { confirmBucket(key, current, groupId, reload); }, { kind: "ghost", title: "Confirm the suggested bucket" })
        : null);
}

function generateDraft(key) {
  return act("Writing a draft (LLM)", function () {
    return callTool("generate_draft", { key: key }).then(function () {
      tellModel("the user generated a draft for gig " + key + ".");
      if (state.screen !== "draft-review") go("draft-review");
      return loadDraft(key);
    });
  });
}

// ---------- screens ----------

// One entry per `data-app` key (APP_URIS in src/mcp/apps/register.ts); the
// screen functions live in ui/screens/*.js. render(payload, state) takes the
// app's open_* tool result into state; view() builds the screen from state.
// state.screen always holds one of these keys. A key without an entry shows
// the banner error, never another screen's view.
var SCREENS = {
  shortlist: {
    render: function (payload, s) {
      s.shortlist = payload;
      s.filters = Object.assign({ view: payload.view }, payload.filters || {});
    },
    view: function () { return renderShortlist(); },
  },
  "gig-detail": {
    render: function (payload, s) { s.gig = payload; },
    view: function () { return renderGig(); },
  },
  "draft-review": {
    render: function (payload) { setDraft(payload); },
    view: function () { return renderDraft(); },
  },
  "weekly-review": {
    render: function (payload, s) { s.weeklyReview = payload; },
    view: function () { return renderWeeklyReview(); },
  },
  "now-today": {
    render: function (payload, s) { s.today = payload; },
    view: function () { return renderToday(); },
  },
  engagements: {
    render: function (payload, s) { s.engagements = payload; },
    view: function () { return renderEngagements(); },
  },
  "daily-report": {
    render: function (payload, s) { s.report = payload; },
    view: function () { return renderDailyReport(); },
  },
  boards: {
    render: function (payload, s) { s.boards = payload; s.boardsAll = false; },
    view: function () { return renderBoards(); },
  },
};

function screenFor(key) {
  return Object.prototype.hasOwnProperty.call(SCREENS, key) ? SCREENS[key] : null;
}

function unavailable() {
  return h("div", { class: "banner banner-error", role: "alert" }, "This view isn't available in this version.");
}

// ---------- render ----------

function render() {
  var entry = screenFor(state.screen);
  var screen = entry ? entry.view() : unavailable();

  var bar = state.history.length
    ? h("nav", { class: "nav" }, button("← Back", back, { kind: "ghost" }))
    : null;
  var status = state.busy
    ? h("div", { class: "banner banner-busy", role: "status" }, state.busy + "…")
    : state.error
      ? h("div", { class: "banner banner-error", role: "alert" }, state.error, " ", h("button", { type: "button", class: "link", onclick: function () { state.error = null; render(); } }, "Dismiss"))
      : state.notice
        ? h("div", { class: "banner banner-ok", role: "status" }, state.notice)
        : null;

  // Keep the scroll position and the focused field across re-renders.
  var scrollY = window.scrollY;
  root.replaceChildren(bar || document.createTextNode(""), status || document.createTextNode(""), screen);
  try { window.scrollTo(0, scrollY); } catch (_e) { /* host without scrollTo */ }
}

// ---------- host wiring ----------

function applyHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme && ext.applyDocumentTheme) ext.applyDocumentTheme(ctx.theme);
  if (ctx.styles && ctx.styles.variables && ext.applyHostStyleVariables) ext.applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles && ctx.styles.css && ctx.styles.css.fonts && ext.applyHostFonts) ext.applyHostFonts(ctx.styles.css.fonts);
  if (ctx.safeAreaInsets) {
    var s = ctx.safeAreaInsets;
    document.body.style.padding = Math.max(12, s.top) + "px " + Math.max(12, s.right) + "px " + Math.max(12, s.bottom) + "px " + Math.max(12, s.left) + "px";
  }
  if (ctx.platform) document.documentElement.setAttribute("data-platform", ctx.platform);
}

// The open_* tool's own result: the data this app was rendered for.
app.ontoolresult = function (result) {
  searchProfile = searchProfileOf(result);
  if (result.isError) {
    state.error = resultText(result).replace(/^Error:\s*/, "");
    render();
    return;
  }
  var data = result.structuredContent;
  if (!data) return;
  state.screen = startScreen;
  var entry = screenFor(startScreen);
  if (entry) entry.render(data, state);
  render();
};

app.ontoolcancelled = function () {
  state.error = "The tool call was cancelled.";
  render();
};

app.onhostcontextchanged = function (ctx) { applyHostContext(ctx); };

app.onteardown = function () { return {}; };

render();

app.connect().then(function () {
  applyHostContext(app.getHostContext());
}).catch(function (e) {
  state.error = "Couldn't connect to the host: " + (e && e.message ? e.message : e);
  render();
});
