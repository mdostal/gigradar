// GigRadar MCP Apps: the DOM helpers every screen and component builds with
// (moved out of ui/app.js in PANT-3093). Concatenated first by viewSource() in
// src/mcp/apps/html.ts, so ui/components/*.js, ui/screens/*.js and ui/app.js
// all share them.
//
// Data enters the DOM only as text nodes, attribute values and form values:
// h() never parses a string as HTML, and svg() builds SVG elements with
// createElementNS, never from an SVG string.

/** h("div", { class: "x", onclick: fn }, "text", child) — strings become text nodes, never HTML. */
function h(tag, attrs) {
  var el = document.createElement(tag);
  if (attrs) {
    Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === undefined || v === null || v === false) return;
      if (k.slice(0, 2) === "on" && typeof v === "function") el.addEventListener(k.slice(2), v);
      else if (k === "class") el.className = v;
      else if (k === "value") el.value = v;
      else if (k === "checked") el.checked = !!v;
      else if (k === "disabled") el.disabled = !!v;
      else el.setAttribute(k, v === true ? "" : String(v));
    });
  }
  for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
  return el;
}

function append(el, child) {
  if (child === undefined || child === null || child === false) return;
  if (Array.isArray(child)) child.forEach(function (c) { append(el, c); });
  else if (child instanceof Node) el.appendChild(child);
  else el.appendChild(document.createTextNode(String(child)));
}

var SVG_NS = "http://www.w3.org/2000/svg";

/** svg("rect", { x: 0, width: 10 }, child) — an SVG element through createElementNS; strings become text nodes. */
function svg(tag, attrs) {
  var el = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === undefined || v === null || v === false) return;
      el.setAttribute(k, String(v));
    });
  }
  for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
  return el;
}
