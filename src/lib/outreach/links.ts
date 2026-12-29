// Links in outreach that show one address and open another (PANT-3743): refused in a
// draft, and written out in a mail the owner reads before deciding.
import { defaultTreeAdapter, parse, parseFragment, type DefaultTreeAdapterTypes as Tree } from "parse5";
import { HAS_WORDS, hiddenElement, stylesShowText, type HiddenElement } from "./css.js";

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
  const { childNodes } = parseFragment(values.map((value) => `<i title="${value.replaceAll('"', "&quot;")}"></i>`).join(""));
  return childNodes.map((node) => (node as Tree.Element).attrs[0]!.value);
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
const SITE_WITH_NAME = /^[^@/\\?#]*[a-z0-9-]\.(?:xn--[a-z0-9-]+|[a-z]{2,})\.?@(?=[^@/\\?#:]*\.)[^@/\\?#:]+(?::\d|[/\\][^\s]|[?#][a-z0-9])/i;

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
  if (url.protocol === "mailto:") {
    // Who else gets the mail comes first, so that a long subject can't push it out of what is shown (#771).
    const fields = url.search.slice(1).split("&").filter(Boolean);
    const recipient = (field: string) => /^(?:to|cc|bcc)=/i.test(field);
    const ordered = [...fields.filter(recipient), ...fields.filter((field) => !recipient(field))];
    return `${url.pathname}${fields.some(recipient) ? `?${ordered.join("&")}` : ""}`;
  }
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
  /** Texts in attributes, such as the description of a picture. */
  extras: string[];
  /** Everything that opens an address. */
  links: MailLink[];
  /** A tag, comment or script is never closed, something in it is not ordinary for a mail, or GigRadar gave up on the mail: some of it may be missing here. */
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

/** Attributes that a program can show as text. */
const TEXT_ATTRIBUTES = ["value", "label", "placeholder", "alt", "title"];

/**
 * What may still be read of one mail, in characters. All its parts share it, so
 * many small parts cost no more than one large one. Ordinary mails stay far
 * below. When something is used up, the mail gets a note.
 */
export interface Work {
  /** The HTML. */
  html: number;
  /** The values of attributes, counted again where they overlap. */
  values: number;
  /** The selectors of styles, counted again for every element they are compared with. */
  compared: number;
}
export const workForOneMail = (): Work => ({ html: 1_000_000, values: 5_000_000, compared: 20_000_000 });
/** How much is compared at most to find texts in the shown one: the length of both, multiplied. Beyond it they count as missing. */
const MAX_SEARCHED = 10_000_000_000;

/**
 * The values of these attributes in the source, however broken or commented
 * out it is. Mail programs don't agree on how to read HTML, so what the parser
 * skipped may still count for one of them. Matches may overlap: a quote can
 * open a value for one program and close it for another. Throws when a hostile
 * mail nests them so deep that reading them would take minutes.
 */
function valuesInSource(html: string, names: string[], work: Work): string[] {
  const attributes = html.matchAll(new RegExp(String.raw`(?<=[\s"'/])(?=(?:${names.join("|")})\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*)))`, "gi"));
  const values: string[] = [];
  for (const [, double, single, bare] of attributes) {
    const value = double ?? single ?? bare!;
    if ((work.values -= value.length) < 0) throw new Error("The attributes of this mail are nested too deep.");
    values.push(value);
  }
  return withoutEntities(values).map((value) => value.trim());
}

const addressesInSource = (html: string, work: Work) =>
  valuesInSource(html, LINK_ATTRIBUTES, work).filter((address) => URL.canParse(address) || /^[/\\]{2}/.test(address));

/** The texts without the hints that Outlook puts on links, when a link of the mail opens the same address, directly or behind Outlook's protection. */
function withoutLinkHints(texts: string[], links: MailLink[]): string[] {
  let opened: Set<string | undefined> | undefined;
  return texts.filter((text) => {
    const address = /^Original URL: (\S+?)\.?(?: Click (?:or tap if you trust this|to follow) link\.)?$/.exec(text)?.[1];
    const key = address && addressKey(address);
    if (!key) return true;
    opened ??= new Set(links.flatMap((link) => {
      const url = URL.canParse(`https://${link.key}`) ? new URL(`https://${link.key}`) : undefined;
      return [link.key, url?.hostname.endsWith(".safelinks.protection.outlook.com") ? addressKey(url.searchParams.get("url") ?? "") : undefined];
    }));
    return !opened.has(key);
  });
}

/** The texts that do not stand in the shown one as they are. */
export function notIn(shownText: string, texts: string[]): string[] {
  const spaced = (text: string) => ` ${text.replace(/[\s[\]"'()<>]+/g, " ").trim()} `;
  const all = spaced(shownText);
  const length = texts.reduce((sum, text) => sum + text.length, 0);
  return texts.length > MAX_REPEATS || length * all.length > MAX_SEARCHED ? texts : texts.filter((text) => !all.includes(spaced(text)));
}

// The mail is read with a parser that follows the HTML standard, and its text is taken
// from the parsed tree. Reading HTML with patterns lost text three times (#770).

/** Elements that stand inside a line. All others, also unknown ones, have a space around them. */
const INLINE = new Set("a abbr acronym b bdi bdo big cite code data del dfn em font i ins kbd label mark nobr q s samp small span strike strong time tt u var wbr".split(" "));
/**
 * What ordinary mails are made of, and what is read here in full. Everything
 * else always gives a note (#770): programs show it in different ways, read it
 * in another way than our parser, or load it from somewhere else.
 */
const ORDINARY = new Set([...INLINE, ...(
  "html head body title meta link base style script div p br hr center pre address blockquote h1 h2 h3 h4 h5 h6 ul ol li dl dt dd sub sup o:p " +
  "table caption colgroup col thead tbody tfoot tr td th img picture source map area section article header footer main nav aside figure figcaption"
).split(" ")]);
["bdo", "data", "label"].forEach((name) => ORDINARY.delete(name));
/** What browsers hide although it may hold words. The other hidden elements are empty, or always give a note. */
const HIDDEN = new Set(["head", "title", "style", "script"]);
/** What an icon is drawn with. */
const DRAWING = new Set("svg g path circle ellipse rect line polyline polygon defs use symbol lineargradient radialgradient stop clippath mask title".split(" "));
/** How many texts are looked up in the shown one. */
const MAX_REPEATS = 1_000;
/** Ordinary mails stay far below these. Beyond them a hostile one could take minutes. */
const MAX_TAG = 50_000;
const MAX_ELEMENTS = 100_000;
const MAX_DEPTH = 1_000;
/** What Outlook doesn't show of the text only it shows: its settings, styles and scripts. */
const OUTLOOK_HIDDEN = new Set(["script", "style", "template", "xml"]);
const EMOJI_ONLY = /^[\p{Extended_Pictographic}\p{Emoji_Component}\u200d\ufe0f\s]+$/u;
/** The title of an icon that the text can show without a note: a name such as `LinkedIn`. */
const PLAIN_ICON = /^[\p{L}\p{M}' &.-]{1,40}$/u;
/** How many icons may have a name shown without a note. Beyond it a hostile mail could hide words in them. */
const MAX_ICON_TITLES = 100;

/** The parsed mail. Throws when it is too large or too deep, or when browsers would show none of its text. */
function parseMail(html: string, work: Work): { document: Tree.Document; endsIn: Set<string> } {
  // A picture written into the mail (`data:`) is long, but it is no text (#771).
  const tooLong = ([tag]: RegExpMatchArray) => tag.length > MAX_TAG && tag.replace(/data:[\w/+.-]*(?:;[\w=.-]+)*,[\w+/=%\s-]*/gi, "").length > MAX_TAG;
  if ((work.html -= html.length) < 0 || [...html.matchAll(/<[^<>]*/g)].some(tooLong)) throw new Error("The mail is too large.");
  let elements = 0;
  const endsIn = new Set<string>();
  const depth = new WeakMap<object, number>();
  const under = (parent: Tree.ParentNode, node: object) => {
    const level = (depth.get(parent) ?? 0) + 1;
    if (level > MAX_DEPTH) throw new Error("The mail is too deep.");
    depth.set(node, level);
    if ("content" in node) depth.set(node.content as object, level);
  };
  const document = parse(html, {
    scriptingEnabled: false, sourceCodeLocationInfo: true,
    onParseError: ({ code }) => { if (code.startsWith("eof-in-")) endsIn.add(code); },
    treeAdapter: {
      ...defaultTreeAdapter,
      createElement(...args) {
        if (++elements > MAX_ELEMENTS) throw new Error("The mail has too many elements.");
        return defaultTreeAdapter.createElement(...args);
      },
      appendChild(parent, node) { under(parent, node); defaultTreeAdapter.appendChild(parent, node); },
      insertBefore(parent, node, next) { under(parent, node); defaultTreeAdapter.insertBefore(parent, node, next); },
    },
  });
  const root = document.childNodes.find((node) => node.nodeName === "html") as Tree.Element;
  if (root.childNodes.some((node) => node.nodeName === "frameset")) throw new Error("The mail only has frames.");
  return { document, endsIn };
}

export function readHtmlMail(source: string, work: Work): HtmlMail {
  const html = source.replace(/\r\n?/g, "\n");
  const links: MailLink[] = [];
  /** Links that have no place in the text. `files`: what the mail only loads. */
  const unplaced = (files: string[] = []) => {
    const known = new Set([...links.map(({ key }) => key), ...files.map((href) => mailLink("", href).key)]);
    const others = addresses.map((href) => mailLink("", href)).filter(({ key }) => !known.has(key) && known.add(key));
    links.push(...others);
    return others.map(({ shown: address }) => ` [another link opens ${address}]`).join("");
  };
  const collapse = (parts: string[]) => parts.join("").replace(/\s+/g, " ").trim();
  let addresses: string[] = [];
  let extras: string[] = [];
  let parsed: ReturnType<typeof parseMail>;
  try {
    addresses = addressesInSource(html, work);
    extras = [...new Set(valuesInSource(html, TEXT_ATTRIBUTES, work).map((value) => collapse([value])).filter((value) => HAS_WORDS.test(value)))];
    parsed = parseMail(html, work);
  } catch {
    const words = collapse([html.replace(/<[^<>]*>/g, " ")]);
    return { text: `[GigRadar could not read this mail in full. Open the thread to read it.]\n${words}${unplaced()}`, words, extras, links, unclosed: true };
  }

  const words: string[] = [];
  const text: string[] = [];
  const files: string[] = [];
  let unclosed = parsed.endsIn.has("eof-in-tag");
  let base: string | undefined;
  const say = (part: string) => { words.push(part); text.push(part); };
  const attribute = (element: Tree.Element, name: string) =>
    element.attrs.find((attr) => (attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name) === name)?.value.trim();
  /** What is not shown because it is never closed: programs may disagree on where it ends. */
  const leaveOut = (content: string, closed: boolean) => { if (!closed && HAS_WORDS.test(content)) unclosed = true; };
  const bases = (node: Tree.ParentNode) => {
    for (const child of node.childNodes) {
      if (child.nodeName === "base") base ??= attribute(child as Tree.Element, "href")?.replace(/^[/\\]{2}/, "https://");
      if ("childNodes" in child) bases(child);
    }
  };
  bases(parsed.document);

  /** An element that shows nothing in any program: without content, and without anything to load or to show in its attributes. */
  const empty = (node: Tree.Element) => !("content" in node && (node.content as Tree.DocumentFragment).childNodes.length)
    && node.attrs.every(({ name }) => ["id", "class", "style"].includes(name)) && node.childNodes.every((child) => "value" in child && !child.value.trim());
  /** Only drawn, without any words, also in comments. */
  const drawn = (node: Tree.ChildNode): boolean => "value" in node ? !HAS_WORDS.test(node.value) : "data" in node ? !HAS_WORDS.test(node.data)
    : "tagName" in node && DRAWING.has(node.tagName.toLowerCase()) && node.namespaceURI.endsWith("/svg") && node.childNodes.every(drawn);
  /** The title of an icon, or "" when it has none. Undefined when it is no icon. */
  const iconTitle = (node: Tree.Element): string | undefined => {
    const [title, ...others] = node.childNodes.filter((child) => !drawn(child));
    if (node.tagName !== "svg" || others.length) return undefined;
    if (!title) return "";
    const text = title.nodeName === "title" ? (title as Tree.Element).childNodes : [];
    return text.length === 1 && "value" in text[0]! ? collapse([text[0].value]) : undefined;
  };
  const icons = new Set<string>();
  let iconCount = 0;
  const outlookTexts: string[] = [];
  /** The words in `<!--[if mso]>…<![endif]-->`, which only Outlook shows, also in its drawings (`<v:textbox>`) (#771). Its settings (`<xml>`) and styles are no text. */
  const outlookOnly = (comment: string) => {
    const inner = /^\[if [^\]]*\]>([\s\S]*?)<!\[endif\]$/i.exec(comment)?.[1];
    if (!inner || !HAS_WORDS.test(inner)) return "";
    const parts: string[] = [];
    const walk = (node: Tree.ChildNode) => {
      if ("value" in node) parts.push(node.value);
      else if ("tagName" in node && !OUTLOOK_HIDDEN.has(node.tagName)) {
        if (!INLINE.has(node.tagName)) parts.push(" ");
        node.childNodes.forEach(walk);
        if (!INLINE.has(node.tagName)) parts.push(" ");
      }
    };
    parseFragment(inner).childNodes.forEach(walk);
    const found = collapse(parts);
    return HAS_WORDS.test(found) ? found : "";
  };
  const sheets: string[] = [];
  const ownStyles: { css: string; hidden: boolean }[] = [];
  const hidden: HiddenElement[] = [];
  let loadsStyles = false;
  const styles = (node: Tree.ParentNode) => {
    for (const child of node.childNodes) {
      if (!("tagName" in child)) continue;
      const isHidden = HIDDEN.has(child.tagName);
      const style = attribute(child, "style");
      if (style) ownStyles.push({ css: style, hidden: isHidden });
      if (isHidden) hidden.push(hiddenElement(child.tagName, child.attrs));
      if (child.tagName === "style") sheets.push(child.childNodes.map((text) => "value" in text ? text.value : "").join(""));
      if (child.tagName === "link" && /(?:^|\s)stylesheet(?:\s|$)/i.test(attribute(child, "rel") ?? "")) loadsStyles = true;
      styles(child);
    }
  };
  styles(parsed.document);

  const read = (node: Tree.ChildNode, parent: string) => {
    if ("value" in node) return say(node.value);
    if ("data" in node) {
      if (node.data.startsWith("[CDATA[") && HAS_WORDS.test(node.data)) unclosed = true;
      const outlook = outlookOnly(node.data);
      if (outlook) { outlookTexts.push(outlook); text.push(` [Only Outlook shows: ${outlook}] `); }
      const end = node.sourceCodeLocation!.endOffset;
      return leaveOut(node.data, end < html.length || (html.endsWith(">") && !parsed.endsIn.has("eof-in-comment")));
    }
    if (!("tagName" in node)) return;
    const name = node.tagName;
    if (!unclosed && !(ORDINARY.has(name) && node.namespaceURI.endsWith("/xhtml")) && !empty(node)) {
      const icon = iconTitle(node);
      if (icon) { icons.add(icon); iconCount++; }
      if (icon !== undefined) return;
      unclosed = true;
    }
    if (name === "script" || name === "style" || (name === "title" && parent === "head")) {
      const { startTag, endTag } = node.sourceCodeLocation ?? {};
      return leaveOut(startTag ? html.slice(startTag.endOffset) : "", Boolean(endTag));
    }
    if (name === "link" || name === "base") files.push(attribute(node, "href") ?? "");
    // An emoji drawn as a picture is a word of the mail (#771). Other descriptions are listed with the extras.
    const alt = name === "img" ? collapse([attribute(node, "alt") ?? ""]) : "";
    if (alt && EMOJI_ONLY.test(alt)) say(alt);
    const block = !INLINE.has(name);
    if (block) say(" ");
    const start = words.length;
    for (const child of node.childNodes) read(child, name);
    if (/^(?:a|area|form|button|input)$/.test(name)) {
      for (const written of LINK_ATTRIBUTES.map((key) => attribute(node, key))) {
        if (!written) continue;
        const href = !URL.canParse(written) && URL.canParse(written, base) ? new URL(written, base).href : written;
        if (href.startsWith("#")) continue;
        const label = collapse(words.slice(start));
        const link = mailLink(label, href);
        links.push(link);
        if (addressKey(label) !== link.key) text.push(` [opens ${link.shown}]`);
      }
    }
    if (block) say(" ");
  };
  for (const node of parsed.document.childNodes) read(node, "");
  // The title of an icon only repeats what stands next to it. If not, it is shown, with a note.
  // A short name, such as a social media logo, is shown without a note. It counts as words, so a plain version without it gets one (#771).
  const news = notIn(collapse(words), [...icons]);
  const named = iconCount <= MAX_ICON_TITLES ? news.filter((icon) => PLAIN_ICON.test(icon) && icon.split(" ").length <= 3) : [];
  const others = news.filter((icon) => !named.includes(icon));
  if (named.length) { words.push(` ${named.join(" ")} `); text.push(` [icons: ${named.join(", ")}]`); }
  if (others.length) { unclosed = true; say(` ${others.join(" ")}`); }
  // Outlook's own version of a button repeats its label. Only what the mail doesn't say anyway counts as more words.
  // Whole words only, so `9876` is not found inside `98765`.
  const wordList = (text: string) => ` ${Array.from(text.toLowerCase().matchAll(WORD), ([word]) => word).join(" ")} `;
  const said = outlookTexts.length ? wordList(collapse(words)) : "";
  for (const outlook of outlookTexts) if (!said.includes(wordList(outlook))) words.push(` ${outlook} `);
  if (loadsStyles || stylesShowText(sheets, ownStyles, hidden, work)) unclosed = true;
  extras = withoutLinkHints(extras, links);
  const more = notIn(collapse(words), extras).map((extra) => ` [also says: ${extra}]`).join("");
  return { text: collapse(text) + more + unplaced(files), words: collapse(words), extras, links, unclosed };
}

// --- Two versions of one mail --------------------------------------------------

/**
 * An address in a text, with or without `https://`. The name before an `@`
 * only starts where a name can start, so a long run of signs is read once
 * and not again from each of them (#771).
 */
const WRITTEN_ADDRESS = /(?:https?|ftp|mailto):[^\s<>\])]+|(?:(?<![^\s<>()[\]"'@:/])[^\s<>()[\]"'@:/]{1,64}@|(?<![\p{L}\p{N}.@-]))(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}(?![\p{L}\p{N}-])(?:[:/?#][^\s<>\])]*)?/giu;
/**
 * A number with its sign and its points (also `.50`), a word, a currency or
 * percent sign, an emoji, signs that turn the direction of the text, or a
 * sign of arithmetic between two numbers (#771).
 */
const WORD = /(?<![\p{L}\p{N}])[-\u2212+]?(?:[.,](?=\p{N}))?\p{N}+(?:[.,:]\p{N}+)*|[\p{L}\p{M}\p{N}]+|[\p{Sc}%]|[\u202a-\u202e\u2066-\u2069]+|\p{Extended_Pictographic}|(?<=\p{N}[ \t]{0,3})[-\u2212\u2013+=\u00d7\u00f7*/](?=[ \t]{0,3}[-\u2212]?\p{N})/gu;
const OPERATOR = /^[-\u2212\u2013+=\u00d7\u00f7*/]$/;

/** All words and numbers in their order. Spaces, capitals and punctuation make no difference, except inside and between numbers. */
function wordsOf(text: string): string {
  const plain = (/[.:]/.test(text) ? text.replace(WRITTEN_ADDRESS, " ") : text).replace(/(?![\u202a-\u202e\u2066-\u2069])\p{Cf}/gu, "").normalize("NFC").toLowerCase();
  let all = "";
  let last = "";
  for (const [match] of plain.matchAll(WORD)) {
    const word = OPERATOR.test(match) ? `\u00ab${match.replace(/[\u2212\u2013]/, "-")}\u00bb` : match;
    all += /\p{N}$/u.test(last) && /^[-\u2212+.,\p{N}]/u.test(word) ? ` ${word}` : word;
    last = word;
  }
  return all.replaceAll("\u2212", "-");
}

/**
 * Whether the shown text says the same as another version of the mail. Every
 * address that the other one shows has to be in it too. What programs add to
 * a plain text makes no difference: addresses, `[image: …]`, `[1]` for a link
 * and the numbers of a list.
 */
export function saysTheSame(shownText: string, other: string): boolean {
  // The addresses of the other version stand in the shown text too, in the same order (#771).
  const shownAddresses = (shownText.match(WRITTEN_ADDRESS) ?? []).map((address) => new Set([address, ...addressesIn(address)]));
  let at = 0;
  for (const address of other.match(WRITTEN_ADDRESS) ?? []) {
    // A label such as `site.example/long/pa…` shows the start of an address.
    const start = /(?:\u2026|\.{3})$/.test(address) ? [...addressesIn(address.replace(/(?:\u2026|\.{3})$/, ""))] : [];
    const keys = [address, ...addressesIn(address)];
    const matches = (known: Set<string>) => keys.some((key) => known.has(key)) || start.some((key) => [...known].some((full) => full.length > key.length && full.startsWith(key)));
    // Read forward only: the search goes over the shown addresses once (#771).
    while (at < shownAddresses.length && !matches(shownAddresses[at]!)) at++;
    if (at === shownAddresses.length) return false;
  }
  const words = wordsOf(other);
  const pictures = shownText.replace(/\[(?:image|cid):[^[\]]*\]/gi, " ");
  // A plain version writes a picture as `[image: its description]`, which the formatted version counts as words.
  const described = shownText.replace(/\[(?:image|cid):\s*/gi, "[");
  const unnumbered = (text: string) => text.replace(/\[\d{1,3}\]|^[ \t>]*\d{1,3}[.)](?=\s)/gm, " ");
  const numbers = unnumbered(pictures);
  // Outlook writes a picture as its description in brackets, such as `[LinkedIn Profile]`.
  const bracketed = numbers.replace(/\[[^[\]\n]{1,200}\]/g, " ");
  // Each form is read once: a hostile mail of a million signs takes a moment for each (#771).
  return [...new Set([shownText, described, unnumbered(described), pictures, numbers, bracketed])].some((text) => wordsOf(text) === words);
}
