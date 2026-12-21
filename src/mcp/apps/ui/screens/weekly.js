// GigRadar MCP Apps: the Weekly account review screen (PANT-3092). Dated changes, findings and suggestions.
// Concatenated by src/mcp/apps/html.ts (viewSource()) into one function scope
// with ui/app.js, which defines state, h(), callTool and the other shared
// helpers used here. Plain browser JavaScript, no imports. Untrusted text
// goes into the DOM through textContent or form values only.

// An item with a page gets a button that asks the agent to open it in a T3
// side tab (openInT3Tab). The message names the week and the item's ref
// (`{accountId}:{surface}:{index}`), never its URL; the agent resolves the
// ref through get_weekly_review.
function reviewLink(url, label, week, ref) {
  return /^https?:\/\//i.test(url || "")
    ? button(label, function () { openInT3Tab({ kind: "review-page", week: week, ref: ref }); }, { kind: "ghost" })
    : label;
}

function reviewSource(reference, week, ref) {
  var source = reference.source;
  var label = source.accountId ? source.accountId + " · " + source.view
    : source.config || (source.citations || []).join(", ") || source.checkedAt;
  return h("p", {}, reviewLink(source.url, label, week, ref), " · ", JSON.stringify(reference.value));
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
    data.summary ? renderReviewSummary(data.summary) : null,
    data.history.length ? picker : null,
    !review ? h("p", { class: "muted" }, "No review available.") : h("div", {},
      h("p", {}, "Captured ", review.takenAt.slice(0, 10)),
      review.accounts.map(function (account) {
        var week = review.slot;
        var ref = function (surface, index) { return account.accountId + ":" + surface + ":" + index; };
        return h("article", { class: "card" },
          h("h2", {}, account.label, " · ", account.platform),
          (account.controls || []).map(function (control, i) {
            return h("p", {}, reviewLink(control.url, control.label + " · " + control.value, week, ref("control", i)));
          }),
          account.needsHuman ? h("details", { open: true },
            h("summary", {}, "Needs human capture"),
            account.needsHuman.missing.map(function (surface) { return h("p", {}, "Configure the " + surface + " page address."); }),
            account.needsHuman.pages.map(function (page, i) {
              if (page.tool === "manual") return h("p", {}, reviewLink(page.url, page.label, week, ref("page", i)), " · Check while signed in. Keep the form private.");
              return h("div", {}, reviewLink(page.url, page.label, week, ref("page", i)), h("code", {}, page.tool + "(" + JSON.stringify(page.arguments) + ")"));
            })) : null,
          account.ladders && account.ladders.homeZip ? h("p", {}, "Home ZIP · ", account.ladders.homeZip) : null,
          account.ladders && account.ladders.resumes ? h("section", {},
            h("h3", {}, "Uploaded resumes"),
            account.ladders.resumes.length ? account.ladders.resumes.map(function (resume) {
              return h("p", {}, resume.name, " · ", resume.uploaded);
            }) : h("p", {}, "No resumes uploaded.")) : null,
          h("p", {}, account.changes.length + " changes · " + account.findings.length + " profile findings"),
          account.changes.map(function (change, i) { return h("p", {}, reviewLink(change.url, change.description, week, ref("change", i))); }),
          account.findings.length ? h("details", {},
            h("summary", {}, "Profile findings"),
            account.findings.map(function (finding, i) {
              return h("div", {}, h("strong", {}, finding.field + " · " + finding.kind), reviewSource(finding.observed, week, ref("observed", i)),
                finding.expected ? reviewSource(finding.expected, week, ref("expected", i)) : null);
            })) : null,
          h("ol", {}, account.suggestions.map(function (action, i) {
            return h("li", {}, reviewLink(action.url, action.title, week, ref("suggestion", i)), " · ", action.status,
              h("p", {}, action.proposedText), h("p", { class: "muted" }, action.prep));
          })));
      }),
      review.improvementIdeas.length ? h("details", {},
        h("summary", {}, "GigRadar improvement ideas"),
        review.improvementIdeas.map(function (idea, i) {
          return h("p", {}, idea.accountId, " · ", reviewLink(idea.url, idea.description, review.slot, idea.accountId + ":idea:" + i));
        })) : null));
}

function renderReviewSummary(summary) {
  var schedule = summary.schedule;
  var trackers = summary.platforms.filter(function (p) { return p.state === "tracker only"; });
  var complete = summary.coverage.filter(function (a) { return a.complete; }).length;
  function preview(row) {
    return row.pages.map(function (p) { return h("p", {}, p.kind, " · ", p.label, " · ", p.url); });
  }
  return h("article", { class: "card" },
    h("h2", {}, "Current coverage · ", summary.status),
    h("p", {}, "Schedule · ", schedule.state,
      schedule.nextDue ? " · Due " + schedule.nextDue.replace("T", " ") + " " + schedule.timeZone : ""),
    h("p", {}, "Last review · ", summary.lastReview ? summary.lastReview.takenAt : "none",
      " · ", complete + "/" + summary.coverage.length + " accounts complete"),
    summary.invalidAccountCount ? h("p", {}, summary.invalidAccountCount + " invalid account entries") : null,
    summary.coverage.map(function (a) {
      return h("div", {}, h("strong", {}, a.accountId), a.reviewed ? " · " + a.profileFields + " profile fields" : " · Not reviewed",
        a.complete ? " · Complete" : " · Incomplete",
        h("p", { class: "muted" }, "Latest profile capture · ", a.lastCapture.profile || "none",
          " · Latest platform capture · ", a.lastCapture.platform || "none"),
        a.missing.map(function (kind) { return h("p", {}, "Add a " + kind + " page address."); }),
        preview(a));
    }),
    summary.platforms.filter(function (p) { return p.sourceIds.length; }).map(function (p) {
      return h("div", {}, h("strong", {}, p.platform), " · ", p.state, " · ", p.sourceIds.join(", "),
        p.missingTenants.length ? h("p", {}, "Missing tenants · ", p.missingTenants.join(", ")) : null, preview(p));
    }),
    trackers.length ? h("details", {}, h("summary", {}, "Tracker support only · " + trackers.length),
      trackers.map(function (p) { return h("p", {}, p.platform, " · ", p.trackerIds.join(", ")); })) : null,
    summary.disabledSources.length ? h("p", {}, "Disabled sources · ", summary.disabledSources.join(", ")) : null,
    ["schedule", "accounts", "captures"].map(function (section) {
      return button("Setup guide · " + section, function () {
        openInT3Tab({ kind: "review-setup", section: section });
      }, { kind: "ghost" });
    }));
}
