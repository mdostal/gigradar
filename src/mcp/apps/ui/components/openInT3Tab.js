// GigRadar MCP Apps: openInT3Tab (PANT-3095). Every link in the apps asks the
// agent to open the page in a visible T3 side tab; none reaches the system
// browser. T3 desktop routes external links outside the signed-in tab (RULE 0).
// Concatenated by src/mcp/apps/html.ts (viewSource()) into one function scope
// with ui/app.js, which defines app, state and render() used here at click
// time. Plain browser JavaScript, no imports.
//
// Security rules (design §10.2, R2-H9):
// - sendMessage posts as the owner, so the message carries ids only, from a
//   fixed template per kind: never a URL, a title, a company, notice text or
//   blocker detail. The agent reads those through tools.
// - Each id must match its pattern; anything else is refused and nothing is
//   sent.
// - This file is the only caller of app.sendMessage in the view code, and it
//   calls no tool: the agent does the writes after reading the message.
// - Keep URLs out of the clipboard as well as chat.

var T3_TAB_NO_SESSION = "The agent session isn't running. Start it, then press again.";
var T3_TAB_NOT_SENT = "Not sent.";
var T3_TAB_REFUSED = "This link can't be sent to the agent: one of its ids isn't valid.";

// The blocked-reason enum of report_browser_apply (structured outline, a-stuck-report-statuses).
var T3_TAB_REASONS = ["captcha", "sign-in", "verification", "assessment", "form-tool-failure", "page-error", "other", "needs-answer", "timeout", "needs-human", "relay-stopped"];

// Weekly review link surfaces, the middle part of a review-page ref.
var T3_TAB_REVIEW_SURFACES = ["page", "control", "change", "observed", "expected", "suggestion", "idea"];

var T3_TAB_PATTERNS = {
  // `${sourceId}:${externalId}`. No second ":", so a URL-shaped external id (a mail digest's link) is refused.
  gigKey: /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}:[A-Za-z0-9_][A-Za-z0-9_.\/-]{0,199}$/,
  // An episode id or start time as stored (e.g. 2026-12-19T16:23:58.000Z).
  episodeId: /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/,
  platformId: /^[a-z0-9][a-z0-9.-]{0,199}$/,
  // A weekly review slot: a local date or an ISO week.
  week: /^\d{4}-(?:W\d{2}|\d{2}-\d{2})$/,
  // `{accountId}:{surface}:{index}`.
  ref: new RegExp("^[a-z0-9][a-z0-9-]{0,63}:(?:" + T3_TAB_REVIEW_SURFACES.join("|") + "):\\d{1,4}$"),
};

// A host name with a path or at the end (example.com/x): refused in ids that are not platform ids.
var T3_TAB_HOSTLIKE = /[a-z0-9-]\.[a-z]{2,}(?:\/|$)/i;

function t3TabId(value, name) {
  if (typeof value !== "string" || !T3_TAB_PATTERNS[name].test(value)) return null;
  if (name !== "platformId" && T3_TAB_HOSTLIKE.test(value)) return null;
  return value;
}

/** The chat message for a target, built only from its validated ids; null when any id fails its pattern. */
function t3TabMessage(target) {
  if (!target) return null;
  if (target.kind === "job") {
    var jobKey = t3TabId(target.gigKey, "gigKey");
    return jobKey ? "Open the job page for gig " + jobKey + " in a T3 side tab and leave it open." : null;
  }
  if (target.kind === "stuck") {
    var gigKey = t3TabId(target.gigKey, "gigKey");
    var episodeId = t3TabId(target.episodeId, "episodeId");
    var platformId = t3TabId(target.platformId, "platformId");
    var reason = T3_TAB_REASONS.indexOf(target.reason) === -1 ? null : target.reason;
    if (!gigKey || !episodeId || !platformId || !reason) return null;
    return "Work on stuck application " + gigKey + " episode " + episodeId + " (" + reason + " on " + platformId + ") with me.";
  }
  if (target.kind === "board") {
    var boardId = t3TabId(target.platformId, "platformId");
    return boardId ? "Open the " + boardId + " board in a T3 side tab, work it, then call record_board_worked." : null;
  }
  if (target.kind === "review-setup" && ["schedule", "accounts", "captures"].includes(target.section)) {
    return "Open the get_weekly_review summary.setup." + target.section + " documentation in a T3 side tab. Leave settings unchanged.";
  }
  if (target.kind === "review-page") {
    var week = t3TabId(target.week, "week");
    var ref = t3TabId(target.ref, "ref");
    return week && ref ? "Open weekly review " + week + " link " + ref + " in a T3 side tab and leave it open." : null;
  }
  return null;
}

/** The banner for a failed send: a declined consent is "Not sent."; anything else means no agent session. */
function t3TabFailure(detail) {
  var text = detail && detail.message ? detail.message : detail && detail.content ? resultText(detail) : String(detail || "");
  return /declin|denied|cancel/i.test(text) ? T3_TAB_NOT_SENT : T3_TAB_NO_SESSION;
}

/**
 * Asks the agent, through a chat message, to open the target in a T3 side tab.
 * target: {kind: "job", gigKey} | {kind: "stuck", gigKey, episodeId, reason, platformId}
 *       | {kind: "review-setup", section} | {kind: "review-page", week, ref} | {kind: "board", platformId}.
 * On a refusal or a failed send only the banner changes; the screen state stays as it was.
 * Resolves true when the host accepted the message.
 */
function openInT3Tab(target) {
  return sendAgentRequest(t3TabMessage(target), "Asked the agent to open it in a T3 side tab.");
}

function askDailyTarget() {
  return sendAgentRequest("Help me set a daily application target.", "Asked the agent to help set a daily target.");
}

function sendAgentRequest(text, success) {
  var fail = function (banner) {
    state.notice = null;
    state.error = banner;
    render();
    return false;
  };
  if (!text) return Promise.resolve(fail(T3_TAB_REFUSED));
  var sent;
  try {
    sent = app.sendMessage({ role: "user", content: [{ type: "text", text: text }] });
  } catch (e) {
    return Promise.resolve(fail(t3TabFailure(e)));
  }
  return Promise.resolve(sent).then(function (result) {
    if (result && result.isError) return fail(t3TabFailure(result));
    state.error = null;
    state.notice = success;
    render();
    return true;
  }, function (e) { return fail(t3TabFailure(e)); });
}
