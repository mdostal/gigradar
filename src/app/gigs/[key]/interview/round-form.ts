// Plain helpers for the rounds panel (#298), kept out of the client
// component so they can be tested without a DOM.
import type { RoundPerson } from "@/lib/store";

/**
 * The people of a round as the form's text: one per line,
 * "Name <email>, title". Every part is optional.
 */
export function formatPeople(people: readonly RoundPerson[]): string {
  return people
    .map((p) => [[p.name, p.email ? `<${p.email}>` : undefined].filter(Boolean).join(" "), p.title].filter(Boolean).join(", "))
    .join("\n");
}

/** Reads that text back. A line with nothing in it is skipped; nothing is filled in that the line does not say. */
export function parsePeople(text: string): RoundPerson[] {
  const people: RoundPerson[] = [];
  for (const line of text.split("\n")) {
    const angled = /<([^<>\s]+@[^<>\s]+)>/.exec(line);
    const rest = angled ? line.replace(angled[0], "") : line;
    const [first = "", ...titleParts] = rest.split(",");
    let name = first.trim();
    let email = angled?.[1];
    if (!email && /^[^\s@]+@[^\s@]+$/.test(name)) {
      email = name;
      name = "";
    }
    const title = titleParts.join(",").trim();
    const person: RoundPerson = {};
    if (name) person.name = name;
    if (email) person.email = email.toLowerCase();
    if (title) person.title = title;
    if (person.name || person.email) people.push(person);
  }
  return people;
}
