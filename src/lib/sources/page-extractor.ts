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
