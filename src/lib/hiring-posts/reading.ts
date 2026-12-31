// A reading says what a hiring post is: who hires, for which role, on what
// terms. The agent reads; this module only checks its proof against the text.
// It holds no phrase rules and calls no model.
import { z } from "zod";
import { sanitizeBoardText } from "../board-mcp/untrusted.js";

const fact = z.string().trim().min(1).max(200).nullable();

export const ReadingSchema = z.object({
  intent: z.enum(["hiring", "offering", "seeking", "recruiter", "other", "unclear"])
    .describe("hiring: needs someone and picks them. offering: sells a service. seeking: looks for work. recruiter: fills a role for someone else."),
  hiresFor: z.enum(["own-company", "for-others", "unknown"]),
  roleId: fact.describe("The `id` of the matching entry in `roles` (list_hiring_posts), or null when none matches."),
  company: fact.describe("The hiring company if the post names it, else null."),
  contactWish: z.enum(["message", "comment", "email", "form", "unknown"]),
  pay: z.enum(["paid", "equity-only", "unknown"]),
  country: fact.describe("The country the post limits the hire to, spelled as in `countries` (list_hiring_posts), else null."),
  quotes: z.array(z.object({
    of: z.enum(["hire", "role", "company", "contact", "pay", "country"]),
    text: z.string().min(1).max(500),
  }).strict()).max(20).describe("Copied word for word from the post text. hiring needs one for `hire` and one for `role`; a fact without its quote is stored as unknown."),
}).strict();
export type Reading = z.infer<typeof ReadingSchema>;

export const cleanPostText = (text: string): string => sanitizeBoardText(text, 20_000);

/** Line breaks and repeated spaces count as one space. */
export const foldSpace = (text: string): string => text.replace(/\s+/g, " ").trim();

/** A letter or digit of a script that puts spaces between words. The others, and Korean endings, join words without one. */
const LETTER = "(?![\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Hangul}\\p{sc=Thai}\\p{sc=Lao}\\p{sc=Khmer}\\p{sc=Myanmar}])[\\p{L}\\p{N}_]";

/** Whether the words stand in the text as they are, not as a piece of a longer word ("CTO" in "DIRECTOR"). */
function occurs(quote: string, text: string): boolean {
  const words = foldSpace(cleanPostText(quote));
  if (!/[\p{L}\p{N}]/u.test(words)) return false; // Punctuation alone proves nothing.
  // An accent (\p{M}) belongs to the letter before it; an emoji can end in one too.
  const start = new RegExp(`^${LETTER}`, "u").test(words) ? `(?<!${LETTER}\\p{M}*)` : "";
  const end = new RegExp(`${LETTER}\\p{M}*$`, "u").test(words) ? `(?!\\p{M}|${LETTER})` : "";
  return new RegExp(start + words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + end, "u").test(foldSpace(text));
}

/** The reading as it may be stored. Throws, naming the quote, when its proof is not in the text. */
export function checkReading(reading: Reading, text: string): Reading {
  const made = reading.quotes.find((quote) => !occurs(quote.text, text));
  if (made) throw new Error(`the ${made.of} quote "${made.text}" is not in the post; copy it word for word`);
  const has = (of: Reading["quotes"][number]["of"]) => reading.quotes.some((quote) => quote.of === of);
  if (reading.intent === "hiring") {
    for (const part of ["hire", "role"] as const) {
      if (!has(part)) throw new Error(`"hiring" needs a quote for the ${part}; without one, read the post as "unclear" or what else it is`);
    }
  }
  return {
    ...reading,
    intent: reading.intent === "hiring" && reading.hiresFor === "for-others" ? "recruiter" : reading.intent,
    company: has("company") ? reading.company : null,
    contactWish: has("contact") ? reading.contactWish : "unknown",
    pay: has("pay") ? reading.pay : "unknown",
    country: has("country") ? reading.country : null,
  };
}
