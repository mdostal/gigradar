import { describe, expect, it } from "vitest";
import { formatPeople, parsePeople } from "../gigs/[key]/interview/round-form";

describe("round form people", () => {
  it("reads one person per line and writes them back the same way", () => {
    const text = "Priya Raman <Priya@northwind.example>, Recruiter\nDana Whitfield\nhiring@northwind.example\n\n  , Director";
    const people = parsePeople(text);
    expect(people).toEqual([
      { name: "Priya Raman", email: "priya@northwind.example", title: "Recruiter" },
      { name: "Dana Whitfield" },
      { email: "hiring@northwind.example" },
    ]);
    expect(formatPeople(people)).toBe("Priya Raman <priya@northwind.example>, Recruiter\nDana Whitfield\n<hiring@northwind.example>");
    expect(parsePeople(formatPeople(people))).toEqual(people);
  });
});
