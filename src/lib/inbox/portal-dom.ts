import { createHash } from "node:crypto";
import type { PlatformInboxResult } from "./platform-adapter.js";

// Only list previews. Opening a conversation can change its read receipt.
export const portalRows = {
  btg: ".project-card, .application-row, .message-row, [data-project-id]",
  catalant: ".opportunity-card, .inbox-item, .conversation, [data-opportunity-id]",
  linkedin: ".msg-conversation-listitem, .msg-conversations-container__convo-item",
  braintrust: ".conversation-item, .proposal-card",
  gofractional: ".work-invite, .message-preview",
  operators: ".match-card, .inbox-thread",
  micro1: ".interview-request, .message-card",
  contra: ".proposal, .conversation-preview",
  wellfound: ".message-thread, .interview-invite",
};
export type Portal = keyof typeof portalRows;

export function rowSelector(id: Portal): string {
  return portalRows[id] + ", [data-thread-id], [data-invite-id], [data-conversation-id]";
}

export type Surface = "messages" | "matches" | "applications";

// Runs in the page. Return selected fields only, never the document or state.
export function readPreview(selector: string) {
  const challenge = document.querySelector('iframe[src*="captcha"], input[autocomplete="one-time-code"], #challenge-form') ||
    /verify (your identity|you are human)|security verification|enter (the )?verification code/i.test(document.body.innerText);
  const login = document.querySelector('input[type="password"], form[action*="login"]');
  const authState = challenge ? "challenge" : login ? "expired" : "ok";
  const empty = !!document.querySelector('[data-testid="empty-inbox"], .msg-conversations-container__empty-state, .inbox-empty');
  const rows = authState !== "ok" ? [] : Array.from(document.querySelectorAll(selector), el => {
    const field = (css: string) => el.querySelector(css)?.textContent?.trim().replace(/\s+/g, " ").slice(0, 300);
    const anchor = el.matches("a[href]") ? el : el.querySelector('a[href*="/thread/"], a[href*="/messages/"], a[href*="/projects/"]') ?? el.querySelector("a[href]");
    return {
      href: anchor?.getAttribute("href"),
      sender: field(".sender, [data-sender], .participant, .msg-conversation-listitem__participant-names, .company"),
      subject: field(".subject, .title, h2, h3, h4, [data-subject]"),
      excerpt: field(".preview, .snippet, .status, .msg-conversation-card__message-snippet, [data-preview]"),
      date: el.querySelector("time")?.getAttribute("datetime") ?? el.getAttribute("data-timestamp"),
      unread: el.matches('.unread, [data-unread="true"], .msg-conversation-listitem--unread') || !!el.querySelector('[aria-label*="unread" i]'),
      invite: el.matches("[data-invite-id], .work-invite, .match-card, .interview-invite"),
      interview: el.matches(".interview-request"),
      outbound: el.matches('[data-direction="outbound"]'),
      promoted: el.matches(".sponsored, .spam, [data-sponsored=true]") || !!el.querySelector(".sponsored, .spam, [aria-label=Sponsored]"),
    };
  });
  return { authState, rows, empty } as const;
}

const noise = /\b(spam|sponsored|promoted|promotion|webinar|unsubscribe|newsletter|free trial|discount|crypto|giveaway|sales demo|buy now)\b/i;
const signal = /\b(recruit\w*|executive search|exec search|headhunt\w*|hiring|interview|talent acquisition|search partner|leadership role|fractional|interim|board seat|open position)\b/i;

export function appendPreviews(result: PlatformInboxResult, id: Portal, accountId: string,
  url: URL, surface: Surface, snapshot: ReturnType<typeof readPreview>): boolean {
  let complete = snapshot.empty || snapshot.rows.length > 0;
  for (const row of snapshot.rows) {
    const { sender, subject, excerpt, href, date, unread } = row;
    const text = [sender, subject, excerpt].join(" ");
    if (id === "linkedin" && (row.promoted || noise.test(text))) continue;
    const link = href && URL.canParse(href, url) ? new URL(href, url) : undefined;
    const time = date && /^\d{4}-\d\d-\d\dT/.test(date) ? Date.parse(date) : NaN;
    if (!link || link.origin !== url.origin || link.username || link.password || link.pathname === "/" ||
        link.pathname === url.pathname || !Number.isFinite(time) || !(subject || excerpt || sender)) {
      complete = false;
      continue;
    }
    if (id === "linkedin" && !signal.test(text)) continue;
    const deepLink = link.origin + link.pathname;
    const sentAt = new Date(time).toISOString();
    const externalThreadId = link.pathname;
    const title = subject || excerpt;
    if (row.invite || /\b(invitation|invited you|curated match|match invite)\b/i.test(text)) {
      if (!title) { complete = false; continue; }
      if (!result.invites.some(i => i.externalInviteId === externalThreadId)) {
        result.invites.push({ externalInviteId: externalThreadId, title, sender, receivedAt: sentAt, deepLink, unread });
      }
      continue;
    }
    if (!sender && surface === "messages") { complete = false; continue; }
    const category = surface === "applications" ? "status-update" : surface === "matches" ? "board-listing"
      : row.interview || /\binterview\b/i.test(text) ? "interview-scheduling" : "direct-message";
    const from = sender || id;
    const externalMessageId = createHash("sha256").update(JSON.stringify([externalThreadId, sentAt, from, title, excerpt])).digest("hex");
    const message = { externalMessageId, sender: from, sentAt, excerpt, deepLink,
      direction: row.outbound ? "outbound" as const : "inbound" as const };
    const prior = result.threads.find(t => t.externalThreadId === externalThreadId);
    if (prior) {
      if (!prior.messages.some(m => m.externalMessageId === externalMessageId)) prior.messages.push(message);
    } else {
      result.threads.push({ source: id, accountId, externalThreadId, sender: from, subject, category,
        urgency: category === "interview-scheduling" ? "high" : "normal", unread, deepLink, messages: [message] });
    }
  }
  return complete;
}
