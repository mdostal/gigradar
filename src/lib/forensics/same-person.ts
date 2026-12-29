// When two spellings are surely one mailbox, profile or company, for the scam
// marks (PANT-3743). A mark that catches somebody else does harm too, so what
// could be two people stays two.
import { domainToASCII } from "node:url";
import { isConsumerEmailDomain } from "./counterparty-vet.js";

/** Cyrillic and Greek letters that look like a Latin one in common fonts, in small letters. */
const LOOK_ALIKES = new Map(Object.entries({
  а: "a", в: "b", е: "e", ё: "e", һ: "h", і: "i", ї: "i", ј: "j", к: "k", ӏ: "l", м: "m", н: "h", о: "o", р: "p", с: "c", ԁ: "d", ԛ: "q", ѕ: "s", т: "t", у: "y", ѵ: "v", ԝ: "w", х: "x",
  α: "a", β: "b", ε: "e", ζ: "z", η: "n", ι: "i", κ: "k", μ: "m", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x", ϲ: "c", ϳ: "j",
}));
/** Capitals that look like another Latin letter than their small form does. */
const LOOK_ALIKE_CAPITALS = new Map(Object.entries({ Η: "h", Μ: "m", Ν: "n", Υ: "y" }));

/**
 * One form for the same letters: composed, without invisible signs, and with
 * look-alike letters as Latin ones. Only in a word that also has a Latin
 * letter: a word wholly in Cyrillic or Greek is a real word.
 */
export function plainLetters(text: string): string {
  return text.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/[\p{L}\p{M}\p{N}]+/gu, (word) => !/\p{Script=Latin}/u.test(word) ? word
    : [...word].map((letter) => LOOK_ALIKE_CAPITALS.get(letter) ?? LOOK_ALIKES.get(letter.toLowerCase()) ?? letter).join("")).toLowerCase();
}

/** The address in the form its provider files it under, with and without the `+tag`. */
function mailbox(address: string): { full: string; base: string } | undefined {
  const [, name, tag = "", host] = /^([^@+]+)(\+[^@]*)?@([^@]+)$/.exec(address) ?? [];
  if (!name || !host) return undefined;
  const domain = host === "googlemail.com" ? "gmail.com" : host;
  // Gmail ignores dots in the name.
  const base = `${domain === "gmail.com" ? name.replaceAll(".", "") : name}@${domain}`;
  return { base, full: isConsumerEmailDomain(domain) ? base : base.replace("@", () => `${tag}@`) };
}

/**
 * Whether mail to `address` reaches the marked mailbox. A tag on the marked
 * address itself counts, except at the big mail providers: a relay such as
 * `reply+abc@` gives every person their own.
 */
export function sameMailbox(address: string, marked: string): boolean {
  const [one, other] = [mailbox(address), mailbox(marked)];
  return address === marked || Boolean(one && other && (one.full === other.full || one.base === other.full));
}

/** Whether the address is at the marked company's domain. */
export function atDomain(address: string, domain: string): boolean {
  const marked = domain.trim().toLowerCase();
  return address.endsWith(`@${domainToASCII(marked) || marked}`);
}
