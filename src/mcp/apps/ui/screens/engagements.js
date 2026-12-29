// GigRadar MCP Apps: the Engagements screen (PANT-3094). Renders the
// open_engagements payload: per engagement the retainer burn, drift
// findings, contracts, invoices and obligations. Read-only: no actions.
// Concatenated by src/mcp/apps/html.ts (viewSource()) into one function scope
// with ui/app.js, which defines state, h(), callTool and the other shared
// helpers used here; burnLine(), burnLevelLabel() and findingList() come from
// ui/screens/today.js. Plain browser JavaScript, no imports. Untrusted text
// goes into the DOM through textContent or form values only.

function renderEngagements() {
  var v = state.engagements;
  if (!v) return h("p", { class: "muted" }, "Loading engagements…");
  var rows = v.engagements || [];
  var flagged = rows.filter(function (r) { return (r.driftFindings || []).length || (r.burn && r.burn.warningLevel && r.burn.warningLevel !== "none"); }).length;
  var overdue = 0;
  rows.forEach(function (r) { (r.invoices || []).forEach(function (i) { if (i.status === "overdue") overdue++; }); });

  var header = h("header", { class: "screen-head" },
    h("h1", null, "Engagements"),
    h("div", { class: "tiles" },
      tile("Engagements", rows.length, null, null),
      tile("With alerts", flagged, flagged ? "warn" : null, null),
      tile("Overdue invoices", overdue, overdue ? "red" : null, null)),
    h("p", { class: "muted small" }, "Period " + (v.periodYm || "—")));

  return h("div", null, header,
    rows.length ? rows.map(engagementCard) : h("p", { class: "empty" }, "No engagements to show."));
}

function engagementCard(r) {
  var e = r.engagement || {};
  var burn = r.burn || {};
  var pct = burn.percentUsed != null ? Math.max(0, Math.min(100, Math.round(burn.percentUsed))) : null;
  return h("article", { class: "card" },
    h("h2", null, e.clientName, " ", levelBadge(e.status)),
    h("p", { class: "muted small" }, [fmtCents(e.monthlyFeeCents) + " / " + words(e.billingCadence), e.noticeDays != null ? e.noticeDays + " days notice" : null].filter(Boolean).join(" · ")),
    h("div", { class: "burn" },
      pct != null ? h("progress", { max: "100", value: String(pct), "aria-label": "Retainer hours used" }) : null,
      h("span", null, burnLine(burn), " ", levelBadge(burn.warningLevel || "none", burnLevelLabel(burn.warningLevel)))),
    findingList(r.driftFindings),
    subTable("Contracts", r.contracts, "No contracts.", ["Contract", "Kind", "Status", "Effective"], function (c) {
      return [
        h("td", null, c.title, h("span", { class: "muted small" }, " v" + c.version)),
        h("td", { "data-label": "Kind" }, words(c.kind)),
        h("td", { "data-label": "Status" }, levelBadge(c.status)),
        h("td", { "data-label": "Effective" }, c.effectiveDate ? fmtDate(c.effectiveDate) : "—"),
      ];
    }),
    subTable("Invoices", r.invoices, "No invoices.", ["Invoice", "Period", "Amount", "Status", "Due"], function (i) {
      return [
        h("td", null, i.invoiceNumber, h("div", { class: "muted small" }, words(i.provider))),
        h("td", { "data-label": "Period" }, i.periodYm),
        h("td", { "data-label": "Amount" }, fmtCents(i.amountCents)),
        h("td", { "data-label": "Status" }, levelBadge(i.status), findingList(i.driftFlags)),
        h("td", { "data-label": "Due" }, i.dueAt ? fmtDate(i.dueAt) : "—"),
      ];
    }),
    subTable("Obligations", r.obligations, "No obligations.", ["Obligation", "Kind", "Status", "Due"], function (o) {
      return [
        h("td", null, o.description),
        h("td", { "data-label": "Kind" }, words(o.kind)),
        h("td", { "data-label": "Status" }, levelBadge(o.status)),
        h("td", { "data-label": "Due" }, o.dueDate ? fmtDate(o.dueDate) : "—"),
      ];
    }));
}

function subTable(title, items, emptyText, headings, cells) {
  items = items || [];
  return h("div", null,
    h("h3", null, title),
    items.length
      ? h("table", { class: "list" },
          h("thead", null, h("tr", null, headings.map(function (t) { return h("th", null, t); }))),
          h("tbody", null, items.map(function (x) { return h("tr", null, cells(x)); })))
      : h("p", { class: "muted small" }, emptyText));
}
