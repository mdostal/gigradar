// First texts, for the owner to change. A note always names the event, never
// more than the source says, and fits LinkedIn's length.
import type { TwoSettings } from "../config/two-for-today.js";
import { redactContactDetails } from "../people/index.js";
import type { EventKind } from "../store/two-today.js";
import type { Offer } from "./rank.js";

export const VARIANTS = ["offers help", "shares interest"] as const;
export type Variant = (typeof VARIANTS)[number] | "own words" | "no note";

const OPENING: Record<EventKind, string> = {
  funding: "I saw the news", launch: "I saw your launch", leadership: "I saw the news", change: "I saw the news", hiring: "I saw you are hiring", post: "I read your post", other: "I saw the news",
};

export const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

const quotable = (value: string) => redactContactDetails(value).replace(/["“”]/g, "'").replace(/[[\]]/g, "").replace(/\s+/g, " ").replace(/[\s.]+$/, "").trim();

function shorten(text: string, length: number): string {
  if (text.length <= length) return text;
  const cut = text.slice(0, Math.max(1, length - 3));
  return `${(cut.lastIndexOf(" ") > length / 2 ? cut.slice(0, cut.lastIndexOf(" ")) : cut).replace(/[\s,;:.]+$/, "")}...`;
}

export interface DraftFacts { name: string; company: string; kind: EventKind; headline: string; offer: Pick<Offer, "help" | "proof"> | null }

export function connectionNote(facts: DraftFacts, variant: Variant, maxLength: number): string {
  if (variant === "no note") return "";
  const headline = quotable(facts.headline);
  // A headline often shortens the name ("Contoso" for "Contoso Pay Holdings").
  const short = facts.company.trim().split(/\s+/)[0] ?? "";
  const named = short.length > 3 && headline.toLowerCase().startsWith(`${short.toLowerCase()} `);
  const event = named || headline.toLowerCase().includes(facts.company.toLowerCase()) ? headline : `${facts.company}: ${headline}`;
  const before = `Hi ${firstName(facts.name)}, ${OPENING[facts.kind]}: "`;
  const endings = variant === "offers help" && facts.offer
    ? [`". I could help with ${facts.offer.help.replace(/[\s.]+$/, "")}. Glad to connect.`, `". This is work I know well. Glad to connect.`, `". Glad to connect.`]
    : [`". I work on the same kind of problem and would be glad to connect.`, `". Glad to connect.`];
  // The event is the reason to write, so the rest gets shorter first.
  const ending = endings.find((end) => before.length + event.length + end.length <= maxLength) ?? endings.at(-1)!;
  return `${before}${shorten(event, maxLength - before.length - ending.length)}${ending}`;
}

/** Paid LinkedIn: the first message itself, to somebody who is not connected. */
export function directMessage(facts: DraftFacts, group: string | null): string {
  return [
    `Hi ${firstName(facts.name)},`,
    `${OPENING[facts.kind]}: "${quotable(facts.headline)}".`,
    helpLine(facts.offer),
    group,
    "If now is not a good time, just say so.",
  ].filter(Boolean).join("\n\n");
}

const helpLine = (offer: DraftFacts["offer"]) => offer
  ? `I could help with ${offer.help.replace(/[\s.]+$/, "")}.${offer.proof ? ` For example: ${offer.proof.replace(/[\s.]+$/, "")}.` : ""}`
  : null;

export function welcomeText(facts: DraftFacts, group: TwoSettings["group"]): string {
  return [
    `Hi ${firstName(facts.name)},`,
    "Thanks for connecting.",
    `I wrote because of this: "${quotable(facts.headline)}".`,
    helpLine(facts.offer),
    group,
    "If something else would help you more, just tell me.",
  ].filter(Boolean).join("\n\n");
}

/** For somebody who said "later", on the day they named. */
export function laterText(facts: DraftFacts): string {
  return [
    `Hi ${firstName(facts.name)},`,
    "You asked me to come back to you around now, so here I am.",
    helpLine(facts.offer),
    "Is this still something you want to look at?",
  ].filter(Boolean).join("\n\n");
}
