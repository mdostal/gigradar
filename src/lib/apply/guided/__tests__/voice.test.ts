import { expect, it } from "vitest";
import { guidedView, startGuided } from "../session.js";
import { parseVoiceReply, speakPreviousStep, speakStep } from "../voice.js";

it("parses short commands and passes anything else on as talk", () => {
  expect(parseVoiceReply("done")).toEqual({ intent: "done" });
  expect(parseVoiceReply("Okay, it's done.")).toEqual({ intent: "done" });
  expect(parseVoiceReply("say that again?")).toEqual({ intent: "repeat" });
  expect(parseVoiceReply("go back")).toEqual({ intent: "back" });
  expect(parseVoiceReply("skip this one")).toEqual({ intent: "skip" });
  expect(parseVoiceReply("leave it for later")).toEqual({ intent: "park" });
  expect(parseVoiceReply("done? what does step two mean")).toEqual({ intent: "talk", text: "done? what does step two mean" });
});

it("speaks the current step and the one before", () => {
  const view = guidedView(startGuided([{ gigKey: "k", episodeId: "e", company: "Acme", role: "Engineer", reason: "captcha" }], "2026-03-01T00:00:00Z"));
  expect(speakStep(view)).toMatch(/^Acme, Engineer\. Step 1 of 4\. The agent does this one\./);
  expect(speakPreviousStep(view)).toBe("This is the first step.");
  expect(speakStep(guidedView(startGuided([], "2026-03-01T00:00:00Z")))).toBe("Every waiting application is finished.");
});
