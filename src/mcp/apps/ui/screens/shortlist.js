// GigRadar MCP Apps: the Shortlist screen (PANT-3092). Glance header, filters, bulk status and the gig table.
// Concatenated by src/mcp/apps/html.ts (viewSource()) into one function scope
// with ui/app.js, which defines state, h(), callTool and the other shared
// helpers used here. Plain browser JavaScript, no imports. Untrusted text
// goes into the DOM through textContent or form values only.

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
    levelFilter(v, f.levelId, function (x) { setFilter("levelId", x); }),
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
        button("Ignore", function () { openIgnore([], null, true); }, { kind: "ghost", title: "Ignore the selected gigs (asks for a reason)" }),
        button("Clear selection", function () { state.selected.clear(); render(); }, { kind: "ghost" }))
    : null;

  var strip = state.ignore && (!state.ignore.bulk || n) ? ignoreStrip(v.ignoreReasons, reload) : null;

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

  return h("div", null, header, controls, bulk, strip, table,
    v.truncatedFrom ? h("p", { class: "muted small" }, "Showing the first " + v.rows.length + " of " + v.truncatedFrom + ". Narrow the filters to see the rest.") : null);
}

function hasFilters() {
  var f = state.filters;
  return !!(f.levelId || f.tier || f.status || f.search || f.rankBucket || f.groupId);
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
        [r.company, r.sourceId, "seen " + fmtDate(r.firstSeen)].concat(scoreParts(r)).filter(Boolean).join(" · ")),
      (r.compAnomaly || r.scamBadge || r.payUnknown) ? h("div", { class: "flags" }, advisoryBadges(r, r.scamBadge)) : null),
    h("td", { "data-label": "Tier" }, gigLevelPill(v, r), r.tier ? badge(r.tier, r.tier) : badge("untiered"), " ", badge(r.band, r.band === "in-band" ? null : "muted")),
    h("td", { "data-label": "Rate", class: r.rate ? null : "is-empty" }, fmtRate(r.rate), r.weeklyHours ? h("div", { class: "muted small" }, r.weeklyHours + " h/wk") : null),
    h("td", { "data-label": "Bucket", class: (v.rankBuckets && v.rankBuckets.length) || (r.rankBucket && r.rankBucket.bucket) ? null : "is-empty" }, bucketSelect(r.key, r.rankBucket, v.rankBuckets, groupId, reload)),
    h("td", { "data-label": "Status" }, statusSelect(r.key, r.title, r.status, reload)),
    h("td", { "data-label": "Draft", class: r.draftStatus ? null : "is-empty" }, r.draftStatus
      ? h("button", { type: "button", class: "link", onclick: function () { openDraft(r.key); }, disabled: !!state.busy }, r.draftStatus)
      : h("span", { class: "muted" }, "—")));
}
