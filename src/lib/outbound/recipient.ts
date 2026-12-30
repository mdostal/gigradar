// The one place that says which mail address a message goes to (PANT-3743).
// The scam check, the owner's approval and the sending all ask here, so they
// can't read one recipient in two ways.

const ADDRESS = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.(?:[a-z]{2,}|xn--[a-z0-9-]+)$/i;

/** The value with every comment gone and every quoted name cut to one `"`, or undefined when one never ends. */
function withoutNames(value: string): string | undefined {
  let left = "";
  let comments = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    if (quoted || comments) {
      if (char === "\\") i++;
      else if (quoted) quoted = char !== '"';
      else if (char === "(") comments++;
      else if (char === ")") comments--;
    } else if (char === "(") {
      comments = 1;
      left += " "; // Never joins what stood on both sides of the comment.
    } else {
      quoted = char === '"';
      left += char;
    }
  }
  return quoted || comments ? undefined : left;
}

/**
 * Whether an encoded word (RFC 2047) anywhere in the value holds an address or
 * a bracket, also in a quoted name or a comment: a program that decodes first
 * reads it there too (#768). UTF-7 has its own way to write an `@`.
 */
function hidesAddress(value: string, address: string): boolean {
  return [...value.matchAll(/=\?([^?\s]+)\?([bq])\?([^?]*)\?=/gi)].some(([, charset, kind, text]) => {
    const bytes = kind!.toLowerCase() === "b" ? Buffer.from(text!, "base64")
      : Buffer.from(text!.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))), "latin1");
    if (/^(?:unicode-1-1-)?utf-?7/i.test(charset!)) return true;
    // Read as UTF-8 too, and with wide signs made plain: `\uff20` is an `@` for some programs (#771).
    const readings = [bytes.toString("latin1"), bytes.toString("utf8")].map((decoded) => decoded.normalize("NFKC"));
    return readings.some((decoded) => /[<>]/.test(decoded) ||
      // The name may repeat the address it comes from, as many programs write it. Any other address is refused.
      decoded.split(/[\s"'()[\]{},;]+/).some((word) => word.includes("@") && word.toLowerCase() !== address));
  });
}

/**
 * The address of a recipient such as `jane@example.com` or
 * `"Doe, Jane" <jane@example.com>`, in small letters. Undefined unless it
 * names exactly one: a second address, a list, a group or a line break is
 * refused, and so is what a mail server could read in another way, such as
 * an encoded word (`=?utf-8?q?...?=`) in the address. A quoted
 * name or a comment may hold anything, because no mail goes there. Use only
 * the returned address from here on, never the value it came from.
 */
export function mailboxAddress(value: string): string | undefined {
  // A long header is folded into lines that go on with a space.
  const text = withoutNames(value.replace(/\r?\n(?=[ \t])/g, ""));
  if (text === undefined || /[^\P{Cc}\t]|[,;:\\)]/u.test(text)) return undefined;
  const [, name = "", inside] = /^([^<>]*)<([^<>]*)>\s*$/.exec(text) ?? [];
  const address = (inside ?? text).trim().toLowerCase();
  // An encoded word belongs in a name only. In the address a mail program may decode it into another one (PANT-4066).
  if (!ADDRESS.test(address) || address.includes("=?")) return undefined;
  // Nor may a name hide an address or a bracket in an encoded word.
  if (hidesAddress(value, address)) return undefined;
  // Many programs write the address as the name too. Another one there is a second recipient or a trick.
  const others = name.normalize("NFKC").split(/\s+/).filter((word) => /[^@]@[^@]/.test(word) && word.toLowerCase().replace(/^['[{]+|['\]}]+$/g, "") !== address);
  return others.length ? undefined : address;
}
