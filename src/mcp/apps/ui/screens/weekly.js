// GigRadar MCP Apps: the Weekly account review screen (PANT-3092). Dated changes, findings and suggestions.
// Concatenated by src/mcp/apps/html.ts (viewSource()) into one function scope
// with ui/app.js, which defines state, h(), callTool and the other shared
// helpers used here. Plain browser JavaScript, no imports. Untrusted text
// goes into the DOM through textContent or form values only.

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
