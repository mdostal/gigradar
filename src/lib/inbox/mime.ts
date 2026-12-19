// A small reader for a raw internet message (RFC 5322 + MIME), for mail
// fetched over IMAP (#294). It finds the headers the inbox sweep needs,
// the first text body and a calendar part. It is not a general mail
// library: no attachments are kept and nothing here is written anywhere.

export interface ParsedMail {
  from: string;
  to: string;
  cc: string;
  subject: string;
  messageId: string | undefined;
  /** Message ids this one answers, oldest first (References, then In-Reply-To). */
  references: string[];
  date: number | undefined;
  /** It has a List-Unsubscribe header. */
  mailingList: boolean;
  /** The first text/plain part, decoded. */
  text: string | undefined;
  /** The first text/html part, decoded. */
  html: string | undefined;
  /** The first text/calendar (or .ics) part, decoded. */
  calendar: string | undefined;
}

const MAX_DEPTH = 8;

function decodeBytes(bytes: Buffer, charset: string | undefined): string {
  try {
    return new TextDecoder(charset?.trim() || "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function decodeQuotedPrintable(value: string, header = false): Buffer {
  const text = header ? value.replace(/_/g, " ") : value.replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const hex = text[i] === "=" ? /^[0-9a-f]{2}$/i.exec(text.slice(i + 1, i + 3)) : null;
    if (hex) {
      out.push(parseInt(hex[0], 16));
      i += 2;
    } else {
      out.push(text.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(out);
}

/** Decodes RFC 2047 encoded words ("=?utf-8?B?...?=") in a header value. */
function decodeHeader(value: string): string {
  return value
    .replace(/(=\?[^?\s]+\?[bq]\?[^?\s]*\?=)\s+(?==\?[^?\s]+\?[bq]\?)/gi, "$1")
    .replace(/=\?([^?\s]+)\?([bq])\?([^?\s]*)\?=/gi, (_all, charset: string, encoding: string, data: string) =>
      decodeBytes(encoding.toLowerCase() === "b" ? Buffer.from(data, "base64") : decodeQuotedPrintable(data, true), charset.split("*")[0]));
}

/** Splits a latin1-held message or part into its unfolded headers and its body. */
function splitPart(raw: string): { headers: Map<string, string>; body: string } {
  const end = /\r?\n\r?\n/.exec(raw);
  const head = end ? raw.slice(0, end.index) : raw;
  const headers = new Map<string, string>();
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    if (!headers.has(name)) headers.set(name, line.slice(colon + 1).trim());
  }
  return { headers, body: end ? raw.slice(end.index + end[0].length) : "" };
}

function parameter(headerValue: string, name: string): string | undefined {
  const match = new RegExp(`;\\s*${name}\\*?=\\s*(?:"([^"]*)"|([^;\\s]*))`, "i").exec(headerValue);
  return match ? (match[1] ?? match[2]) : undefined;
}

function walk(raw: string, depth: number, found: Pick<ParsedMail, "text" | "html" | "calendar">): void {
  const { headers, body } = splitPart(raw);
  const contentType = headers.get("content-type") ?? "text/plain";
  const mime = contentType.split(";")[0]!.trim().toLowerCase();
  if (mime.startsWith("multipart/")) {
    const boundary = parameter(contentType, "boundary");
    if (!boundary || depth >= MAX_DEPTH) return;
    const pieces = body.split(new RegExp(`(?:^|\\r?\\n)--${boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:--)?[ \\t]*(?:\\r?\\n|$)`));
    for (const piece of pieces.slice(1)) {
      if (piece.trim()) walk(piece, depth + 1, found);
    }
    return;
  }
  if (mime === "message/rfc822") {
    if (depth < MAX_DEPTH) walk(body, depth + 1, found);
    return;
  }
  const filename = parameter(headers.get("content-disposition") ?? "", "filename") ?? parameter(contentType, "name") ?? "";
  const isCalendar = mime === "text/calendar" || mime === "application/ics" || /\.ics$/i.test(filename);
  const slot = isCalendar ? "calendar" : mime === "text/plain" ? "text" : mime === "text/html" ? "html" : undefined;
  if (!slot || found[slot] !== undefined) return;
  // An attached text file is not the message's body.
  if (!isCalendar && /^\s*attachment/i.test(headers.get("content-disposition") ?? "")) return;
  const encoding = (headers.get("content-transfer-encoding") ?? "").toLowerCase();
  const bytes = encoding === "base64" ? Buffer.from(body.replace(/\s+/g, ""), "base64")
    : encoding === "quoted-printable" ? decodeQuotedPrintable(body)
    : Buffer.from(body, "latin1");
  found[slot] = decodeBytes(bytes, parameter(contentType, "charset"));
}

function messageIds(value: string | undefined): string[] {
  return value?.match(/<[^<>\s]+>/g) ?? [];
}

export function parseMail(raw: Buffer): ParsedMail {
  // latin1 keeps every byte as one character, so body bytes survive until their own charset is known.
  const source = raw.toString("latin1");
  const { headers } = splitPart(source);
  const header = (name: string) => decodeHeader(headers.get(name) ?? "");
  const found: Pick<ParsedMail, "text" | "html" | "calendar"> = { text: undefined, html: undefined, calendar: undefined };
  walk(source, 0, found);
  const date = Date.parse(headers.get("date") ?? "");
  return {
    from: header("from"),
    to: header("to"),
    cc: header("cc"),
    subject: header("subject"),
    messageId: messageIds(headers.get("message-id"))[0],
    references: [...new Set([...messageIds(headers.get("references")), ...messageIds(headers.get("in-reply-to"))])],
    date: Number.isFinite(date) ? date : undefined,
    mailingList: Boolean(headers.get("list-unsubscribe")),
    ...found,
  };
}
