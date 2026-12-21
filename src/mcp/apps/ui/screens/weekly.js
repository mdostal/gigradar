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
              return h("div", {}, reviewLink(page.url, page.label, week, ref("page", i)), h("code", {}, page.tool + "(" + JSON.stringify(page.arguments) + ")"));
            })) : null,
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
