// Links in outreach that show one address and open another (PANT-3743): refused in a
// draft, and written out in a mail the owner reads before deciding.
import { parseHTML } from "linkedom";
import { htmlToText } from "../profile-ingestion/extract.js";

const MAX_SHOWN = 200;
const NAMED_SITE = /(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}/giu;

const site = (host: string) => host.toLowerCase().replace(/^www\./, "");

/** Where an address leads: the host, or the domain of a mail address. */
function siteOf(address: string): string | undefined {
  if (!URL.canParse(address)) return undefined;
  const url = new URL(address);
  return site(url.protocol === "mailto:" ? url.pathname.split("@").at(-1)! : url.hostname);
}

/** The label names a site, and it is not the one the link opens. */
function namesAnotherSite(label: string, address: string): boolean {
  const target = siteOf(address);
  return [...label.normalize("NFKC").replaceAll("\u3002", ".").matchAll(NAMED_SITE)].some(([named]) => site(named) !== target);
}

/** The values with their HTML entities (`&#46;`) read as a browser does. */
function withoutEntities(values: string[]): string[] {
  if (!values.some((value) => value.includes("&"))) return values;
  const { document } = parseHTML(values.map((value) => `<i title="${value.replaceAll('"', "&quot;")}"></i>`).join(""));
  return [...document.querySelectorAll("i")].map((element) => element.getAttribute("title") ?? "");
}

// --- Drafts ------------------------------------------------------------------

/**
 * What stands where a site belongs. Browsers read `https:/x`, `https:x` and
 * `https:\x` like `https://x`, so any number of slashes counts.
 */
const AUTHORITY = /(?:(?:https?|ftps?|wss?):[/\\]*|[a-z][a-z0-9+.-]{0,30}:(?:\/|\\\\)[/\\]*|(?<![^\s(<["'])[/\\]{2,})([^\s/?#]*)/gi;
/** Signs after an address that belong to the sentence, such as a closing quote. */
const SENTENCE_END = /(?:[^\x00-\x7f\p{L}\p{N}\p{M}]|[.,;:!?)\]}'"*_>])+$/u;
/** A site and right after it a sign that only looks like a slash. */
const FAKE_SLASH = /[a-z0-9-]\.[a-z]{2,}[\u1735\u2044\u2215\u2216\u2571\u2572\u27cb\u27cd\u29f5\u29f8\u29f9\u3033\u30ce\u31d3\u4e3f\ufe68\uff0f\uff3c]/iu;
/** HTML that opens, loads, sends or hides something. `<string>` and `<me@example.com>` are only text. */
const HTML_TAG = /<\/?(?:a|applet|area|audio|base|button|embed|form|frame|iframe|image|img|input|link|map|math|meta|object|picture|script|source|style|svg|template|textarea|title|track|video)(?![\w@.:-])/i;
const HTML_ATTRIBUTE = /\bhref\s*=|<[a-z][^<]*[\s"'/](?:action|background|cite|data|formaction|ping|poster|src|srcset|style|xlink:href|on[a-z]+)\s*=/i;

/** A site, also with an `xn--` ending or as numbers, and a colon after it. */
const NAMED_BEFORE = /[a-z0-9-]\.(?:xn--[a-z0-9-]+|[a-z]{2,}|\d{1,3})\.?:/i;
/** `good.example@evil.example/login`: a site as the name, and a path or a port after the real one. */
const SITE_WITH_NAME = /^[^@/\\?#]*[a-z0-9-]\.(?:xn--[a-z0-9-]+|[a-z]{2,})\.?@[^@/\\?#:]+\.[^@/\\?#:]+(?::\d|[/\\][^\s]|[?#][a-z0-9])/i;

/** Every pair of brackets that belong together, as the places of `[` and `]`. */
function brackets(text: string): [number, number][] {
  const pairs: [number, number][] = [];
  const open: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "[") open.push(i);
    else if (text[i] === "]" && open.length) pairs.push([open.pop()!, i]);
  }
  return pairs;
}

/** A Markdown label as it is read: without escapes and signs for bold or code. */
const readable = (label: string) => withoutEntities([label])[0]!.replace(/<[^<>]*>/g, "").replace(/\\(?=[!-/:-@[-`{-~])/g, "")
  .replace(/[*`~]+/g, "").replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, "");

/** Every Markdown link, also `[label][id]` with the address somewhere else in the text. */
function markdownLinks(text: string): { label: string; address: string }[] {
  const idOf = (id: string) => id.trim().replace(/\s+/g, " ").toLowerCase();
  const links: { label: string; address: string }[] = [];
  const addresses = new Map<string, Set<string>>();
  for (const [, id, address] of text.matchAll(/^[ \t>*+\d.)-]*\[((?:\\.|[^\\\][])+)\]:\s*<?([^\s>]+)/gm)) {
    addresses.set(idOf(id!), (addresses.get(idOf(id!)) ?? new Set()).add(address!));
    links.push({ label: id!, address: address! });
  }
  const after = (pattern: RegExp, at: number) => { pattern.lastIndex = at; return pattern.exec(text)?.[1]; };
  for (const [start, end] of brackets(text)) {
    const label = text.slice(start + 1, end);
    const inline = after(/\(\s*<?([^\s)>]+)/y, end + 1);
    if (inline) links.push({ label, address: inline });
    const id = after(/[ \t]*\n?[ \t]*\[((?:\\.|[^\\\][])+)\]/y, end + 1);
    for (const name of new Set([idOf(id ?? label), idOf(label)])) {
      for (const address of addresses.get(name) ?? []) links.push({ label, address });
    }
  }
  return links;
}

/** Throws when a draft holds a link that a reader could take for another one. */
export function requireHonestLinks(text: string): void {
  const refuse = (why: string) => { throw new Error(`Outbound verification failed: ${why}. Write the plain address instead.`); };
  if (HTML_TAG.test(text) || HTML_ATTRIBUTE.test(text)) refuse("an HTML link, form, picture or other active HTML");
  for (const [, authority] of text.matchAll(AUTHORITY)) {
    if (authority!.includes("@")) refuse("an address with a name in front of the site");
    if (/[^\x00-\x7f]|%/.test(authority!.replace(SENTENCE_END, ""))) refuse("an address whose site is not written in plain letters");
  }
  // The same without `https://`: a mail program may still make a link of it (PANT-4066).
  const [decoded] = withoutEntities([text]); // `&#64;` is an `@` where the text is shown as HTML.
  if ([...decoded!.matchAll(AUTHORITY)].some(([, authority]) => authority!.includes("@"))) refuse("an address with a name in front of the site");
  for (const [word] of `${text}\n${decoded}`.matchAll(/[^\s<>()[\]{}"'`]+/g)) {
    const bare = word.replace(/^[a-z][a-z0-9+-]*:[/\\]*/i, "");
    const site = bare.split(/[/\\?#]/)[0]!.replace(SENTENCE_END, "");
    const named = /[a-z0-9-]\.[a-z]{2,}/i;
    const before = site.slice(0, site.lastIndexOf("@"));
    if (site.includes("@") && (NAMED_BEFORE.test(before) || /^www\./i.test(before))) refuse("an address with a name in front of the site");
    // A mail address alone is fine. With a path or a port it is a site with a name in front.
    if (!/^mailto:/i.test(word) && SITE_WITH_NAME.test(bare)) refuse("an address with a name in front of the site");
    if (site.includes("%") && named.test(site)) refuse("an address whose site is not written in plain letters");
  }
  if (FAKE_SLASH.test(text)) refuse("an address with a sign that only looks like a slash");
  for (const { label, address } of markdownLinks(text)) {
    if (namesAnotherSite(readable(label), address)) refuse("a link whose label names another address");
  }
}

// --- Mail the owner reads ----------------------------------------------------

/** The address as the owner reads it. The site always comes first, and a name in front of it is left out. */
function shown(href: string): string {
  // Browsers drop these signs, so `/<tab>/site` is `//site`.
  if (!URL.canParse(href)) return href.replace(/[\t\r\n]/g, "").replace(/^[\0- ]+/, "");
  const url = new URL(href);
  if (url.protocol === "mailto:") return `${url.pathname}${/[?&](?:to|cc|bcc)=/i.test(url.search) ? url.search : ""}`;
  return url.host ? `${url.protocol}//${url.host}${url.pathname}${url.search}${url.hash}` : url.href;
}

/**
 * One form for each address, to see whether a text shows it. Only http or
 * https, capitals in the site and a slash at the end make no difference.
 * Undefined when the text could be read as another address.
 */
function addressKey(text: string): string | undefined {
  const written = text.trim();
  if (/^(?:mailto:)?[^\s@/?#:]+@[^\s@/?#:]+$/i.test(written)) return written.toLowerCase().replace(/^mailto:/, "");
  const address = /^(?:https?|ftp):/i.test(written) ? written : `https://${written}`;
  if (/\s/.test(written) || !URL.canParse(address)) return undefined;
  const url = new URL(address);
  if (url.username || url.password || (url.hostname.includes("xn--") && !/xn--/i.test(written))) return undefined;
  return `${url.protocol === "ftp:" ? "ftp:" : ""}${url.host}${url.pathname}${url.search}${url.hash}`.replace(/\/$/, "");
}

/** The keys of all addresses that a plain text shows. */
export function addressesIn(text: string): Set<string> {
  const keys = new Set<string>();
  for (const [word] of text.matchAll(/[^\s<>"]+/g)) {
    const start = word.search(/(?:https?|ftp|mailto):/i);
    const from = start > 0 && /^[([{'*_\u2018\u201c]+$|[:(]$/.test(word.slice(0, start)) ? word.slice(start) : word.replace(/^[([{'*_\u2018\u201c]+/, "");
    for (const address of [from, from.replace(SENTENCE_END, "")]) {
      const key = addressKey(address);
      if (key) keys.add(key);
    }
  }
  return keys;
}

export interface MailLink {
  /** The words of the link, cut to a readable length. Empty for a picture or a form without any. */
  label: string;
  /** The address as the owner reads it, cut to a readable length. */
  shown: string;
  /** To look the address up in `addressesIn()`. */
  key: string;
  /** The label names another site. */
  misleading: boolean;
}

export interface HtmlMail {
  /** The words, with the real address after every link that shows something else. */
  text: string;
  /** Only the words. */
  words: string;
  /** Everything that opens an address. */
  links: MailLink[];
  /** A broken tag or comment: what stands after it may be missing here. */
  unclosed: boolean;
}

const cut = (text: string) => text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}…` : text;

/**
 * An address as `shown()` writes it, cut to a readable length but never
 * inside its site: a long site name must still end with the real site
 * (PANT-4066). For a mail address the domain is kept.
 */
function cutAddress(href: string, address: string): string {
  if (address.length <= MAX_SHOWN) return address;
  if (!URL.canParse(href)) {
    const site = /^[/\\]*[^/\\?#]*/.exec(address)![0]; // Without a scheme, such as `//site/x` or `site/x`.
    return site + cut(address.slice(site.length));
  }
  const url = new URL(href);
  if (url.protocol === "mailto:") {
    const at = url.pathname.lastIndexOf("@");
    const local = url.pathname.slice(0, Math.max(at, 0));
    return `${local.length > MAX_SHOWN ? `${local.slice(0, MAX_SHOWN)}…` : local}${url.pathname.slice(Math.max(at, 0))}${cut(address.slice(url.pathname.length))}`;
  }
  const origin = url.host ? `${url.protocol}//${url.host}` : "";
  if (!origin || !address.startsWith(origin)) return cut(address);
  const rest = address.slice(origin.length);
  const room = Math.max(MAX_SHOWN - origin.length, 20);
  return `${origin}${rest.length > room ? `${rest.slice(0, room)}…` : rest}`;
}

function mailLink(label: string, href: string): MailLink {
  const address = shown(href);
  return { label: cut(label), shown: cutAddress(href, address), key: addressKey(address) ?? address, misleading: namesAnotherSite(label, href) };
}

const LINK_ATTRIBUTES = ["href", "xlink:href", "action", "formaction"];

/**
 * Addresses in the source, however broken or commented out it is. Mail
 * programs don't agree on how to read HTML, so what the parser skipped may
 * still be a link for one of them.
 */
function addressesInSource(html: string): string[] {
  const attributes = html.matchAll(/(?<=[\s"'/])(?:(?:xlink:)?href|(?:form)?action)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*))/gi);
  const found = [...attributes].map(([, double, single, bare]) => double ?? single ?? bare!);
  return withoutEntities(found).map((address) => address.trim()).filter((address) => URL.canParse(address) || /^[/\\]{2}/.test(address));
}

/** Elements whose content is not read as HTML, up to their closing tag. */
const RAW = /^(?:script|style|title|textarea|xmp|iframe|noembed|noframes|plaintext)$/i;

/** Whether a comment, a tag or a raw element is never closed, or read in another way by browsers, with words after it. Quotes count as in a browser: only after a `=`. */
function hidesItsEnd(html: string): boolean {
  const next = /<!--|<\/?([a-z][^\s/>]*)|<[!?/]/gi;
  for (let found = next.exec(html); found; found = next.exec(html)) {
    const start = next.lastIndex;
    const words = (from: number) => /[\p{L}\p{N}]/u.test(html.slice(from));
    const after = (end: RegExp, from: number) => { end.lastIndex = from; return end.test(html) ? end.lastIndex : -1; };
    if (!found[1]) {
      // `<!-->` is a whole comment, and `<!`, `<?` or `</` without a name is one up to the next `>`.
      const end = found[0] === "<!--" ? Math.max(after(/-?>/y, start), 0) || after(/--!?>/g, start) : after(/>/g, start);
      // Our parser drops what follows `<!>`, `<![CDATA[` and `<!-- --!>`, and browsers show it.
      const odd = found[0] === "<!--" ? html[end - 2] === "!" : found[0] === "<!" && /^(?:>|\[CDATA\[)/i.test(html.slice(start, start + 7));
      if (end < 0 || odd) return words(Math.max(end, start));
      next.lastIndex = end;
      continue;
    }
    let at = start;
    while (at < html.length && html[at] !== ">") {
      const quote = html[at] === "=" ? /\s*(["'])/y : undefined;
      const open = quote ? after(quote, at + 1) : -1;
      if (open < 0) { at++; continue; }
      const close = html.indexOf(html[open - 1]!, open);
      if (close < 0) return words(open);
      at = close + 1;
    }
    if (at >= html.length) return words(start);
    next.lastIndex = at + 1;
    // Our parser ends a closing tag at the first `>`, also inside quotes.
    if (found[0][1] === "/" && html.slice(start, at).includes(">")) return words(at + 1);
    if (found[0][1] === "/" || !RAW.test(found[1])) continue;
    if (html[at - 1] === "/") return words(at + 1); // Browsers don't take `<style/>` as closed.
    const end = after(new RegExp(`</${found[1]}(?=[\\s/>])`, "gi"), at + 1);
    if (end < 0) return words(at + 1);
    const close = end - found[1].length - 2;
    // Our parser reads tags inside an `<iframe>` and the like, and browsers don't.
    if (!/^(?:script|style|title|textarea)$/i.test(found[1]) && html.slice(at + 1, close).includes("<")) return words(end);
    next.lastIndex = close;
  }
  return false;
}

export function readHtmlMail(html: string): HtmlMail {
  const links: MailLink[] = [];
  const unclosed = hidesItsEnd(html);
  /** Links that have no place in the text. `files`: what the mail only loads. */
  const unplaced = (files: string[] = []) => {
    const known = new Set([...links.map(({ key }) => key), ...files.map((href) => mailLink("", href).key)]);
    const others = addressesInSource(html).map((href) => mailLink("", href)).filter(({ key }) => !known.has(key) && known.add(key));
    links.push(...others);
    return others.map(({ shown: address }) => ` [another link opens ${address}]`).join("");
  };
  try {
    const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    document.querySelectorAll("script, style").forEach((element) => element.remove());
    const words = htmlToText(document.toString());
    const files = [...document.querySelectorAll("link[href], base[href]")].map((element) => element.getAttribute("href")!.trim());
    const base = document.querySelector("base[href]")?.getAttribute("href")!.trim().replace(/^[/\\]{2}/, "https://") ?? "";
    for (const element of document.querySelectorAll("a, area, form, button, input")) {
      for (const attribute of LINK_ATTRIBUTES) {
        const written = element.getAttribute(attribute)?.trim();
        if (!written) continue;
        const href = !URL.canParse(written) && URL.canParse(written, base) ? new URL(written, base).href : written;
        if (href.startsWith("#")) continue;
        const label = element.textContent!.replace(/\s+/g, " ").trim();
        const link = mailLink(label, href);
        links.push(link);
        if (addressKey(label) !== link.key) element.after(document.createTextNode(` [opens ${link.shown}]`));
      }
    }
    const text = htmlToText(document.toString());
    return { text: text + unplaced(files), words, links, unclosed };
  } catch {
    const words = htmlToText(html);
    return { text: `[GigRadar could not read the links in this mail. Open the thread to see them.]\n${words}${unplaced()}`, words, links, unclosed };
  }
}

/** Whether two versions of one mail say the same, apart from addresses, signs and spaces. */
export function sameWords(one: string, other: string): boolean {
  const bare = (text: string) => text.replace(/\[image:[^\]]*\]|\b(?:https?|mailto):[^\s>\])]+/gi, "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  return bare(one) === bare(other);
}
