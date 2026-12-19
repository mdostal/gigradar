// GigRadar MCP Apps view code: the bootstrap (PANT-1557, split in PANT-3092).
// Plain browser JavaScript, inlined into the ui://gigradar/*.html resources by
// src/mcp/apps/html.ts after the ext-apps runtime (globalThis.McpExtApps). No
// build step, no framework, no imports.
//
// This file is not a script on its own: viewSource() in html.ts concatenates
// ui/screens/*.js and then this file, in a fixed order, inside one strict-mode
// function, so the screens and the shared helpers here (state, h(), callTool,
// banners, navigation) share one scope. The SCREENS table below picks the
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
// - Job links open through app.openLink (outside the app), never by
//   navigating this frame.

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
  busy: null,
  error: null,
  notice: null,
};

// ---------- DOM helpers ----------

/** h("div", { class: "x", onclick: fn }, "text", child) — strings become text nodes, never HTML. */
function h(tag, attrs) {
  var el = document.createElement(tag);
  if (attrs) {
    Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === undefined || v === null || v === false) return;
      if (k.slice(0, 2) === "on" && typeof v === "function") el.addEventListener(k.slice(2), v);
      else if (k === "class") el.className = v;
      else if (k === "value") el.value = v;
      else if (k === "checked") el.checked = !!v;
      else if (k === "disabled") el.disabled = !!v;
      else el.setAttribute(k, v === true ? "" : String(v));
    });
  }
  for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
  return el;
}

function append(el, child) {
  if (child === undefined || child === null || child === false) return;
  if (Array.isArray(child)) child.forEach(function (c) { append(el, c); });
  else if (child instanceof Node) el.appendChild(child);
  else el.appendChild(document.createTextNode(String(child)));
}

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

function badge(text, kind) {
  return h("span", { class: "badge" + (kind ? " badge-" + kind : "") }, text);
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
  var d = new Date(iso);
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

/** Calls a gigradar tool through the host. Returns structuredContent, or the parsed JSON text block. */
function callTool(name, args) {
  return app.callServerTool({ name: name, arguments: args || {} }).then(function (result) {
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

function openExternal(url) {
  if (!url) return;
  app.openLink({ url: url }).catch(function (e) {
    state.error = "Couldn't open the link: " + (e && e.message ? e.message : e);
    render();
  });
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
  state.error = null;
  state.notice = null;
}

function back() {
  state.screen = state.history.pop() || "shortlist";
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
      ? h("span", { class: "ok", title: "Confirmed" }, "✓")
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
