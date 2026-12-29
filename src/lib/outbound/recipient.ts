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

/** The value with its encoded words (`=?utf-8?q?Jane?=`) read as a mail program does, or undefined when one can't be read. */
function decoded(value: string): string | undefined {
  let broken = false;
  const text = value.replace(/\?=\s+=\?/g, "?==?").replace(/=\?([^?\s]+)\?([bq])\?([^?]*)\?=/gi, (_, charset: string, kind: string, word: string) => {
    const bytes = kind.toLowerCase() === "b" ? Buffer.from(word, "base64")
      : Buffer.from(word.replaceAll("_", " ").replace(/=([0-9a-f]{2})/gi, (_hex, code: string) => String.fromCharCode(parseInt(code, 16))), "latin1");
    try {
      return new TextDecoder(charset.replace(/\*.*/, "")).decode(bytes);
    } catch {
      broken = true; // A character set we don't know could hold anything.
      return "";
    }
  });
  return broken || text.includes("=?") ? undefined : text;
}

/** Whether a word of the text is a mail address, and not this one. */
const namesAnother = (text: string, address: string) =>
  text.split(/\s+/).some((word) => /[^@]@[^@]/.test(word) && word.toLowerCase().replace(/^['[{(]+|['\]})]+$/g, "") !== address);

/**
 * The address of a recipient such as `jane@example.com` or
 * `"Doe, Jane" <jane@example.com>`, in small letters. Undefined unless it
 * names exactly one: a second address, a list, a group or a line break is
 * refused, and so is what a mail server could read in another way. A quoted
 * name or a comment may hold anything, because no mail goes there, except
 * another address in encoded words: a program that decodes them first could
 * write to it (#768). Use only the returned address from here on, never the
 * value it came from.
 */
export function mailboxAddress(value: string): string | undefined {
  // A long header is folded into lines that go on with a space.
  const text = withoutNames(value.replace(/\r?\n(?=[ \t])/g, ""));
  if (text === undefined || /[^\P{Cc}\t]|[,;:\\)]/u.test(text)) return undefined;
  const [, name = "", inside] = /^([^<>]*)<([^<>]*)>\s*$/.exec(text) ?? [];
  const address = (inside ?? text).trim().toLowerCase();
  if (!ADDRESS.test(address) || address.includes("=?")) return undefined;
  // Many programs write the address as the name too. Another one there is a second recipient or a trick.
  if (namesAnother(name, address)) return undefined;
  if (!value.includes("=?")) return address;
  const plain = decoded(value.replace(/<[^<>]*>\s*$/, ""));
  return plain === undefined || namesAnother(plain, address) ? undefined : address;
}
