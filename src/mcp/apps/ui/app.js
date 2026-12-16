// GigRadar MCP Apps view code (PANT-1557). Plain browser JavaScript, inlined
// into the ui://gigradar/*.html resources by src/mcp/apps/html.ts after the
// ext-apps runtime (globalThis.McpExtApps). No build step, no framework.
//
// Security rules for this file:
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
(function () {
  "use strict";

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
    if (state.screen === "gig" && state.gig) return act("Refreshing", function () { return loadGig(state.gig.gig.key); });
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
    go("gig");
    state.gigTab = "overview";
    return act("Opening gig", function () { return loadGig(key); });
  }

  function openDraft(key) {
    go("draft");
    return act("Opening draft", function () { return loadDraft(key); });
  }

  // ---------- shortlist ----------

  function setFilter(name, value) {
    state.filters[name] = value;
    return act("Filtering", loadShortlist);
  }

  function sweep() {
    return act("Sweeping all enabled sources (this can take a few minutes)", function () {
      return callTool("run_scan").then(function (summary) {
        tellModel("the user ran a sweep from the shortlist.");
        state.notice = sweepNotice(summary);
        return loadShortlist();
      });
    });
  }

  function sweepNotice(summary) {
    if (!summary || typeof summary !== "object") return "Sweep finished.";
    var msg = "Sweep finished: " + (summary.newCount || 0) + " new, " + (summary.passedCount || 0) + " passed the gate.";
    var errs = Array.isArray(summary.errors) ? summary.errors : [];
    if (errs.length) msg += " " + errs.length + " source(s) failed: " + errs.map(function (e) { return e.sourceId; }).join(", ") + ".";
    return msg;
  }

  function bulkStatus(status, label) {
    var keys = Array.from(state.selected);
    if (!keys.length) return;
    return act(label, function () {
      return callTool("bulk_update_gig_status", { keys: keys, status: status }).then(function (r) {
        state.selected.clear();
        tellModel("the user set " + keys.length + " gig(s) to " + status + ".");
        if (r && r.errors && r.errors.length) state.error = r.errors.length + " gig(s) failed: " + r.errors[0].message;
        return loadShortlist();
      });
    });
  }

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

  function renderShortlist() {
    var v = state.shortlist;
    if (!v) return h("p", { class: "muted" }, "Loading shortlist…");
    var g = v.glance;
    var reload = loadShortlist;

    var header = h("header", { class: "glance" },
      h("div", { class: "glance-top" },
        h("h1", null, "GigRadar"),
        button("Sweep now", sweep, { kind: "primary", title: "Scan every enabled source (asks for approval)" })),
      h("div", { class: "tiles" },
        tile("Green", g.tierCounts.green, "green", function () { setFilter("tier", "green"); }),
        tile("Yellow", g.tierCounts.yellow, "yellow", function () { setFilter("tier", "yellow"); }),
        tile("Red", g.tierCounts.red, "red", function () { setFilter("tier", "red"); }),
        tile("New", g.newCount, null, function () { setFilter("status", "new"); }),
        tile("Open issues", g.openIssues, g.openIssues ? "warn" : null, null)),
      h("p", { class: "muted small" }, g.lastScanLabel + " · " + g.sourcesLabel + " · " + g.profileLabel));

    var f = state.filters;
    var controls = h("div", { class: "controls" },
      h("div", { class: "seg", role: "group", "aria-label": "View" },
        segButton("Today", f.view !== "all", function () { setFilter("view", "today"); }),
        segButton("All", f.view === "all", function () { setFilter("view", "all"); })),
      v.groups.length > 1
        ? select([{ value: "", label: "All groups" }].concat(v.groups.map(function (x) { return { value: x.id, label: x.label }; })), f.groupId || "", function (x) { setFilter("groupId", x); }, "Group")
        : null,
      select([{ value: "", label: "Any tier" }].concat(TIERS.map(function (t) { return { value: t, label: t }; })), f.tier || "", function (x) { setFilter("tier", x); }, "Tier"),
      select([{ value: "", label: "Any status" }].concat(STATUSES.map(function (s) { return { value: s, label: s }; })), f.status || "", function (x) { setFilter("status", x); }, "Status"),
      v.rankBuckets.length
        ? select([{ value: "", label: "Any bucket" }].concat(v.rankBuckets.map(function (b) { return { value: b, label: b }; })), f.rankBucket || "", function (x) { setFilter("rankBucket", x); }, "Rank bucket")
        : null,
      h("input", {
        type: "search", placeholder: "Search title or company", value: f.search || "", "aria-label": "Search",
        onkeydown: function (e) { if (e.key === "Enter") setFilter("search", e.target.value.trim()); },
        onchange: function (e) { if ((f.search || "") !== e.target.value.trim()) setFilter("search", e.target.value.trim()); },
      }),
      hasFilters() ? button("Clear", function () { state.filters = { view: f.view }; act("Filtering", loadShortlist); }, { kind: "ghost" }) : null);

    var n = state.selected.size;
    var bulk = n
      ? h("div", { class: "bulk" },
          h("span", null, n + " selected"),
          button("Applied elsewhere", function () { bulkStatus("applied", "Marking applied"); }, { title: "Set the selected gigs to applied" }),
          button("Ignore", function () { bulkStatus("ignored", "Ignoring"); }, { kind: "ghost" }),
          button("Clear selection", function () { state.selected.clear(); render(); }, { kind: "ghost" }))
      : null;

    var allChecked = v.rows.length > 0 && v.rows.every(function (r) { return state.selected.has(r.key); });
    var table = v.rows.length
      ? h("table", { class: "gigs" },
          h("thead", null, h("tr", null,
            h("th", { class: "c-check" }, h("input", { type: "checkbox", checked: allChecked, "aria-label": "Select all", onchange: function (e) {
              v.rows.forEach(function (r) { if (e.target.checked) state.selected.add(r.key); else state.selected.delete(r.key); });
              render();
            } })),
            h("th", null, "Gig"), h("th", null, "Tier"), h("th", null, "Rate"), h("th", null, "Rank bucket"), h("th", null, "Status"), h("th", null, "Draft"))),
          h("tbody", null, v.rows.map(function (r) { return shortlistRow(r, v, reload); })))
      : h("p", { class: "empty" }, hasFilters() ? "No gigs match these filters." : "No gigs yet. Run a sweep.");

    return h("div", null, header, controls, bulk, table,
      v.truncatedFrom ? h("p", { class: "muted small" }, "Showing the first " + v.rows.length + " of " + v.truncatedFrom + ". Narrow the filters to see the rest.") : null);
  }

  function hasFilters() {
    var f = state.filters;
    return !!(f.tier || f.status || f.search || f.rankBucket || f.groupId);
  }

  function tile(label, count, kind, onclick) {
    var content = [h("span", { class: "tile-n" }, String(count)), h("span", { class: "tile-l" }, label)];
    return onclick
      ? h("button", { type: "button", class: "tile" + (kind ? " tile-" + kind : ""), onclick: onclick, disabled: !!state.busy, title: "Filter to " + label.toLowerCase() }, content)
      : h("div", { class: "tile" + (kind ? " tile-" + kind : "") }, content);
  }

  function segButton(label, active, onclick) {
    return h("button", { type: "button", class: "seg-btn" + (active ? " active" : ""), "aria-pressed": active ? "true" : "false", onclick: onclick, disabled: !!state.busy }, label);
  }

  // gigradar's score, then the board's own score beside it, labelled with
  // the board (PANT-1961). Display only; the gate never reads the board's.
  function scoreParts(r) {
    return [
      typeof r.matchScore === "number" ? "score " + r.matchScore.toFixed(2) : null,
      typeof r.boardMatchScore === "number" ? (r.boardMatchSource || r.sourceId) + " " + Math.round(r.boardMatchScore) + "%" : null,
    ];
  }

  function shortlistRow(r, v, reload) {
    var groupId = state.filters.groupId || undefined;
    return h("tr", { class: r.pick ? "pick" : null },
      h("td", { class: "c-check" }, h("input", { type: "checkbox", checked: state.selected.has(r.key), "aria-label": "Select " + r.title, onchange: function (e) {
        if (e.target.checked) state.selected.add(r.key); else state.selected.delete(r.key);
        render();
      } })),
      h("td", { class: "c-gig" },
        h("button", { type: "button", class: "link", onclick: function () { openGig(r.key); }, disabled: !!state.busy }, r.title),
        h("div", { class: "muted small" },
          r.pick ? badge("Top pick", "pick") : null,
          [r.company, r.sourceId, "seen " + fmtDate(r.firstSeen)].concat(scoreParts(r)).filter(Boolean).join(" · "))),
      h("td", { "data-label": "Tier" }, r.tier ? badge(r.tier, r.tier) : badge("untiered"), " ", badge(r.band, r.band === "in-band" ? null : "muted")),
      h("td", { "data-label": "Rate" }, fmtRate(r.rate), r.compAnomaly ? badge("⚠ " + r.compAnomaly.status, "warn") : null, r.weeklyHours ? h("div", { class: "muted small" }, r.weeklyHours + " h/wk") : null),
      h("td", { "data-label": "Bucket" }, bucketSelect(r.key, r.rankBucket, v.rankBuckets, groupId, reload)),
      h("td", { "data-label": "Status" }, select(STATUSES.map(function (s) { return { value: s, label: s }; }), r.status, function (s) { setStatus(r.key, s, reload); }, "Status")),
      h("td", { "data-label": "Draft" }, r.draftStatus
        ? h("button", { type: "button", class: "link", onclick: function () { openDraft(r.key); }, disabled: !!state.busy }, r.draftStatus)
        : h("span", { class: "muted" }, "—")));
  }

  // ---------- gig detail ----------

  var OUTCOME_ICON = { pass: "✓", fail: "✗", skipped: "–", info: "i" };

  function renderGig() {
    var v = state.gig;
    if (!v) return h("p", { class: "muted" }, "Loading gig…");
    var gig = v.gig;
    var reload = function () { return loadGig(gig.key); };

    var head = h("header", { class: "detail-head" },
      h("h1", null, gig.title),
      h("p", { class: "muted" }, [gig.company, gig.sourceId, "first seen " + fmtDate(gig.firstSeen)].filter(Boolean).join(" · ")),
      h("div", { class: "badges" },
        v.tier ? badge(v.tier, v.tier) : badge("untiered"),
        badge(v.band, v.band === "in-band" ? null : "muted"),
        badge(fmtRate(gig.rate)),
        gig.compAnomaly ? badge("⚠ " + gig.compAnomaly.status, "warn") : null,
        gig.weeklyHours ? badge(gig.weeklyHours + " h/wk") : null,
        gig.remote === true ? badge("remote") : gig.remote === false ? badge("on-site") : null,
        gig.unavailableSince ? badge("delisted " + fmtDate(gig.unavailableSince), "warn") : null),
      h("div", { class: "row-actions" },
        h("label", { class: "inline" }, "Status ", select(STATUSES.map(function (s) { return { value: s, label: s }; }), gig.status, function (s) { setStatus(gig.key, s, reload); }, "Status")),
        v.rankBuckets.length ? h("label", { class: "inline" }, "Rank bucket ", bucketSelect(gig.key, v.rankBucket, v.rankBuckets, v.rankGroupId, reload)) : null,
        button("Open job page ↗", function () { openExternal(gig.url); }, { kind: "ghost" }),
        v.draftStatus
          ? button("Review draft (" + v.draftStatus + ")", function () { openDraft(gig.key); }, { kind: "primary" })
          : button("Generate draft", function () { generateDraft(gig.key); }, { kind: "primary", disabled: v.tier === "red", title: v.tier === "red" ? "Red-tier gigs aren't drafted" : "Write an application draft (LLM; asks for approval)" })));

    var tabs = h("div", { class: "tabs", role: "tablist" },
      tabButton("overview", "Gate and description"),
      tabButton("prep", "Prep packet" + (v.prep ? "" : " (none)")));

    return h("div", null, head, tabs, state.gigTab === "prep" ? renderPrep(v) : renderOverview(v));
  }

  function tabButton(id, label) {
    var active = state.gigTab === id;
    return h("button", { type: "button", role: "tab", "aria-selected": active ? "true" : "false", class: "tab" + (active ? " active" : ""), onclick: function () { state.gigTab = id; render(); } }, label);
  }

  function renderOverview(v) {
    var gate = v.gate;
    var gateSection = gate
      ? h("section", { class: "card" },
          h("h2", null, gate.pass ? "Passes the gate" : "Rejected by the gate", h("span", { class: "muted small" }, " · " + gate.groupLabel)),
          h("ul", { class: "rules" }, gate.rules.map(function (rule) {
            return h("li", { class: "rule rule-" + rule.outcome },
              h("span", { class: "rule-icon", "aria-label": rule.outcome }, OUTCOME_ICON[rule.outcome] || "·"),
              h("div", null,
                h("div", { class: "rule-label" }, rule.label, rule.blocking && rule.outcome === "fail" ? badge("blocking", "red") : null),
                h("div", { class: "rule-reason" }, rule.reason)));
          })))
      : h("section", { class: "card" }, h("h2", null, "Gate"), h("p", { class: "muted" }, "No gate verdict yet: finish setup (profile and a group's needs) first."));
    var desc = h("section", { class: "card" },
      h("h2", null, "Job description"),
      v.gig.description ? h("div", { class: "jd" }, v.gig.description) : h("p", { class: "muted" }, "The source gave no description. Open the job page."));
    return h("div", null, gateSection, desc);
  }

  function renderPrep(v) {
    var p = v.prep;
    if (!p) {
      return h("section", { class: "card" },
        h("p", { class: "muted" }, "No prep packet for this gig yet."),
        button("Generate prep packet", function () { generatePrep(v.gig.key); }, { kind: "primary", title: "LLM call; asks for approval" }));
    }
    var c = p.content || {};
    var list = function (title, items) {
      return items && items.length ? h("div", null, h("h3", null, title), h("ul", null, items.map(function (x) { return h("li", null, x); }))) : null;
    };
    return h("section", { class: "card" },
      h("h2", null, "Prep packet", h("span", { class: "muted small" }, " · generated " + fmtDate(p.generatedAt))),
      typeof c.score === "number" ? h("p", null, h("strong", null, "Fit score: " + c.score)) : null,
      c.recommendation ? h("p", null, c.recommendation) : null,
      c.rationale ? h("p", { class: "muted" }, c.rationale) : null,
      list("Top strengths", c.topStrengths),
      list("Key gaps", c.keyGaps),
      list("Likely questions", c.predictedQuestions),
      list("Stories to tell", c.starlaStories),
      button("Regenerate", function () { generatePrep(v.gig.key); }, { kind: "ghost" }));
  }

  function generateDraft(key) {
    return act("Writing a draft (LLM)", function () {
      return callTool("generate_draft", { key: key }).then(function () {
        tellModel("the user generated a draft for gig " + key + ".");
        if (state.screen !== "draft") go("draft");
        return loadDraft(key);
      });
    });
  }

  function generatePrep(key) {
    return act("Writing a prep packet (LLM)", function () {
      return callTool("generate_prep_packet", { key: key }).then(function () {
        tellModel("the user generated a prep packet for gig " + key + ".");
        state.gigTab = "prep";
        return loadGig(key);
      });
    });
  }

  // ---------- draft review ----------

  function draftDirty() {
    var v = state.draft;
    if (!v || !v.draft || !state.draftEdits) return false;
    var c = v.draft.content;
    if ((c.coverText || "") !== state.draftEdits.coverText) return true;
    var a = c.answers || {};
    return Object.keys(state.draftEdits.answers).some(function (k) { return (a[k] || "") !== state.draftEdits.answers[k]; });
  }

  function saveEdits() {
    var key = state.draft.gigKey;
    return callTool("update_draft_content", { key: key, coverText: state.draftEdits.coverText, answers: state.draftEdits.answers }).then(function (saved) {
      if (saved.content && saved.content.sanitizedChanges) {
        return loadDraft(key).then(function () { throw new Error("Text normalized. Review the saved wording before approval."); });
      }
      tellModel("the user edited the draft for gig " + key + ".");
    });
  }

  function review(status) {
    var key = state.draft.gigKey;
    var dirty = draftDirty();
    return act(status === "approved" ? "Approving" : "Rejecting", function () {
      return (dirty ? saveEdits() : Promise.resolve())
        .then(function () { return callTool("set_draft_status", { key: key, status: status }); })
        .then(function (view) {
          var sent = view && view.submit ? view.submit.status : null;
          var note = status !== "approved" ? "."
            : sent === "submitted" ? " and it was submitted under the on-approval submit policy."
            : sent === "failed" ? " but submitting it failed: " + view.submit.error
            : sent === "not-submitted" ? " but it was not submitted: " + (view.submit.reasons || []).join("; ")
            : " (nothing was submitted).";
          tellModel("the user " + status + " the draft for gig " + key + note);
          return loadDraft(key);
        });
    });
  }

  function markSubmitted() {
    var key = state.draft.gigKey;
    return act("Recording your submission", function () {
      return callTool("mark_draft_submitted", { key: key }).then(function () {
        tellModel("the user says they submitted the application for gig " + key + " themselves; recorded as submitted.");
        return loadDraft(key);
      });
    });
  }

  function renderDraft() {
    var v = state.draft;
    if (!v) return h("p", { class: "muted" }, "Loading draft…");
    var d = v.draft;
    if (!d) {
      return h("section", { class: "card" },
        h("h1", null, "No draft yet"),
        h("p", { class: "muted" }, "This gig has no application draft."),
        button("Generate draft", function () { generateDraft(v.gigKey); }, { kind: "primary", title: "LLM call; asks for approval" }));
    }
    var gig = d.gig || {};
    var statusKind = { draft: null, approved: "green", rejected: "red", submitted: "pick", submitting: "warn", failed: "red" }[d.status];

    var head = h("header", { class: "detail-head" },
      h("h1", null, gig.title || v.gigKey),
      h("p", { class: "muted" }, [gig.company, gig.sourceId, "drafted " + fmtDate(d.generatedAt)].filter(Boolean).join(" · ")),
      d.content.warnings ? h("p", { class: "warn" }, d.content.warnings.join(", ")) : null,
      d.content.sanitizedChanges ? h("p", { class: "muted" }, "Text normalized for delivery. Review the saved wording.") : null,
      h("div", { class: "badges" }, badge(d.status, statusKind), d.content.applicationShape ? badge(d.content.applicationShape) : null),
      h("div", { class: "row-actions" },
        gig.url ? button("Open job page ↗", function () { openExternal(gig.url); }, { kind: "ghost" }) : null,
        state.history.indexOf("gig") === -1 && state.screen === "draft" ? button("Open gig", function () { openGig(v.gigKey); }, { kind: "ghost" }) : null));

    var body;
    if (d.status === "draft" && state.draftEdits) {
      var e = state.draftEdits;
      body = h("section", { class: "card" },
        h("label", { class: "field" }, h("span", null, "Cover text"),
          h("textarea", { rows: "12", value: e.coverText, oninput: function (ev) { e.coverText = ev.target.value; updateDirty(); } })),
        Object.keys(e.answers).map(function (q) {
          return h("label", { class: "field" }, h("span", null, q),
            h("textarea", { rows: "4", value: e.answers[q], oninput: function (ev) { e.answers[q] = ev.target.value; updateDirty(); } }));
        }),
        h("div", { class: "row-actions" },
          h("button", { type: "button", id: "save-edits", class: "btn", disabled: !!state.busy || (!draftDirty() && !d.content.warnings), onclick: function () { act("Saving edits", function () { return saveEdits().then(function () { return loadDraft(v.gigKey); }); }); } }, "Save edits"),
          button("Approve", function () { review("approved"); }, { kind: "primary", title: "Approve (saves your edits first). Sends the application only if your submit policy is on-approval." }),
          button("Reject", function () { review("rejected"); }, { kind: "danger" })),
        h("p", { class: "muted small" }, "Approving marks the draft ready. If your submit policy for this gig is on-approval, approving also sends it; otherwise you send it on the job site yourself."));
    } else {
      var ta = h("textarea", { rows: "14", readonly: true, value: v.copyText, "aria-label": "Copy-ready application text" });
      body = h("section", { class: "card" },
        h("h2", null, "Copy-ready text"),
        ta,
        h("div", { class: "row-actions" },
          button("Copy", function () { copyText(v.copyText, ta); }),
          d.status === "approved" ? button("I submitted it", markSubmitted, { kind: "primary", title: "Records that you sent it yourself. Sends nothing." }) : null,
          d.status === "rejected" ? button("Write a new draft", function () { generateDraft(v.gigKey); }, { kind: "ghost" }) : null),
        d.status === "approved" ? h("p", { class: "muted small" }, "Paste this into the application on the job page, send it there, then press \"I submitted it\". GigRadar sends nothing.") : null,
        d.status === "submitted" ? h("p", { class: "muted small" }, "Recorded as submitted " + fmtDate(d.submittedAt) + ". The gig is marked applied.") : null,
        d.status === "submitting" ? h("p", { class: "muted small" }, "An automated submission is in flight; check the local GigRadar page.") : null);
    }
    return h("div", null, head, body);
  }

  /** Enables Save edits without a full re-render, so typing keeps focus. */
  function updateDirty() {
    var btn = document.getElementById("save-edits");
    if (btn) btn.disabled = !!state.busy || !draftDirty();
  }

  function reviewLink(url, label) {
    return /^https?:\/\//i.test(url || "")
      ? button(label, function () { openExternal(url); }, { kind: "ghost" })
      : label;
  }

  function reviewSource(reference) {
    var source = reference.source;
    var label = source.accountId ? source.accountId + " · " + source.view
      : source.config || (source.citations || []).join(", ") || source.checkedAt;
    return h("p", {}, reviewLink(source.url, label), " · ", JSON.stringify(reference.value));
  }

  function renderWeeklyReview() {
    if (!state.weeklyReview) return h("p", { class: "muted" }, "Loading review…");
    var data = state.weeklyReview;
    var review = data.review;
    var picker = h("select", {
      "aria-label": "Review week",
      onchange: function (event) {
        var week = event.target.value;
        act("Loading review", function () {
          return callTool("get_weekly_review", { week: week }).then(function (next) { state.weeklyReview = next; });
        });
      },
    }, data.history.map(function (item) {
      return h("option", { value: item.slot, selected: review && review.slot === item.slot }, item.slot);
    }));
    return h("section", {},
      h("h1", {}, "Weekly account review"),
      data.history.length ? picker : null,
      !review ? h("p", { class: "muted" }, "No review available.") : h("div", {},
        h("p", {}, "Captured ", review.takenAt.slice(0, 10)),
        review.accounts.map(function (account) {
          return h("article", { class: "card" },
            h("h2", {}, account.label, " · ", account.platform),
            account.needsHuman ? h("details", { open: true },
              h("summary", {}, "Needs human capture"),
              account.needsHuman.missing.map(function (surface) { return h("p", {}, "Configure the " + surface + " page address."); }),
              account.needsHuman.pages.map(function (page) {
                return h("div", {}, reviewLink(page.url, page.label), h("code", {}, page.tool + "(" + JSON.stringify(page.arguments) + ")"));
              })) : null,
            h("p", {}, account.changes.length + " changes · " + account.findings.length + " profile findings"),
            account.changes.map(function (change) { return h("p", {}, reviewLink(change.url, change.description)); }),
            account.findings.length ? h("details", {},
              h("summary", {}, "Profile findings"),
              account.findings.map(function (finding) {
                return h("div", {}, h("strong", {}, finding.field + " · " + finding.kind), reviewSource(finding.observed),
                  finding.expected ? reviewSource(finding.expected) : null);
              })) : null,
            h("ol", {}, account.suggestions.map(function (action) {
              return h("li", {}, reviewLink(action.url, action.title), " · ", action.status,
                h("p", {}, action.proposedText), h("p", { class: "muted" }, action.prep));
            })));
        }),
        review.improvementIdeas.length ? h("details", {},
          h("summary", {}, "GigRadar improvement ideas"),
          review.improvementIdeas.map(function (idea) {
            return h("p", {}, idea.accountId, " · ", reviewLink(idea.url, idea.description));
          })) : null));
  }

  // ---------- scoreboard ----------

  var SCORE_RANGES = ["7d", "30d", "90d", "all"];
  var AGE_LABELS = { "0-7": "0–7 days", "8-14": "8–14 days", "15-30": "15–30 days", "over-30": "Over 30 days", undated: "Undated" };

  function fmtPct(rate) {
    return rate === null || rate === undefined ? "—" : (Math.round(rate * 1000) / 10) + "%";
  }

  function stat(label, n) {
    return h("div", { class: "tile" }, h("span", { class: "tile-n" }, String(n)), h("span", { class: "tile-l" }, label));
  }

  /** A small table: header row plus rows of cells (strings or numbers). */
  function scoreTable(head, rows) {
    return h("table", { class: "score" },
      h("thead", {}, h("tr", {}, head.map(function (c, i) { return h("th", { class: i ? "num" : null }, c); }))),
      h("tbody", {}, rows.map(function (r) {
        return h("tr", {}, r.map(function (c, i) { return h("td", { class: i ? "num" : null }, c === null || c === undefined ? "—" : String(c)); }));
      })));
  }

  /** Bars for a dense series of { date, total } buckets; heights are set through style properties, not markup. */
  function bars(buckets, label) {
    var max = buckets.reduce(function (m, b) { return Math.max(m, b.total); }, 0) || 1;
    return h("div", { class: "bars", role: "img", "aria-label": label },
      buckets.map(function (b) {
        var bar = h("span", { class: "bar", title: b.date + ": " + b.total });
        bar.style.height = Math.round((b.total / max) * 100) + "%";
        return bar;
      }));
  }

  function renderScoreboard() {
    var data = state.scoreboard;
    if (!data) return h("p", { class: "muted" }, "Loading scoreboard…");
    var done = data.done, flight = data.inFlight, out = data.outcomes, resp = out.response;
    var label = function (id) { return (data.groups.find(function (g) { return g.id === id; }) || { label: id }).label; };
    var seg = h("div", { class: "seg", role: "group", "aria-label": "Date range" }, SCORE_RANGES.map(function (r) {
      return h("button", {
        type: "button", class: "seg-btn" + (data.range === r ? " active" : ""), disabled: !!state.busy,
        onclick: function () {
          act("Loading scoreboard", function () {
            return callTool("get_scoreboard", { range: r }).then(function (next) { state.scoreboard = next; });
          });
        },
      }, r === "all" ? "All time" : r);
    }));
    var recentWeeks = done.byWeek.slice(-8).reverse();
    return h("section", {},
      h("h1", {}, "Applications scoreboard"),
      h("div", { class: "controls" }, seg),
      h("p", { class: "headline" },
        h("strong", {}, fmtPct(resp.noResponseRate) + " no response"),
        " · " + resp.noResponse + " of " + resp.total + " applications got no reply (ghosted, expired listings included). " +
          resp.replied + " replied, " + resp.withdrawn + " withdrawn."),
      h("article", { class: "card" },
        h("h2", {}, "Done"),
        h("div", { class: "tiles" },
          stat("Applications", done.total),
          stat("Undated", done.undated),
          done.undatedNotInRange ? stat("Undated, not in range", done.undatedNotInRange) : null),
        done.byDay.length ? bars(done.byDay, "Applications per day") : null,
        done.undated ? h("p", { class: "muted" }, done.undated + " undated application(s) count in the total but not in the daily chart.") : null,
        scoreTable(["Channel", "Applications"], data.groups.map(function (g) { return [g.label, done.byGroup[g.id]]; })),
        recentWeeks.length ? h("details", {},
          h("summary", {}, "Per week"),
          scoreTable(["Week of"].concat(data.groups.map(function (g) { return g.label; })).concat(["Total"]),
            recentWeeks.map(function (w) {
              return [w.date].concat(data.groups.map(function (g) { return w.byGroup[g.id]; })).concat([w.total]);
            }))) : null),
      h("article", { class: "card" },
        h("h2", {}, "In flight"),
        h("div", { class: "tiles" },
          stat("Queued", flight.queue.queued),
          stat("Running", flight.queue.running),
          stat("Parked", flight.queue.parked),
          stat("Deferred", flight.queue.deferred),
          stat("Open questions", flight.openNeedsAnswer)),
        h("p", {}, flight.waitingOnReply.total + " application(s) waiting on a reply, by age:"),
        scoreTable(["Age", "Waiting"], Object.keys(AGE_LABELS).map(function (a) { return [AGE_LABELS[a], flight.waitingOnReply.byAge[a]]; }))),
      h("article", { class: "card" },
        h("h2", {}, "Outcomes"),
        h("div", { class: "tiles" },
          stat("Ever past applied", out.everPastApplied),
          stat("Reply rate", fmtPct(out.replyRate)),
          stat("Median days to reply", out.medianDaysToFirstReply === null ? "—" : out.medianDaysToFirstReply)),
        scoreTable(["Ever reached", "Applications"], Object.keys(out.everReached).map(function (s) { return [s, out.everReached[s]]; })),
        scoreTable(["Channel", "Applications", "Replied", "Reply rate", "Median days", "Past applied"],
          out.byGroup.map(function (g) {
            return [label(g.group), g.applications, g.replied, fmtPct(g.replyRate), g.medianDaysToFirstReply, g.everPastApplied];
          })),
        h("details", {},
          h("summary", {}, "No response by age (breakdown, not a filter)"),
          scoreTable(["Age", "No response"], Object.keys(AGE_LABELS).map(function (a) { return [AGE_LABELS[a], resp.noResponseByAge[a]]; }))),
        h("details", {},
          h("summary", {}, "Current stage"),
          scoreTable(["Stage", "Applications"], Object.keys(out.currentStages).map(function (s) { return [s, out.currentStages[s]]; })))),
      h("p", { class: "muted" }, "Counted from the store at " + data.generatedAt + "."));
  }

  // ---------- render ----------

  function render() {
    var screen;
    if (state.screen === "weekly-review") screen = renderWeeklyReview();
    else if (state.screen === "scoreboard") screen = renderScoreboard();
    else if (state.screen === "gig") screen = renderGig();
    else if (state.screen === "draft") screen = renderDraft();
    else screen = renderShortlist();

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
    if (startScreen === "weekly-review") { state.screen = "weekly-review"; state.weeklyReview = data; }
    else if (startScreen === "scoreboard") { state.screen = "scoreboard"; state.scoreboard = data; }
    else if (startScreen === "gig-detail") { state.screen = "gig"; state.gig = data; }
    else if (startScreen === "draft-review") { state.screen = "draft"; setDraft(data); }
    else {
      state.screen = "shortlist";
      state.shortlist = data;
      state.filters = Object.assign({ view: data.view }, data.filters || {});
    }
    render();
  };

  app.ontoolcancelled = function () {
    state.error = "The tool call was cancelled.";
    render();
  };

  app.onhostcontextchanged = function (ctx) { applyHostContext(ctx); };

  app.onteardown = function () { return {}; };

  if (startScreen === "weekly-review") state.screen = "weekly-review";
  else if (startScreen === "scoreboard") state.screen = "scoreboard";
  else if (startScreen === "gig-detail") state.screen = "gig";
  else if (startScreen === "draft-review") state.screen = "draft";
  render();

  app.connect().then(function () {
    applyHostContext(app.getHostContext());
  }).catch(function (e) {
    state.error = "Couldn't connect to the host: " + (e && e.message ? e.message : e);
    render();
  });
})();
