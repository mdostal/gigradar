// PANT-3920 (#722): the guided panel on the application page and the
// highlight on the current step's control.
//
// The panel is one self-contained script, kept as plain JavaScript text so
// no bundler rewrites it before it reaches the page. It renders into a closed
// shadow root and sets every piece of text with textContent: the company,
// role, questions and posting quotes are third-party text and never markup.
// Running it again replaces the panel, so it is safe to inject after every
// change and after every load.
//
// The panel comes back after a reload because the overlay listens for the
// page's load event and injects the current view again
// (`attachGuidedOverlay`). With Playwright, `playwrightGuidedPage(page)` is
// the port.

import type { GuidedView } from "./session.js";

export const GUIDED_PANEL_HOST_ID = "gigradar-guided-panel";
export const GUIDED_HIGHLIGHT_ID = "gigradar-guided-highlight";

const PANEL_SOURCE = String.raw`(function (view, hostId, boxId) {
  var doc = document;
  var old = doc.getElementById(hostId);
  if (old) old.remove();
  var oldBox = doc.getElementById(boxId);
  if (oldBox) oldBox.remove();
  if (!doc.body) return false;
  var host = doc.createElement("div");
  host.id = hostId;
  host.setAttribute("data-gigradar", "guided");
  host.style.cssText = "position:fixed;top:12px;right:12px;width:340px;max-height:90vh;overflow:auto;z-index:2147483647;";
  var root = host.attachShadow ? host.attachShadow({ mode: "closed" }) : host;
  function el(tag, text, css) {
    var node = doc.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (css) node.style.cssText = css;
    return node;
  }
  var card = el("section", null, "font:14px/1.4 system-ui,sans-serif;background:#fff;color:#111;border:2px solid #2563eb;border-radius:10px;padding:12px;box-shadow:0 6px 24px rgba(0,0,0,.25);");
  card.setAttribute("role", "complementary");
  card.setAttribute("aria-label", "GigRadar guided mode");
  root.appendChild(card);
  var progress = view.progress || { done: 0, total: 0 };
  card.appendChild(el("div", "Guided mode · " + progress.done + " of " + progress.total + " done", "font-size:12px;color:#555;"));
  if (view.finished || !view.application) {
    card.appendChild(el("p", "Every waiting application is finished.", "margin:8px 0 0;font-weight:600;"));
    doc.body.appendChild(host);
    return true;
  }
  var app = view.application;
  card.appendChild(el("h2", app.company, "margin:6px 0 0;font-size:16px;"));
  card.appendChild(el("div", app.role, "font-weight:600;"));
  if (app.about) card.appendChild(el("p", app.about, "margin:4px 0;color:#333;"));
  var facts = el("dl", null, "margin:6px 0;display:grid;grid-template-columns:auto 1fr;gap:2px 8px;");
  function fact(name, value, link) {
    facts.appendChild(el("dt", name, "color:#555;"));
    var dd = el("dd", null, "margin:0;");
    if (link && /^(https?:\/\/|\/)/.test(link)) {
      var a = el("a", value);
      a.setAttribute("href", link);
      a.setAttribute("target", "_blank");
      a.setAttribute("rel", "noopener noreferrer");
      dd.appendChild(a);
    } else {
      dd.textContent = value;
    }
    facts.appendChild(dd);
  }
  fact("Pay asked", app.payAsked || "Not set");
  fact("Resume", app.resume ? app.resume.label : "None attached", app.resume ? app.resume.link : null);
  card.appendChild(facts);
  if (view.message) {
    var msg = el("p", view.message, "margin:6px 0;padding:6px;background:#fef3c7;border-radius:6px;");
    msg.setAttribute("role", "alert");
    card.appendChild(msg);
  }
  var list = el("ol", null, "margin:6px 0 0;padding-left:20px;");
  (view.steps || []).forEach(function (step) {
    var item = el("li", null, "margin:4px 0;" + (step.current ? "font-weight:700;" : "") + (step.done ? "color:#6b7280;text-decoration:line-through;" : ""));
    item.setAttribute("data-step", step.id);
    if (step.current) item.setAttribute("aria-current", "step");
    item.appendChild(el("span", (step.who === "owner" ? "You: " : "Agent: ") + step.text));
    if (step.quote) item.appendChild(el("blockquote", step.quote, "margin:2px 0 0;padding-left:6px;border-left:3px solid #93c5fd;font-weight:400;color:#1f2937;"));
    list.appendChild(item);
  });
  card.appendChild(list);
  if (view.waitingForConfirmation) card.appendChild(el("p", "Waiting for the site's success page or a confirmation email.", "margin:6px 0 0;"));
  doc.body.appendChild(host);
  if (view.highlight) {
    var target = null;
    try { target = doc.querySelector(view.highlight); } catch (e) { target = null; }
    if (target && target.getBoundingClientRect) {
      if (target.scrollIntoView) target.scrollIntoView({ block: "center" });
      var r = target.getBoundingClientRect();
      var box = doc.createElement("div");
      box.id = boxId;
      box.setAttribute("data-gigradar", "guided-highlight");
      box.setAttribute("aria-hidden", "true");
      box.style.cssText = "position:absolute;pointer-events:none;z-index:2147483646;border:3px solid #f59e0b;border-radius:6px;box-shadow:0 0 0 4px rgba(245,158,11,.35);" +
        "left:" + (r.left + window.scrollX - 4) + "px;top:" + (r.top + window.scrollY - 4) + "px;width:" + (r.width + 8) + "px;height:" + (r.height + 8) + "px;";
      doc.body.appendChild(box);
    }
  }
  return true;
})`;

/** The script that draws the panel for `view` on the current page. */
export function guidedPanelScript(view: GuidedView): string {
  // JSON is a JavaScript literal; escaping "<" keeps it inert even if the
  // script is ever embedded in an HTML <script> element.
  const data = JSON.stringify(view).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return `${PANEL_SOURCE}(${data}, ${JSON.stringify(GUIDED_PANEL_HOST_ID)}, ${JSON.stringify(GUIDED_HIGHLIGHT_ID)});`;
}

/** The page the panel is drawn on. */
export interface GuidedPagePort {
  evaluate(script: string): Promise<unknown>;
  /** Call `listener` after every load of the page, including a reload. */
  onLoad(listener: () => void): void;
}

export interface GuidedOverlay {
  /** Draw the panel for the current view now. */
  refresh(): Promise<void>;
}

/**
 * Keep the panel on the page: draw it now, again on every refresh, and again
 * after every load, so it comes back after a reload.
 */
export function attachGuidedOverlay(page: GuidedPagePort, getView: () => GuidedView | Promise<GuidedView>): GuidedOverlay {
  let chain: Promise<void> = Promise.resolve();
  const draw = () => {
    chain = chain.then(async () => {
      await page.evaluate(guidedPanelScript(await getView()));
    }).catch(() => {
      // A page mid-navigation refuses scripts; the next load draws it again.
    });
    return chain;
  };
  page.onLoad(() => { void draw(); });
  return { refresh: draw };
}

/** A Playwright page as the panel's port. */
export function playwrightGuidedPage(page: {
  evaluate(script: string): Promise<unknown>;
  on(event: "load", listener: () => void): unknown;
}): GuidedPagePort {
  return {
    evaluate: script => page.evaluate(script),
    onLoad: listener => { page.on("load", listener); },
  };
}
