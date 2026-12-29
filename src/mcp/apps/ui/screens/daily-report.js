// Calendar arithmetic uses the local date label, independent of the host zone.
function reportDay(day, delta) {
  var date = new Date(day + "T00:00Z");
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

function reportNumber(n) {
  return n.known ? fmtCount(n.value) : "— unknown";
}

function renderDailyReport() {
  var v = state.report;
  if (!v) return h("p", null, "Loading report…");
  var live = v.state === "in-progress";
  var clock = new Intl.DateTimeFormat("en-GB", { timeZone: v.timezone, hour: "2-digit", minute: "2-digit" });
  var date = new Intl.DateTimeFormat("en-CA", { timeZone: v.timezone });
  var boards = v.boards.boards.map(boardsLightModel);
  var sections = [];
  function readReport(args) {
    return callTool("open_daily_report", args).then(function (report) { state.report = report; });
  }
  function step(label, delta) {
    return h("button", { type: "button", class: "btn", disabled: !!state.busy || (live && delta === 1),
      onclick: function () {
        return act("Reading report", function () {
          var args = delta ? { day: reportDay(v.day, delta) } : {};
          if (v.applied.groupBy === "found-on") {
            args.groupBy = "found-on";
            return readReport(args);
          }
          return callTool("get_daily_report", args).then(function (report) { state.report = report; });
        });
      } }, label);
  }
  function section(label, content, note) {
    var n = sections.length + 1;
    sections.push(h("details", { class: "section", open: n === 5 || window.innerWidth > 600 },
      h("summary", null, n + " " + label), content, note ? h("p", { class: "muted small" }, note) : null));
  }
  function jump(label, value, index, title) {
    return h("button", { type: "button", class: "tile", title: title, onclick: function () {
      var target = sections[index - 1];
      target.open = true;
      target.scrollIntoView({ block: "start" });
    } }, h("span", { class: "tile-l" }, label), h("span", { class: "tile-n" }, value));
  }
  var applied = reportNumber(v.summary.applied);
  function appliedCount() {
    return h("span", { "data-metric": "daily-applied" }, applied);
  }
  section("Applied by platform and level", v.summary.applied.known
    ? (v.summary.applied.value ? platformLevelChart(v.applied, {
      onGroup: function (groupBy) { return readReport({ day: v.day, groupBy: groupBy }); },
    }) : h("p", null, "No applications on this day."))
    : h("p", null, applied + " · Application history unavailable."));
  if (!v.platformLimits) {
    // Pre-pacing snapshots preserve their original measurements.
    section("Daily target", h("p", null, applied + (live ? " so far" : " applied") +
      (v.target.daily.known ? " of " + reportNumber(v.target.daily) : " · No daily target set.")), v.target.note);
    var limits = v.limits.configured.map(function (r) {
      return { platform: r.platform, budgetFrom: "config", budget: { n: r.perDay.value, known: r.perDay.known } };
    });
    v.limits.active.forEach(function (r) {
      var row = limits.find(function (l) { return l.platform === r.platform; });
      if (!row) { row = { platform: r.platform }; limits.push(row); }
      row.state = "limit-closed";
      row.resetAt = r.until;
    });
    section("Platform limits", limits.length ? limitTable(limits) : h("p", null, "— Limit unknown"), v.limits.note);
    section("Employer holds", v.employerHolds.rows.length ? v.employerHolds.rows.map(function (r) {
      return h("p", null, [r.company, r.role, "Company cap" + (r.until ? " until " + r.until : "")].filter(Boolean).join(" · "));
    }) : h("p", null, "No employer holds recorded."), v.employerHolds.note);
  } else {
    var t = v.target;
    var stop = t.stoppedBy;
    section("Daily target", [
      t.target == null ? h("p", null, "No daily target set. ",
        h("button", { class: "link", type: "button", onclick: askDailyTarget }, "Ask me to set one.")) :
        h("div", null, h("p", null, appliedCount(), " of " + fmtCount(t.target) + (live ? " so far" : " applied"),
          t.overBy.value ? " · +" + reportNumber(t.overBy) + " over target" : null),
          v.summary.applied.known ? reportTargetBar(t, v.applied.levels) : null),
      stop ? h("p", null, "Stopped by " + [stop.platform, stop.detail || stop.limitType].filter(Boolean).join(" · ")) : null
    ]);
    section("Platform limits", v.platformLimits.length ? limitTable(v.platformLimits.map(reportLimit)) : h("p", null, "— Limit unknown"));
    section("Employer holds", v.employerHolds.length ? v.employerHolds.map(function (group) {
      return h("div", null, h("strong", null, group.employerLabel),
        group.cap && group.cap.value.known ? " · " + reportNumber(group.cap.value) + (group.cap.kind === "employer-cap" ? " per " + reportNumber(group.cap.days) + " days" : " open at once") : null,
        group.roles.map(function (role) {
          return h("p", null, gigLevelPill(v.applied, Object.assign({}, role, {
            levelIndex: v.applied.levels.findIndex(function (l) { return l.id === role.levelId; })
          })), " ", role.title, " · ", role.state, " · ", role.reason);
        }));
    }) : h("p", null, "No employer holds recorded."));
  }
  section("Stuck", v.stuck.rows.length ? v.stuck.rows.map(function (item) {
    var timeline = item.timeline.map(function (s) { return { state: s.state, at: clock.format(new Date(s.at)) }; });
    return stuckCard(Object.assign({}, item, { timeline: timeline }), { density: "timeline", onAction: openBoards });
  }) : h("p", null, "No stuck episodes recorded."));
  section("Board check", [lightsTable({ boards: boards }, { mode: "day" }),
    v.boards.warnings.map(function (w) { return h("p", null, w); })]);
  section("Replies, interviews and rejections", [
    v.outcomes.partial ? h("p", { class: "muted" }, "Partial · No successful mail sync recorded.") : null,
    v.outcomes.rows.length ? v.outcomes.rows.map(function (r) {
      return h("p", null, statusChip(r.kind.toLowerCase()), " ", h("button", { type: "button", class: "link", onclick: function () { openGig(r.gigKey); } },
        [r.company, r.title].filter(Boolean).join(" · ")), " · applied " + (r.appliedAt ? date.format(new Date(r.appliedAt)) : "— unknown"));
    }) : h("p", null, "No outcomes recorded."),
  ]);
  return h("div", { class: "daily-report" },
    h("header", { class: "screen-head" }, h("h1", null, "Daily report"),
      h("button", { type: "button", class: "link", onclick: openBoards }, "Boards now")),
    h("div", { class: "report-step" }, step("Prev", -1), h("strong", null, v.day + " · " + v.timezone), step("Next", 1), step("Today", 0)),
    h("p", null, live ? "Day in progress · as of " + clock.format(new Date(v.asOf)) : "Day closed" + (v.reconstructed ? " · reconstructed" : "")),
    v.addedAfterClose.length ? h("p", null, "Records added after close · " + v.addedAfterClose.join(", ") + ". Saved totals unchanged.") : null,
    h("div", { class: "tiles" }, jump("Applied", appliedCount(), 1, v.summary.applied.known ? appliedLevelTitle(v.applied) : null), jump("Stuck open", h("span", { "data-metric": "stuck-open" }, reportNumber(v.summary.stuck)), 5),
      jump("Replies", reportNumber(v.summary.replies), 7), jump("Interviews", reportNumber(v.summary.interviews), 7),
      jump("Boards", lightsSummary(boards, true), 6)), sections);
}

function reportLimit(row) {
  function metric(m) { return { n: m.value, known: m.known }; }
  return Object.assign({}, row, {
    state: "limit-" + row.state, resetAt: row.closedUntil,
    used: metric(row.used), budget: metric(row.budget), left: metric(row.left),
  });
}

function reportTargetBar(target, levels) {
  var max = Math.max(1, target.target, target.applied.value);
  var segments = target.byLevel.map(function (part, i) {
    return { n: part.count.value, level: levels[i] && Object.assign({}, levels[i], { count: levels.length }) };
  });
  var bar = chartBar({ segments: segments }, max, levels.length > 0, "daily-target-hatch");
  var tick = 100 * target.target / max;
  bar.style.overflow = "visible";
  bar.appendChild(svg("line", { x1: tick, x2: tick, y1: -1, y2: 11,
    stroke: "var(--gr-text)", "stroke-width": 2, "vector-effect": "non-scaling-stroke" }));
  return h("div", null, bar, levels.length ? null : h("p", { class: "muted" }, "Set priority levels to break this down."));
}
