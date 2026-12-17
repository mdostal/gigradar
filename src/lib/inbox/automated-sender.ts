// Tells mail a person wrote from mail a system sent: no-reply addresses,
// newsletter and notification hosts, and mailing lists. A promise such as
// "we'll call you tomorrow" means nothing in the second kind, so the
// calendar placeholder detector ignores it (#464). Pure functions, no store.

/** The address in a From value: `Name <a@b.c>` or a bare `a@b.c`, lower-cased. */
export function senderAddress(sender: string): string | undefined {
  const value = sender.match(/<([^<>]+)>\s*$/)?.[1] ?? sender;
  return value.trim().match(/^[^\s@<>"]+@[^\s@<>"]+$/)?.[0].toLowerCase();
}

/** The display name in a From value (`"Dana W." <dana@x.example>` is `Dana W.`), when it has one. */
export function senderDisplayName(sender: string): string | undefined {
  const name = sender.match(/^\s*(.*?)\s*<[^<>]*>?\s*$/)?.[1]?.replace(/^["']+|["']+$/g, "").trim();
  return name || undefined;
}

const NO_REPLY = /(?:^|[-_.+])(?:no|do[-_.]?not)[-_.]?reply(?:$|[-_.+\d])/;

const AUTOMATED_MAILBOXES = new Set([
  "alerts", "bounce", "bounces", "digest", "mailer-daemon", "marketing", "news", "newsletter", "newsletters",
  "notification", "notifications", "postmaster", "updates",
]);

/** Host labels bulk senders put in front of their own domain (`updates.example.com`, `email.example.com`). */
const BULK_HOST_LABELS = new Set([
  "alerts", "campaign", "campaigns", "e", "em", "email", "mailer", "marketing", "news", "newsletter", "newsletters",
  "no-reply", "noreply", "notification", "notifications", "notify", "promo", "update", "updates",
]);

/** Mail services whose addresses belong to software agents, not people. */
const AGENT_MAIL_HOSTS = ["agentmail.to"];

/** True when the address itself says nobody is behind it. False for a value that is not an address. */
export function isAutomatedSender(sender: string | null | undefined): boolean {
  const address = sender ? senderAddress(sender) : undefined;
  if (!address) return false;
  const at = address.lastIndexOf("@");
  const mailbox = address.slice(0, at);
  const host = address.slice(at + 1);
  return NO_REPLY.test(mailbox) || AUTOMATED_MAILBOXES.has(mailbox) ||
    AGENT_MAIL_HOSTS.some((agent) => host === agent || host.endsWith(`.${agent}`)) ||
    host.split(".").slice(0, -2).some((label) => BULK_HOST_LABELS.has(label));
}

/** True when a mail body carries the footer of a newsletter or marketing send. */
export function hasNewsletterFooter(body: string): boolean {
  return /\bunsubscribe\b|\bview (?:this (?:e-?mail|message|newsletter) )?in (?:your |a )?browser\b|\bmanage (?:your )?(?:e-?mail |subscription |notification )?preferences\b/i.test(body);
}
