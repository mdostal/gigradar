// GigRadar MCP Apps: the one status vocabulary (PANT-3093, UI spec §0).
// Every chip, light and row reads its glyph, word and color from STATUS, so
// Today, Boards and the daily report can't show one fact two ways. No screen
// writes its own status glyph, word or count format: it calls statusChip(),
// fmtCount() and fmtAge() from here.
//
// STATUS[key] = { glyph, word, tone, token }
//   glyph  the mark drawn before the word. Glyphs platforms draw as emoji
//          (⚠ ✓ ✕ ✉) carry U+FE0E so they render as text in the token color.
//   word   the label, always shown next to the glyph in the same element. A
//          "{name}" placeholder is filled from statusChip()'s vars; `short` is
//          the word when the var is missing.
//   tone   the .st-{tone} class in app.css: red, yellow, green, accent, muted
//          or text.
//   token  the CSS color token the tone resolves to (documentation and tests).
//
// Pure: no tool calls, no state, no links.

var TEXT_STYLE = "︎";

var TONE_TOKEN = {
  red: "--gr-red",
  yellow: "--gr-yellow",
  green: "--gr-green",
  accent: "--gr-accent",
  muted: "--gr-text-2",
  text: "--gr-text",
};

function statusEntry(glyph, word, tone, short) {
  return { glyph: glyph, word: word, tone: tone, token: TONE_TOKEN[tone], short: short || word };
}

var STATUS = {
  // Stuck applications ("Work on this with me", UI spec §1).
  stuck: statusEntry("⚠" + TEXT_STYLE, "Stuck", "red"),
  asked: statusEntry("◌", "Asked the agent", "muted"),
  reopened: statusEntry("◐", "Tab reopened, your turn", "yellow"),
  "owner-cleared": statusEntry("→", "Cleared, agent finishing", "accent"),
  refused: statusEntry("‖", "Cleared, not allowed yet", "yellow"),
  submitted: statusEntry("✓" + TEXT_STYLE, "Submitted", "green"),
  // A decision, not a failure: never red.
  abandoned: statusEntry("⊘", "Abandoned", "muted"),

  // Board lights.
  worked: statusEntry("●", "Worked", "green"),
  partial: statusEntry("◐", "Partial", "yellow"),
  "not-worked": statusEntry("✕" + TEXT_STYLE, "Not worked", "red"),
  "not-yet": statusEntry("◌", "Not yet today", "muted"),
  "no-data": statusEntry("○", "No data", "muted"),

  // Platform limits.
  "limit-open": statusEntry("●", "Open", "muted"),
  "limit-near": statusEntry("◐", "Near limit", "yellow"),
  "limit-closed": statusEntry("‖", "Closed until {reset}", "yellow", "Closed"),
  "limit-unknown": statusEntry("?", "Limit unknown", "muted"),

  // Employer-cap siblings.
  held: statusEntry("‖", "Held", "muted"),
  skipped: statusEntry("⤼", "Skipped", "muted"),

  // Outcomes.
  reply: statusEntry("✉" + TEXT_STYLE, "Reply", "text"),
  interview: statusEntry("◆", "Interview", "accent"),
  rejection: statusEntry("⊘", "Rejection", "muted"),
};

/** Marks the existing screens draw that are not statuses (a warning prefix, a confirmed tick). */
var MARK = {
  warn: "⚠",
  check: "✓",
};

/** The word for a status, with "{name}" placeholders filled from vars; `short` when a var is missing. */
function statusWord(key, vars) {
  var s = STATUS[key];
  if (!s) return "Unknown";
  var missing = false;
  var word = s.word.replace(/\{(\w+)\}/g, function (_m, name) {
    var v = vars ? vars[name] : null;
    if (v === undefined || v === null || v === "") { missing = true; return ""; }
    return String(v);
  });
  return missing ? s.short : word;
}

/**
 * One status as glyph plus word in a single element:
 * <span class="st st-{tone}" data-status="{key}">{glyph} {word}</span>.
 * opts.vars fills placeholders; opts.prefix (a time, "09:12") sits between
 * the glyph and the word. An unknown key renders "? Unknown", muted.
 */
function statusChip(key, opts) {
  opts = opts || {};
  var s = STATUS[key];
  var glyph = s ? s.glyph : "?";
  var tone = s ? s.tone : "muted";
  var text = glyph + " " + (opts.prefix ? opts.prefix + " " : "") + statusWord(key, opts.vars);
  return h("span", { class: "st st-" + tone, "data-status": key }, text);
}

/** A count for display: "—" when not measured (null, or known === false), else the localized number. 0 is a measured zero. */
function fmtCount(n, known) {
  if (known === false || n === null || n === undefined || isNaN(Number(n))) return "—";
  return Number(n).toLocaleString();
}

/** "{n} of {total}", or "{n}" with no total; each side "—" when not measured. */
function fmtCountOf(n, total, known) {
  if (total === null || total === undefined) return fmtCount(n, known);
  return fmtCount(n, known) + " of " + fmtCount(total);
}

/** An age in a state: "41m", "2h 14m", "3d 2h"; "—" when unknown. */
function fmtAge(ms) {
  if (ms === null || ms === undefined || isNaN(Number(ms)) || ms < 0) return "—";
  var m = Math.floor(Number(ms) / 60000);
  if (m < 60) return m + "m";
  var hrs = Math.floor(m / 60);
  if (hrs < 24) return hrs + "h " + (m % 60) + "m";
  return Math.floor(hrs / 24) + "d " + (hrs % 24) + "h";
}

/** Third-party text, capped: "Text from {platform}: …". Rendered muted, through textContent only. */
function quotedText(platform, text, max) {
  var cap = max || 280;
  var t = String(text || "").replace(/\s+/g, " ").trim();
  if (t.length > cap) t = t.slice(0, cap - 1) + "…";
  var quote = h("p", { class: "muted small quoted" });
  quote.textContent = "Text from " + (platform || "the page") + ": “" + t + "”";
  return quote;
}
