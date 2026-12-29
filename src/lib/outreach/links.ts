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
  return [...label.normalize("NFKC").matchAll(NAMED_SITE)].some(([named]) => site(named) !== target);
}

/** Throws when a draft holds a link that a reader could take for another one. */
export function requireHonestLinks(text: string): void {
  const refuse = (why: string) => { throw new Error(`Outbound verification failed: ${why}. Write the plain address instead.`); };
  if (/<\/?a\b|\bhref\s*=/i.test(text)) refuse("an HTML link");
  for (const [, authority] of text.matchAll(/[a-z][a-z0-9+.-]*:[/\\]{2}([^\s/?#]*)/gi)) {
    if (authority!.includes("@")) refuse("an address with a name in front of the site");
    if (/[^\x00-\x7f]/.test(authority!) && /\p{L}/u.test(authority!.replace(/[\x00-\x7f]/g, ""))) refuse("an address whose site is not written in plain letters");
  }
  for (const [, label, address] of text.matchAll(/\[([^\][]*)\]\(\s*<?([^\s)>]+)/g)) {
    if (namesAnotherSite(label!, address!)) refuse("a link whose label names another address");
  }
}

/** The address as the owner reads it. The site always comes first, and a name in front of it is left out. */
function shown(href: string): string {
  if (!URL.canParse(href)) return href;
  const url = new URL(href);
  if (url.protocol === "mailto:") return url.pathname;
  return url.host ? `${url.protocol}//${url.host}${url.pathname}${url.search}${url.hash}` : url.href;
}

const plainly = (address: string) => address.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "");

export interface HtmlMail {
  /** The words, with the real address after every link that shows something else. */
  text: string;
  /** Only the words. */
  words: string;
  /** Links whose label names another site. */
  misleading: string[];
}

export function readHtmlMail(html: string): HtmlMail {
  try {
    const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    document.querySelectorAll("script, style").forEach((element) => element.remove());
    const words = htmlToText(document.toString());
    const misleading: string[] = [];
    for (const link of document.querySelectorAll("a[href], area[href]")) {
      const href = link.getAttribute("href")!.trim();
      const label = link.textContent!.replace(/\s+/g, " ").trim();
      if (!href || href.startsWith("#") || plainly(label) === plainly(shown(href))) continue;
      const address = shown(href);
      const target = address.length > MAX_SHOWN ? `${address.slice(0, MAX_SHOWN)}…` : address;
      if (namesAnotherSite(label, href)) misleading.push(`"${label.slice(0, MAX_SHOWN)}" opens ${target}`);
      link.after(document.createTextNode(` [opens ${target}]`));
    }
    return { text: htmlToText(document.toString()), words, misleading };
  } catch {
    const words = htmlToText(html);
    return { text: `[GigRadar could not read the links in this mail. Open the thread to see them.]\n${words}`, words, misleading: [] };
  }
}

/** Whether two versions of one mail say the same, apart from addresses, signs and spaces. */
export function sameWords(one: string, other: string): boolean {
  const bare = (text: string) => text.replace(/\[image:[^\]]*\]|\b(?:https?|mailto):[^\s>\])]+/gi, "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  return bare(one) === bare(other);
}
