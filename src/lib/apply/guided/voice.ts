// PANT-3920 (#722, owner's addition): the guided steps by voice. The owner
// hears the current step, answers out loud and can go back and forth about
// it. The voice program's adapter (Cardea) plugs in through GuidedVoicePort;
// the core holds no audio code and needs no network. The on-page panel stays
// the base: guided mode works without voice.

import type { GuidedView } from "./session.js";

/** What the owner said, as a move in guided mode. */
export type VoiceIntent =
  | { intent: "done" }
  | { intent: "repeat" }
  | { intent: "back" }
  | { intent: "skip" }
  | { intent: "park" }
  /** Anything else: a question or remark for the agent, passed on verbatim. */
  | { intent: "talk"; text: string };

/** The voice program's adapter. */
export interface GuidedVoicePort {
  say(text: string): Promise<void>;
  /** The owner's next utterance as text, or null when they said nothing. */
  listen(): Promise<string | null>;
}

const MAX_QUOTE_SPOKEN = 200;

/** The sentence spoken for the current state: where we are and what to do now. */
export function speakStep(view: GuidedView): string {
  if (view.finished || !view.application) return "Every waiting application is finished.";
  const app = view.application;
  const parts = [`${app.company}, ${app.role}.`];
  if (view.message) parts.push(view.message);
  const step = view.currentStep;
  if (!step) {
    parts.push("Waiting for the site's success page or a confirmation email.");
  } else {
    parts.push(`Step ${step.n} of ${view.steps.length}. ${step.who === "owner" ? "This one is yours." : "The agent does this one."} ${step.text}`);
    if (step.quote) {
      const quote = step.quote.length > MAX_QUOTE_SPOKEN ? `${step.quote.slice(0, MAX_QUOTE_SPOKEN)}…` : step.quote;
      parts.push(`The text says: ${quote}`);
    }
    if (step.who === "owner") parts.push("Say done when it is done, or ask me about it.");
  }
  return parts.join(" ");
}

/** The step before the current one, spoken when the owner says "back". */
export function speakPreviousStep(view: GuidedView): string {
  const n = view.currentStep?.n ?? view.steps.length + 1;
  const previous = view.steps.find(s => s.n === n - 1);
  if (!previous) return "This is the first step.";
  return `Step ${previous.n} was: ${previous.text}${previous.quote ? ` The text says: ${previous.quote.slice(0, MAX_QUOTE_SPOKEN)}` : ""} ${previous.done ? "It is done." : "It is not done yet."}`;
}

const PATTERNS: [VoiceIntent["intent"], RegExp][] = [
  ["done", /^(ok(ay)?[, ]+)?(it'?s |i'?m |that'?s )?(done|finished|did it|completed?|next step|next)[.!]?$/i],
  ["repeat", /^(say (that|it) again|repeat( that)?|again|what was that|pardon)\??[.!]?$/i],
  ["back", /^((go )?back|previous( step)?|what was the (last|previous) step\??)[.!]?$/i],
  ["skip", /^skip( (this|it|this one|this application))?[.!]?$/i],
  ["park", /^(park|later|leave it for later|park (this|it)( one)?)[.!]?$/i],
];

/** Turn an utterance into a move. Only a short, plain command is a move; anything else is talk for the agent. */
export function parseVoiceReply(utterance: string): VoiceIntent {
  const text = utterance.trim().replace(/\s+/g, " ");
  for (const [intent, pattern] of PATTERNS) {
    if (pattern.test(text)) return { intent } as VoiceIntent;
  }
  return { intent: "talk", text };
}
