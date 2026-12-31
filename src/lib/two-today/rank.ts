// How good a reason an event is, and who to ask about it. Pure functions: the
// same facts always give the same two people, with the reasons in words.
import type { TwoSettings } from "../config/two-for-today.js";
import type { EventKind } from "../store/two-today.js";
import { daysBetween } from "./working-days.js";

const STRENGTH: Record<EventKind, number> = { funding: 32, leadership: 35, change: 35, launch: 30, hiring: 28, post: 26, other: 10 };
export const KIND_WORDS: Record<EventKind, string> = {
  funding: "New funding", leadership: "A new leader", change: "A big change", launch: "A launch", hiring: "They are hiring", post: "A post they wrote", other: "News",
};

/** Whole words only, so "ai" is not found in "paid". */
export function mentions(text: string, phrase: string): boolean {
  const term = phrase.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return term !== "" && new RegExp(`(?<![\\p{L}\\p{N}])${term}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

export type Offer = TwoSettings["offers"][number];

/** The offer that fits the words of an event best. */
export function bestOffer(text: string, offers: readonly Offer[]): { offer: Offer; words: string[] } | null {
  let best: { offer: Offer; words: string[] } | null = null;
  for (const offer of offers) {
    const words = offer.words.filter((word) => mentions(text, word));
    if (words.length === 0) continue;
    if (!best || words.length > best.words.length || (words.length === best.words.length && offer.proof && !best.offer.proof)) best = { offer, words };
  }
  return best;
}

export interface Candidate {
  personId: number; name: string; role: string | null;
  author: boolean; sharedConnection: string | null;
  /** Second degree on LinkedIn, or context the two share. */
  warm: string | null;
  why: string | null;
  /** The company's chart says so; a guess does not count here. */
  owns?: boolean;
}
export interface ChosenPerson { personId: number; why: string; roleGroup: string; sharedConnection: string | null; warm: string | null; rank: number }

/** The people who own this problem, best first. The writer of a post counts whatever their role is. */
export function choosePeople(candidates: readonly Candidate[], offer: Offer): ChosenPerson[] {
  return candidates.flatMap((person): ChosenPerson[] => {
    const owner = offer.owners.findIndex((role) => person.role !== null && mentions(person.role, role));
    if (owner === -1 && !person.author && !person.owns) return [];
    const parts = [
      ...(person.author ? ["wrote the post"] : []),
      ...(person.owns ? ["owns this problem, as the chart of the company says"] : []),
      ...(owner >= 0 ? [`is ${person.role}, who usually owns ${offer.label}`] : []),
      ...(person.sharedConnection ? [`you both know ${person.sharedConnection}`] : person.warm ? [person.warm] : []),
      ...(person.why ? [person.why] : []),
    ];
    return [{
      personId: person.personId, sharedConnection: person.sharedConnection, warm: person.warm,
      roleGroup: owner >= 0 ? offer.owners[owner]! : person.author ? "wrote the post" : person.role ?? "owns the problem",
      why: `${person.name} ${parts.join("; ")}.`.replace(/\.\.$/, "."),
      rank: (person.author ? 40 : 0) + (person.owns ? 45 : 0) + (owner >= 0 ? 30 - Math.min(owner, 10) * 2 : 0) + (person.sharedConnection ? 8 : person.warm ? 4 : 0),
    }];
  }).sort((a, b) => b.rank - a.rank || a.personId - b.personId);
}

export function scoreEvent(input: { kind: EventKind; occurredOn: string; today: string; maxAgeDays: number; fit: { offer: Offer; words: string[] }; person: Pick<ChosenPerson, "sharedConnection" | "warm"> }) {
  const age = Math.max(0, daysBetween(input.occurredOn, input.today));
  const strength = STRENGTH[input.kind];
  const recency = Math.round(25 * Math.max(0, 1 - age / (input.maxAgeDays + 1)));
  const fit = 16 + Math.min(6, (input.fit.words.length - 1) * 3) + (input.fit.offer.proof ? 6 : 0);
  const warm = input.person.sharedConnection ? 12 : input.person.warm ? 6 : 0;
  return {
    score: strength + recency + fit + warm,
    reasons: [
      `${KIND_WORDS[input.kind]}, ${age === 0 ? "today" : age === 1 ? "yesterday" : `${age} days ago`}.`,
      `Fits ${input.fit.offer.label}: the source says ${input.fit.words.slice(0, 3).map((word) => `"${word}"`).join(", ")}.${input.fit.offer.proof ? ` Proof: ${input.fit.offer.proof.replace(/[\s.]+$/, "")}.` : ""}`,
      input.person.sharedConnection ? `A warm way in: you both know ${input.person.sharedConnection}.` : input.person.warm ? `A warm way in: ${input.person.warm}.` : "No warm way in known.",
    ],
  };
}
