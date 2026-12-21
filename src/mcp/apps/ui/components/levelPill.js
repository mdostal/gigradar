// GigRadar MCP Apps: the priority level pill and the level accent ramp
// (PANT-3093). Levels are owner-defined 1..n, so the ramp is computed from the
// configured count: one sequential step of --gr-accent mixed toward --gr-bg
// per level, never green, amber or red (those mean health and tier).
//
// Model: level = { id, short, label, index, count } or null
//   short  the pill text from config ("P1")
//   label  the config label, shown as the pill's title ("Fractional leadership")
//   index  0-based position in the configured levels; count = how many there are
// null (or a missing index) is "No level": hatched/muted, never a ramp color.
//
// The color reaches the DOM only as the .gr-level class plus a --gr-level-mix
// percentage (app.css turns that into --gr-level). Pure: no tool calls.

/** The ramp step for level `index` of `count`: 100% accent for the first, down to 32% for the last. */
function levelMix(index, count) {
  var n = Math.max(1, Number(count) || 1);
  var i = Math.min(Math.max(0, Number(index) || 0), n - 1);
  if (n === 1) return 100;
  return Math.round(100 - (68 * i) / (n - 1));
}

/** Applies the ramp to an HTML or SVG element: the .gr-level class plus its mix, or .gr-level-none. */
function applyLevelColor(el, level) {
  var cls = el.getAttribute("class");
  var has = level && level.index !== undefined && level.index !== null;
  el.setAttribute("class", (cls ? cls + " " : "") + (has ? "gr-level" : "gr-level gr-level-none"));
  if (has) el.style.setProperty("--gr-level-mix", levelMix(level.index, level.count) + "%");
  return el;
}

/** The level swatch: a small square in the ramp color (legends, pills). */
function levelSwatch(level) {
  return applyLevelColor(h("span", { class: "lvl-swatch", "aria-hidden": "true" }), level);
}

/**
 * levelPill(level, opts) => <span class="lvl-pill">: an outlined pill with the
 * ramp swatch on the left and the short label ("P1", or "No level"). The config
 * label is its title, and with opts.long it is also shown after the short label.
 */
function levelPill(level, opts) {
  opts = opts || {};
  var has = level && level.index !== undefined && level.index !== null;
  var text = has ? (level.short || "P" + (Number(level.index) + 1)) : "No level";
  return h("span", { class: "lvl-pill", "data-level": has ? (level.id || text) : "none", title: has ? level.label : "No priority level" },
    levelSwatch(level),
    text,
    opts.long && has && level.label ? h("span", { class: "lvl-label" }, level.label) : null);
}

function gigLevelPill(view, gig) {
  if (!view.levels || !view.levels.length) return null;
  return levelPill(gig.levelId ? {
    id: gig.levelId, short: gig.levelLabel, label: gig.levelLabel,
    index: gig.levelIndex, count: view.levels.length,
  } : null);
}

function levelFilter(view, value, change) {
  if (!view.levels || !view.levels.length) return null;
  var options = view.levels.map(function (l) { return { value: l.id, label: l.label }; });
  return select([{ value: "", label: "All levels" }].concat(options, [{ value: "_none", label: "No level" }]),
    value || "", change, "Priority level");
}
