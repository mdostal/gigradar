/**
 * Whether the styles of a mail can show text that is not in its HTML (#770).
 * This doesn't work out what a style does. It says yes for everything that
 * could show words, and for styles it can't read.
 */

/** Letters and digits, also circled ones and those that flags are made of. */
export const HAS_WORDS = /[\p{Alphabetic}\p{N}\p{RI}]/u;

/**
 * All properties that show a text of their own, without `-webkit-` and the
 * like. Checked in December 2026 against every property in the CSS drafts of
 * the W3C (github.com/w3c/webref) that takes a string or a content list. Left
 * out are those whose string is no text on screen, such as `font-family` and
 * `grid-template-areas`, and `text-align`, which only looks for its string.
 */
const TEXT_PROPERTIES = new Set(("content quotes list-style list-style-type text-overflow hyphenate-character text-emphasis text-emphasis-style " +
  "string-set block-ellipsis line-clamp bookmark-label").split(" "));
/** They load more styles, or make list signs out of any text. */
const TEXT_RULES = new Set(["import", "counter-style"]);
/** They can bring back an element that browsers hide, such as a script. */
const REVEALING = new Set(["display", "visibility", "all"]);
const STILL_HIDDEN = new Set(["none", "hidden", "collapse", "important"]);
/** How often a rule is compared with a hidden element. Ordinary mails stay far below. */
const MAX_COMPARED = 1_000_000;

/** An element that browsers hide, with its attributes in lower case. */
export interface HiddenElement { name: string; attributes: Map<string, string> }

interface Token { type: "name" | "at" | "hash" | "string" | "url" | "space" | "sign"; text: string }

const ESCAPE = String.raw`\\(?:[0-9a-f]{1,6}[ \t\n]?|[^\n0-9a-f])`;
const NAME = String.raw`(?:[\w-]|[^\x00-\x7f]|${ESCAPE})+`;
/** Comments, `<!--` and `-->`, strings, names with an `@` or `#` before them, spaces, and any other sign. */
const TOKEN = new RegExp(String.raw`\/\*[^]*?\*\/|<!--|-->|"((?:[^"\\\n]|\\[^])*)"|'((?:[^'\\\n]|\\[^])*)'|([@#]?)(${NAME})|(\s+)|[^]`, "giu");
/** The rest of `url(…)` without quotes, which may hold any sign. */
const BARE_URL = /\(\s*(?!["'\s])(?:[^)\\]|\\[^])*\)/y;
const QUOTED_URL = /\(\s*["']/y;

const unescaped = (text: string) => text.replace(/\\(?:([0-9a-f]{1,6})[ \t\n]?|\n|([^]))/giu, (_, code?: string, sign?: string) => {
  const point = code ? parseInt(code, 16) : 0;
  return code ? (point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : "\ufffd") : sign ?? "";
});

/** The parts of a style without its comments. Throws when a part is never closed, or can't be read. */
function* tokensOf(css: string): Generator<Token> {
  TOKEN.lastIndex = 0;
  const source = css.replace(/\r\n?|\f/g, "\n");
  let at = 0;
  while (at < source.length) {
    TOKEN.lastIndex = at;
    const [all, double, single, mark, name, space] = TOKEN.exec(source)!;
    at += all.length;
    const string = double ?? single;
    if (string !== undefined) yield { type: "string", text: unescaped(string) };
    else if (space) yield { type: "space", text: " " };
    else if (name) {
      const text = unescaped(name).toLowerCase();
      BARE_URL.lastIndex = QUOTED_URL.lastIndex = at;
      const bare = text === "url" && !mark && source[at] === "(" && !QUOTED_URL.test(source);
      const url = bare ? BARE_URL.exec(source) : null;
      if (bare && !url) throw new Error("This style can't be read.");
      at += url?.[0].length ?? 0;
      yield { type: url ? "url" : mark === "@" ? "at" : mark ? "hash" : "name", text };
    } else if (all.length === 1 || all.codePointAt(0)! > 0xffff) {
      if (/["'\\]/.test(all) || (all === "/" && source[at] === "*")) throw new Error("This style can't be read.");
      yield { type: "sign", text: all };
    }
  }
}

/** Whether a selector could mean this element. What isn't known, such as `:is(…)`, counts as yes. */
function couldMean(selector: Token[], element: HiddenElement): boolean {
  let fits = true;
  let depth = 0;
  let next = false; // After a space or a sign such as `>`, another element begins.
  for (let i = 0; i < selector.length; i++) {
    const { type, text } = selector[i]!;
    const before = selector[i - 1]?.type === "sign" ? selector[i - 1]!.text : "";
    if (type === "sign" && text === ")") { depth = Math.max(depth - 1, 0); continue; }
    if (type === "sign" && text === "(") { depth++; continue; }
    if (depth) continue;
    if (type === "sign" && text === ",") {
      if (fits) return true;
      fits = true; next = false;
      continue;
    }
    if (type === "space" || (type === "sign" && /[>+~|]/.test(text))) { next = true; continue; }
    if (next) { fits = true; next = false; }
    if (type === "hash") fits &&= element.attributes.get("id") === text;
    else if (type === "sign" && text === "[") {
      const inside: Token[] = [];
      while (++i < selector.length && !(selector[i]!.type === "sign" && selector[i]!.text === "]")) if (selector[i]!.type !== "space") inside.push(selector[i]!);
      const equals = inside.findIndex((token) => token.type === "sign" && token.text === "=");
      const name = inside.slice(0, equals < 0 ? undefined : equals).filter((token) => token.type === "name").at(-1)?.text ?? "";
      const value = element.attributes.get(name);
      const exact = equals > 0 && inside[equals - 1]!.type === "name";
      fits &&= value !== undefined && (!exact || value === inside[equals + 1]?.text.toLowerCase());
    } else if (type === "name" && before === ".") fits &&= (element.attributes.get("class") ?? "").split(/\s+/).includes(text);
    else if (type === "name" && before === ":") fits &&= !/^(?:before|after|first-line|first-letter)$/.test(text);
    else if (type === "sign" && text === ":" && before === ":") fits = false; // `::after` and the like never show the element itself.
    else if (type === "name") fits &&= text === element.name || /^(?:from|to|\d.*)$/.test(text); // `from` and `50%` are steps of an animation.
  }
  return fits;
}

/**
 * Whether these styles can show words of their own, or one of the hidden
 * elements. `sheets` are whole style sheets, `own` the `style` attributes.
 */
export function stylesShowText(sheets: string[], own: { css: string; hidden: boolean }[], hiddenElements: HiddenElement[]): boolean {
  const hidden = [...new Map(hiddenElements.map((element) => [JSON.stringify([element.name, ...element.attributes]), element])).values()];
  let room = MAX_COMPARED;
  const reveals = (selector: Token[] | boolean) => {
    if (typeof selector === "boolean") return selector;
    return hidden.some((element) => (room -= selector.length + 1) < 0 || couldMean(selector, element));
  };
  const showsText = (css: string, top: boolean) => {
    /** The selectors of the open blocks. A block such as `@media` takes that of the one around it. */
    const blocks: (Token[] | boolean)[] = [top];
    let part: Token[] = [];
    let property = "";
    let shows = false;
    let last: Token | undefined;
    for (const token of tokensOf(css)) {
      const { type, text } = token;
      if (type === "at" && TEXT_RULES.has(text)) return true;
      if (type === "sign" && /[{};]/.test(text)) {
        if (text === "{") blocks.push(part[0]?.type === "at" ? blocks.at(-1)! : part);
        if (text === "}" && blocks.length > 1) blocks.pop();
        part = []; property = ""; shows = false; last = undefined;
        continue;
      }
      if (part.length || type !== "space") part.push(token);
      if (shows && (type === "url" || (type === "string" && HAS_WORDS.test(text)) || (type === "sign" && text === "("))) return true;
      if (REVEALING.has(property) && type === "name" && !STILL_HIDDEN.has(text)) {
        if (reveals(blocks.at(-1)!)) return true;
        property = "";
      }
      if (type === "sign" && text === ":" && last?.type === "name") {
        property = last.text;
        shows ||= TEXT_PROPERTIES.has(property.replace(/^-[a-z]+-/, ""));
      }
      if (type !== "space") last = token;
    }
    return false;
  };
  try {
    return sheets.some((css) => showsText(css, false)) || own.some(({ css, hidden: revealed }) => showsText(css, revealed));
  } catch {
    return true;
  }
}
