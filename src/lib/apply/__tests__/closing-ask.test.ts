import { expect, it } from "vitest";
import { ApplyProfileConfigSchema } from "../../config/schema.js";
import { closeCoverText, hasClosingAsk } from "../cover-letter.js";

it("keeps a single outcome-led question and removes competing asks and configured closers", () => {
  const config = ApplyProfileConfigSchema.parse({ email: "a@example.org", genericClosers: ["Drop me a line"] });
  const pitch = "I build catalogs. Could we meet to plan the first import?";
  expect(closeCoverText(pitch, true)).toBe(pitch);
  expect(closeCoverText(pitch + " Let me know.", true)).toBe(pitch.replace(". Could", ".\n\nCould"));
  const fixed = closeCoverText("I build catalogs. Can we chat? Happy to talk. DROP ME A LINE!", true, config.genericClosers);
  expect(fixed).toBe("I build catalogs.\n\nCould we schedule a short call to agree on the first deliverable?");
  expect(hasClosingAsk(fixed)).toBe(true);
  expect(hasClosingAsk("Can we chat? " + pitch)).toBe(false);
  expect(hasClosingAsk("Would you have time for a call?")).toBe(false);
});
