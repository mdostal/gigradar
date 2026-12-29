import { mailboxAddress } from "./recipient.js";
import { requireSafeOutbound, verifyOutboundDraft } from "./sanitize.js";

// Fold encoded words without splitting a multibyte character.
function encodeUtf8Subject(subject: string): string {
  const clean = subject.replace(/[\r\n]+/gu, " ").trim();
  const words: string[] = [];
  let chunk = "";
  for (const ch of clean) {
    if (Buffer.byteLength(chunk + ch) > 42) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word).toString("base64")}?=`).join("\r\n ");
}

/** Gmail's outer base64url wrapper is independent of the relay's transfer encoding. */
export function gmailMime(input: {
  from: string; recipient: string; subject: string; body: string;
  asciiOnlyDomains?: string[]; threadHeaders?: string[];
}) {
  const [from, recipient] = [mailboxAddress(input.from), mailboxAddress(input.recipient)];
  if (!from || !recipient) throw new Error("Outbound verification failed: a mail needs exactly one sender and one recipient address");
  const checked = verifyOutboundDraft({ ...input, recipient });
  requireSafeOutbound(checked.warnings);
  const strict = checked.profile === "ascii-strict";
  const subject = strict ? checked.subject : encodeUtf8Subject(checked.subject);
  const body = strict ? checked.body.replace(/\r\n?|\n/g, "\r\n")
    : Buffer.from(checked.body).toString("base64").match(/.{1,76}/g)?.join("\r\n") ?? "";
  const mime = [
    `From: ${from}`, `To: ${recipient}`, `Subject: ${subject}`,
    ...(input.threadHeaders ?? []),
    "MIME-Version: 1.0", `Content-Type: text/plain; charset="${checked.charset}"`,
    `Content-Transfer-Encoding: ${checked.transferEncoding}`, "", body,
  ].join("\r\n");
  if (/[^\t\r\n -~]/.test(mime) || mime.split("\r\n").some(line => line.length > 998)) {
    throw new Error("Outbound verification failed: unsafe MIME header or line length");
  }
  return Buffer.from(mime).toString("base64url");
}
