// GigRadar MCP Apps: the Draft review screen (PANT-3092). Edit, approve or reject, copy-ready text.
// Concatenated by src/mcp/apps/html.ts (viewSource()) into one function scope
// with ui/app.js, which defines state, h(), callTool and the other shared
// helpers used here. Plain browser JavaScript, no imports. Untrusted text
// goes into the DOM through textContent or form values only.

function draftDirty() {
  var v = state.draft;
  if (!v || !v.draft || !state.draftEdits) return false;
  var c = v.draft.content;
  if ((c.coverText || "") !== state.draftEdits.coverText) return true;
  var a = c.answers || {};
  return Object.keys(state.draftEdits.answers).some(function (k) { return (a[k] || "") !== state.draftEdits.answers[k]; });
}

function saveEdits() {
  var key = state.draft.gigKey;
  return callTool("update_draft_content", { key: key, coverText: state.draftEdits.coverText, answers: state.draftEdits.answers }).then(function (saved) {
    if (saved.content && saved.content.sanitizedChanges) {
      return loadDraft(key).then(function () { throw new Error("Text normalized. Review the saved wording before approval."); });
    }
    tellModel("the user edited the draft for gig " + key + ".");
  });
}

function review(status) {
  var key = state.draft.gigKey;
  var dirty = draftDirty();
  return act(status === "approved" ? "Approving" : "Rejecting", function () {
    return (dirty ? saveEdits() : Promise.resolve())
      .then(function () { return callTool("set_draft_status", { key: key, status: status }); })
      .then(function (view) {
        var sent = view && view.submit ? view.submit.status : null;
        var note = status !== "approved" ? "."
          : sent === "submitted" ? " and it was submitted under the on-approval submit policy."
          : sent === "failed" ? " but submitting it failed: " + view.submit.error
          : sent === "not-submitted" ? " but it was not submitted: " + (view.submit.reasons || []).join("; ")
          : " (nothing was submitted).";
        tellModel("the user " + status + " the draft for gig " + key + note);
        return loadDraft(key);
      });
  });
}

function markSubmitted() {
  var key = state.draft.gigKey;
  return act("Recording your submission", function () {
    return callTool("mark_draft_submitted", { key: key }).then(function () {
      tellModel("the user says they submitted the application for gig " + key + " themselves; recorded as submitted.");
      return loadDraft(key);
    });
  });
}

// so-07 (#720): what asking Sosia found. The draft is GigRadar's own either way.
function sosiaLine(sosia) {
  if (!sosia) return null;
  var text = sosia.note || ("Sosia was asked about " + sosia.asked + (sosia.asked === 1 ? " requirement" : " requirements") + "; " +
    (sosia.differences ? sosia.differences + " answered differently" : "it agreed with every answer") + ". GigRadar used its own answers.");
  return h("p", { class: "muted small", "data-sosia": "" }, text);
}

function renderDraft() {
  var v = state.draft;
  if (!v) return h("p", { class: "muted" }, "Loading draft…");
  var d = v.draft;
  if (!d) {
    return h("section", { class: "card" },
      h("h1", null, "No draft yet"),
      h("p", { class: "muted" }, "This gig has no application draft."),
      button("Generate draft", function () { generateDraft(v.gigKey); }, { kind: "primary", title: "LLM call; asks for approval" }));
  }
  var gig = d.gig || {};
  var statusKind = { draft: null, approved: "green", rejected: "red", submitted: "pick", submitting: "warn", failed: "red" }[d.status];

  var head = h("header", { class: "detail-head" },
    h("h1", null, gig.title || v.gigKey),
    h("p", { class: "muted" }, [gig.company, gig.sourceId, "drafted " + fmtDate(d.generatedAt)].filter(Boolean).join(" · ")),
    d.content.warnings && d.content.warnings.length
      ? h("div", { class: "callout callout-warn", role: "note" },
          h("strong", null, d.content.warnings.length === 1 ? "Check before you send" : "Check these before you send"),
          h("ul", null, d.content.warnings.map(function (w) { return h("li", null, w); })))
      : null,
    d.content.sanitizedChanges ? h("p", { class: "muted" }, "Text normalized for delivery. Review the saved wording.") : null,
    sosiaLine(d.content.sosia),
    h("div", { class: "badges" }, badge(d.status, statusKind), d.content.applicationShape ? badge(d.content.applicationShape) : null),
    h("div", { class: "row-actions" },
      gig.url ? button("Open job page ↗", function () { openInT3Tab({ kind: "job", gigKey: v.gigKey }); }, { kind: "ghost" }) : null,
      state.history.indexOf("gig-detail") === -1 && state.screen === "draft-review" ? button("Open gig", function () { openGig(v.gigKey); }, { kind: "ghost" }) : null));

  var body;
  if (d.status === "draft" && state.draftEdits) {
    var e = state.draftEdits;
    body = h("section", { class: "card" },
      h("label", { class: "field" }, h("span", null, "Cover text"),
        h("textarea", { rows: "12", value: e.coverText, oninput: function (ev) { e.coverText = ev.target.value; updateDirty(); } })),
      Object.keys(e.answers).map(function (q) {
        return h("label", { class: "field" }, h("span", null, q),
          h("textarea", { rows: "4", value: e.answers[q], oninput: function (ev) { e.answers[q] = ev.target.value; updateDirty(); } }));
      }),
      h("div", { class: "row-actions" },
        h("button", { type: "button", id: "save-edits", class: "btn", disabled: !!state.busy || (!draftDirty() && !d.content.warnings), onclick: function () { act("Saving edits", function () { return saveEdits().then(function () { return loadDraft(v.gigKey); }); }); } }, "Save edits"),
        button("Approve", function () { review("approved"); }, { kind: "primary", title: "Approve (saves your edits first). Sends the application only if your submit policy is on-approval." }),
        button("Reject", function () { review("rejected"); }, { kind: "danger" })),
      h("p", { class: "muted small" }, "Approving marks the draft ready. If your submit policy for this gig is on-approval, approving also sends it; otherwise you send it on the job site yourself."));
  } else {
    var ta = h("textarea", { rows: "14", readonly: true, value: v.copyText, "aria-label": "Copy-ready application text" });
    body = h("section", { class: "card" },
      h("h2", null, "Copy-ready text"),
      ta,
      h("div", { class: "row-actions" },
        button("Copy", function () { copyText(v.copyText, ta); }),
        d.status === "approved" ? button("I submitted it", markSubmitted, { kind: "primary", title: "Records that you sent it yourself. Sends nothing." }) : null,
        d.status === "rejected" ? button("Write a new draft", function () { generateDraft(v.gigKey); }, { kind: "ghost" }) : null),
      d.status === "approved" ? h("p", { class: "muted small" }, "Paste this into the application on the job page, send it there, then press \"I submitted it\". GigRadar sends nothing.") : null,
      d.status === "submitted" ? h("p", { class: "muted small" }, "Recorded as submitted " + fmtDate(d.submittedAt) + ". The gig is marked applied.") : null,
      d.status === "submitting" ? h("p", { class: "muted small" }, "An automated submission is in flight; check the local GigRadar page.") : null);
  }
  return h("div", null, head, body);
}

/** Enables Save edits without a full re-render, so typing keeps focus. */
function updateDirty() {
  var btn = document.getElementById("save-edits");
  if (btn) btn.disabled = !!state.busy || !draftDirty();
}
