// GigRadar MCP Apps: the stuck application card (PANT-3093, UI spec §1b/§1e).
// One component, three densities, so a stuck item is a full card on Boards, a
// row on Today and a timeline in the daily report, never formatted twice:
//   card      state line, who, one action sentence, evidence, buttons. The
//             terminal states (submitted, abandoned) collapse to one line.
//   row       state chip, reason chip, platform, role, age, primary button.
//   timeline  read-only: who, then one chip per state change in time order;
//             an open item gets a "Work on it on Boards →" link.
//
// Model (plain object; later read models add fields, never change these):
//   { gigKey, state, reason, applyPlatform, foundOn, ageMs,
//     role, company, level, tier, action, evidence: { platform, text },
//     policy, tabHost, blockedAgain: { reason, at }, timeline: [{ state, at }],
//     open, question }
//   state    a STATUS key: stuck | asked | reopened | owner-cleared | refused
//            | submitted | abandoned (missing = stuck)
//   reason   captcha | sign-in | verification | assessment | question
//            | form-failed | page-error
//   level    a levelPill() model or null; tier: green | yellow | red | null
//   action   the one action sentence, chosen by the read model
//   evidence third-party text: shown muted, capped, "Text from {platform}:"
//
// opts: { density, onAction, busy, primary, secondary }
//   primary overrides the state's primary action id (null: none). Today's A1
//   band passes "open-gig" until the work-together buttons ship.
//   secondary overrides the state's secondary action ids ([]: none). Boards
//   passes [] for an episode with no stuck_work state, so it shows Open gig only.
//   onAction(actionId, item, value) runs every button; with no onAction the
//   card is read-only and draws no buttons. Action ids: work-together,
//   check-status, cleared, reopen-tab, not-cleared, open-gig,
//   abandon, undo, save-answer (value = the answer), open-boards.
// Pure: no tool calls and no links opened here; the screen's handlers do that.

var STUCK_REASON = {
  captcha: "CAPTCHA",
  "sign-in": "Sign-in",
  verification: "Verification",
  assessment: "Assessment",
  question: "Question",
  "form-failed": "Form failed",
  "page-error": "Page error",
};

/** Buttons per state: primary first (null when the state has none), then the secondary ones. */
var STUCK_ACTIONS = {
  stuck: { primary: "work-together", secondary: ["open-gig", "abandon"] },
  asked: { primary: "check-status", secondary: ["abandon"] },
  reopened: { primary: "cleared", secondary: ["reopen-tab", "abandon"] },
  "owner-cleared": { primary: null, secondary: ["not-cleared", "abandon"] },
  refused: { primary: null, secondary: ["abandon"] },
  submitted: { primary: null, secondary: ["open-gig"] },
  abandoned: { primary: "undo", secondary: ["open-gig"] },
};

var STUCK_ACTION_LABEL = {
  "work-together": "Work on this with me",
  "check-status": "Check status",
  cleared: "I cleared it",
  "reopen-tab": "Open the tab again",
  "not-cleared": "Not cleared yet",
  "open-gig": "Open gig",
  abandon: "Abandon…",
  undo: "Undo",
  "save-answer": "Save answer",
};

var STUCK_TERMINAL = { submitted: true, abandoned: true };

function stuckState(item) {
  return item && STUCK_ACTIONS[item.state] ? item.state : "stuck";
}

function stuckReasonChip(reason) {
  return h("span", { class: "chip", "data-reason": reason || "unknown" }, STUCK_REASON[reason] || "Blocked");
}

function stuckWho(item) {
  return [item.role, item.company].filter(Boolean).join(", ") || item.gigKey || "";
}

function stuckPlatform(item) {
  if (!item.applyPlatform) return item.foundOn || "";
  return item.foundOn && item.foundOn !== item.applyPlatform ? item.applyPlatform + " ← " + item.foundOn : item.applyPlatform;
}

function stuckButton(id, item, opts, primary) {
  return h("button", {
    type: "button",
    class: "btn" + (primary ? " btn-primary" : id === "abandon" ? " btn-ghost" : ""),
    "data-action": id,
    disabled: !!opts.busy,
    onclick: function () { opts.onAction(id, item); },
  }, STUCK_ACTION_LABEL[id]);
}

function stuckButtons(item, opts, primaryOnly) {
  if (typeof opts.onAction !== "function") return null;
  var set = STUCK_ACTIONS[stuckState(item)];
  var primary = opts.primary !== undefined ? opts.primary : set.primary;
  var buttons = [];
  if (primary) buttons.push(stuckButton(primary, item, opts, true));
  var secondary = Array.isArray(opts.secondary) ? opts.secondary : set.secondary;
  if (!primaryOnly) secondary.forEach(function (id) { buttons.push(stuckButton(id, item, opts, false)); });
  return buttons.length ? h("div", { class: "row-actions sc-actions" }, buttons) : null;
}

function stuckQuestion(item, opts) {
  if (typeof opts.onAction !== "function" || item.reason !== "question" || stuckState(item) !== "stuck") return null;
  var field = h("input", { type: "text", class: "sc-answer", "aria-label": "Your answer", value: item.answer || "" });
  return h("div", { class: "sc-question" },
    item.question ? quotedText(item.applyPlatform, item.question) : null,
    field,
    h("button", { type: "button", class: "btn", "data-action": "save-answer", disabled: !!opts.busy, onclick: function () { opts.onAction("save-answer", item, field.value); } }, STUCK_ACTION_LABEL["save-answer"]));
}

function stuckRow(item, opts) {
  var state = stuckState(item);
  return h("div", { class: "sc sc-row", "data-state": state, "data-gig": item.gigKey },
    h("div", { class: "sc-line" },
      statusChip(state),
      stuckReasonChip(item.reason),
      h("span", { class: "muted" }, stuckPlatform(item)),
      h("span", { class: "sc-who" }, stuckWho(item)),
      h("span", { class: "muted sc-age" }, fmtAge(item.ageMs))),
    opts.expanded ? h("span", { class: "small" }, item.action) : null,
    stuckButtons(item, opts, !opts.expanded));
}

function stuckTimeline(item, opts) {
  var steps = (item.timeline && item.timeline.length ? item.timeline : [{ state: stuckState(item), at: null }]);
  var chips = [];
  steps.forEach(function (step, i) {
    if (i > 0) chips.push(h("span", { class: "sc-sep", "aria-hidden": "true" }, "→"));
    chips.push(statusChip(STATUS[step.state] ? step.state : "stuck", { prefix: step.at || null }));
  });
  var open = item.open !== undefined ? !!item.open : !STUCK_TERMINAL[stuckState(item)];
  return h("div", { class: "sc sc-timeline", "data-state": stuckState(item), "data-gig": item.gigKey },
    h("div", { class: "sc-line" },
      h("span", { class: "sc-who" }, stuckWho(item)),
      stuckReasonChip(item.reason),
      h("span", { class: "muted" }, stuckPlatform(item)),
      open ? h("span", { class: "muted" }, "(still open)") : null,
      open && typeof opts.onAction === "function"
        ? h("button", { type: "button", class: "link", "data-action": "open-boards", onclick: function () { opts.onAction("open-boards", item); } }, "Work on it on Boards →")
        : null),
    h("div", { class: "sc-steps" }, chips));
}

function stuckFullCard(item, opts) {
  var state = stuckState(item);
  if (STUCK_TERMINAL[state]) {
    return h("div", { class: "sc sc-closed", "data-state": state, "data-gig": item.gigKey },
      h("div", { class: "sc-line" },
        statusChip(state),
        h("span", { class: "sc-who" }, stuckWho(item)),
        item.action ? h("span", { class: "muted" }, item.action) : null),
      stuckButtons(item, opts, false));
  }
  var blockedAgain = state === "owner-cleared" && item.blockedAgain
    ? h("p", { class: "sc-again st-red" }, "Blocked again: " + (STUCK_REASON[item.blockedAgain.reason] || "blocked") + (item.blockedAgain.at ? " at " + item.blockedAgain.at : "") + ".")
    : null;
  return h("article", { class: "card sc sc-card", "data-state": state, "data-gig": item.gigKey },
    h("div", { class: "sc-line" },
      statusChip(state),
      stuckReasonChip(item.reason),
      h("span", { class: "muted" }, stuckPlatform(item)),
      h("span", { class: "muted sc-age" }, fmtAge(item.ageMs))),
    h("div", { class: "sc-line" },
      h("strong", { class: "sc-who" }, stuckWho(item)),
      item.level !== undefined ? levelPill(item.level) : null,
      item.tier ? h("span", { class: "badge badge-" + item.tier }, item.tier) : null),
    blockedAgain || (item.action ? h("p", { class: "sc-action" }, item.action) : null),
    state === "reopened" && item.tabHost ? h("p", { class: "muted small" }, "Tab: " + item.tabHost) : null,
    item.evidence && item.evidence.text ? quotedText(item.evidence.platform || item.applyPlatform, item.evidence.text) : null,
    item.policy ? h("p", { class: "muted small" }, "Policy: " + item.policy) : null,
    stuckQuestion(item, opts),
    stuckButtons(item, opts, false));
}

/** stuckCard(item, { density: "card" | "row" | "timeline", onAction, busy, primary, secondary }) => Element */
function stuckCard(item, opts) {
  opts = opts || {};
  item = item || {};
  if (opts.density === "row") return stuckRow(item, opts);
  if (opts.density === "timeline") return stuckTimeline(item, opts);
  return stuckFullCard(item, opts);
}
