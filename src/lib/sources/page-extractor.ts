import { parseHTML } from "linkedom";

export interface PageExtractor<Row> {
  script: string;
  parse(html: string): Row[];
}

/** Use one standalone DOM reader in a live browser or on inert saved HTML. */
export function pageExtractor<Row, Args extends unknown[]>(
  extract: (doc: Document, ...args: Args) => Row[],
  ...args: Args
): PageExtractor<Row> {
  const serializedArgs = args.map((value) => `, ${JSON.stringify(value)}`).join("");
  return {
    script: `(${extract.toString()})(document${serializedArgs})`,
    parse: (html) => extract(parseHTML(html).document as unknown as Document, ...args),
  };
}

/** Reject error pages before reading stale cards or prefilled sign-in controls. */
const checkBoardPage = (doc: Document): void => {
  const text = (doc.documentElement?.innerText ?? "").replace(/\s+/g, " ").trim();
  const headings = [doc.title, ...Array.from(doc.querySelectorAll("h1,h2,[role=alert],[role=dialog]"),
    (node) => node.textContent?.trim() ?? "")];
  if (headings.some((line) => /^(?:404\b|not found\b|sign in$|log in$|login$)/i.test(line))
    || doc.querySelector('input[type="password"]')
    || /\b(?:(?:page|route) (?:was )?not found|this page (?:could not|couldn't) be found)\b/i.test(text)
    || /\b(?:sign in|log in|login|sign-in) (?:to|with|required)|\bplease (?:sign in|log in)\b/i.test(text)
    || /^(?:404|not found|sign in|log in|login)$/i.test(text)) {
    throw new Error("Board unavailable: missing page or sign-in required");
  }
};

export function checkedBoardExtractor<Row, Args extends unknown[]>(
  extract: (doc: Document, ...args: Args) => Row[],
  ...args: Args
): PageExtractor<Row> {
  const extractor = pageExtractor(extract, ...args);
  return {
    script: `((${checkBoardPage.toString()})(document), ${extractor.script})`,
    parse(html) {
      const doc = parseHTML(html).document as unknown as Document;
      checkBoardPage(doc);
      return extract(doc, ...args);
    },
  };
}
