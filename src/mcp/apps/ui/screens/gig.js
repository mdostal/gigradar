// GigRadar MCP Apps: the Gig detail screen (PANT-3092). Gate verdict, job description and prep packet.
// Concatenated by src/mcp/apps/html.ts (viewSource()) into one function scope
// with ui/app.js, which defines state, h(), callTool and the other shared
// helpers used here. Plain browser JavaScript, no imports. Untrusted text
// goes into the DOM through textContent or form values only.

var OUTCOME_ICON = { pass: MARK.check, fail: "✗", skipped: "–", info: "i" };

function renderGig() {
  var v = state.gig;
  if (!v) return h("p", { class: "muted" }, "Loading gig…");
  var gig = v.gig;
  var reload = function () { return loadGig(gig.key); };

  var head = h("header", { class: "detail-head" },
    h("h1", null, gig.title),
    h("p", { class: "muted" }, [gig.company, gig.sourceId, "first seen " + fmtDate(gig.firstSeen)].filter(Boolean).join(" · ")),
    h("div", { class: "badges" },
      gigLevelPill(v, gig),
      levelFilter(v, "", function (id) {
        state.filters = { view: "all", levelId: id };
        return act("Filtering", function () { return loadShortlist().then(function () { go("shortlist"); }); });
      }),
      v.tier ? badge(v.tier, v.tier) : badge("untiered"),
      badge(v.band, v.band === "in-band" ? null : "muted"),
      gig.rate ? badge(fmtRate(gig.rate)) : null,
      advisoryBadges(gig, v.scamBadge),
      gig.weeklyHours ? badge(gig.weeklyHours + " h/wk") : null,
      gig.remote === true ? badge("remote") : gig.remote === false ? badge("on-site") : null,
      gig.unavailableSince ? badge("delisted " + fmtDate(gig.unavailableSince), "warn") : null),
    h("div", { class: "row-actions" },
      h("label", { class: "inline" }, "Status ", statusSelect(gig.key, gig.title, gig.status, reload)),
      gig.status !== "ignored" ? button("Ignore", function () { openIgnore([gig.key], gig.title, false); }, { kind: "ghost", title: "Ignore this gig (asks for a reason)" }) : null,
      v.rankBuckets.length ? h("label", { class: "inline" }, "Rank bucket ", bucketSelect(gig.key, v.rankBucket, v.rankBuckets, v.rankGroupId, reload)) : null,
      button("Open job page ↗", function () { openInT3Tab({ kind: "job", gigKey: gig.key }); }, { kind: "ghost" }),
      v.draftStatus
        ? button("Review draft (" + v.draftStatus + ")", function () { openDraft(gig.key); }, { kind: "primary" })
        : button("Generate draft", function () { generateDraft(gig.key); }, { kind: "primary", disabled: v.tier === "red", title: v.tier === "red" ? "Red-tier gigs aren't drafted" : "Write an application draft (LLM; asks for approval)" })),
    ignoreStrip(v.ignoreReasons, reload));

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
  return h("div", null, gateSection, howToApplySection(v.gig.howToApply), desc);
}

// PANT-3982: how to apply for a local opening. Each action was built only
// from evidence the source read (local-openings/how-to-apply.ts), so this
// shows what is there and nothing else. Links stay text here (no
// openLink/window.open); the job page opens through "Open job page".
function howToApplySection(actions) {
  if (!actions || !actions.length) return null;
  var line = function (label, value) {
    return value ? h("div", null, h("span", { class: "muted" }, label + ": "), value) : null;
  };
  var items = actions.map(function (a) {
    if (a.kind === "apply-online") {
      return h("li", { class: "how-to-apply how-online" }, h("strong", null, "Apply online"), line("Listing", a.url));
    }
    if (a.kind === "contact") {
      var who = a.role ? a.role : "the employer";
      return h("li", { class: "how-to-apply how-contact" },
        h("strong", null, (a.channel === "email" ? "Email " : "Call ") + who),
        line(a.channel === "email" ? "Email" : "Phone", a.value),
        line("Published on", a.publishedOn));
    }
    if (a.kind === "walk-in") {
      return h("li", { class: "how-to-apply how-walk-in" },
        h("strong", null, "Walk in"),
        line("Address", a.address),
        line("Map", a.mapUrl),
        line("Ask for", a.askFor),
        line("Why", a.why),
        a.offPeak ? line("Quieter time (estimate)", a.offPeak.window + " — " + a.offPeak.basis) : null);
    }
    return null;
  });
  return h("section", { class: "card" }, h("h2", null, "How to apply"), h("ul", { class: "how-to-apply-list" }, items));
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

function generatePrep(key) {
  return act("Writing a prep packet (LLM)", function () {
    return callTool("generate_prep_packet", { key: key }).then(function () {
      tellModel("the user generated a prep packet for gig " + key + ".");
      state.gigTab = "prep";
      return loadGig(key);
    });
  });
}
