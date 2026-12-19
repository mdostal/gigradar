// splitSentences never cuts a title, a company or a dotted name (PANT-2813, PANT-3062).
import { describe, expect, it } from "vitest";
import { splitSentences } from "../retrieval.js";

describe("splitSentences", () => {
  it.each([
    "Sr. Architect · Feb 2015 – Nov 2020",
    "Built APIs in Java, React, and .NET services.",
    "Ran Node.js and Next.js on Python 3.11 with v2.0 of the SDK.",
    "Joined Acme Inc. in 2020 as a Jr. Engineer.",
    "Served in the U.S. Army for four years.",
    "Sr. Software Engineer, C#/.NET · 2018 – 2021",
    "Built C#/.NET Core services and ASP.NET MVC apps for Acme Corp. clients.",
    "Taught as an Asst. Professor and Adj. Lecturer in the Dept. of Computing.",
  ])("keeps %s whole", (text) => {
    expect(splitSentences(text)).toEqual([text]);
  });

  it("still splits real sentences", () => {
    expect(splitSentences("Led the migration. Cut costs by half.")).toEqual(["Led the migration.", "Cut costs by half."]);
    expect(splitSentences("Is it ok?\nyes it is.")).toEqual(["Is it ok?", "yes it is."]);
    expect(splitSentences("Built C#/.NET services. Led a team of six.")).toEqual(["Built C#/.NET services.", "Led a team of six."]);
    expect(splitSentences("Promoted to Sr. Director. Owned the .NET migration.")).toEqual(["Promoted to Sr. Director.", "Owned the .NET migration."]);
  });
});
