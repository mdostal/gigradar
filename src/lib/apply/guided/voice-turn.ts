// PANT-3920 (#722, owner's addition): one spoken turn of guided mode. The
// voice program's adapter (Cardea) hears the owner, passes the utterance in,
// and speaks the answer back. Short commands move the session; anything else
// is talk the agent answers. The panel stays the base: this is an extra way
// to drive the same session.
import { finishGuidedApplication, getGuidedSession, markGuidedStep, type GuidedOptions } from "./service.js";
import { GuidedError, type GuidedView } from "./session.js";
import { parseVoiceReply, speakPreviousStep, speakStep, type GuidedVoicePort, type VoiceIntent } from "./voice.js";

export interface VoiceTurn {
  intent: VoiceIntent;
  /** What to say back to the owner. */
  say: string;
  /** For talk: the owner's words, for the agent to answer. */
  forAgent?: string;
  view: GuidedView | null;
}

/** Apply one utterance to the guided session and say where it stands. */
export function guidedVoiceTurn(utterance: string, opts: GuidedOptions = {}): VoiceTurn {
  const intent = parseVoiceReply(utterance);
  const session = getGuidedSession(opts);
  if (!session) return { intent, say: "Guided mode is not started.", view: null };
  const { view } = session;
  const app = view.application;
  const step = view.currentStep;
  try {
    switch (intent.intent) {
      case "repeat":
        return { intent, say: speakStep(view), view };
      case "back":
        return { intent, say: speakPreviousStep(view), view };
      case "talk":
        return { intent, say: "", forAgent: intent.text, view };
      case "done": {
        if (!app || !step) return { intent, say: speakStep(view), view };
        if (step.who !== "owner") return { intent, say: `Step ${step.n} is the agent's. ${speakStep(view)}`, view };
        const next = markGuidedStep(app.gigKey, step.id, "owner", opts).view;
        return { intent, say: speakStep(next), view: next };
      }
      case "skip":
      case "park": {
        if (!app) return { intent, say: speakStep(view), view };
        const outcome = intent.intent === "skip" ? "skipped" : "parked";
        const next = finishGuidedApplication(app.gigKey, outcome, `owner said ${intent.intent} by voice`, opts).view;
        const said = outcome === "skipped" ? `Skipped ${app.company}.` : `Parked ${app.company} for later.`;
        return { intent, say: `${said} ${speakStep(next)}`, view: next };
      }
    }
  } catch (e) {
    if (e instanceof GuidedError) return { intent, say: e.message, view };
    throw e;
  }
}

/**
 * Talk the owner through guided mode until every application is finished,
 * they say nothing, or `maxTurns` pass. `onTalk` answers anything that is not
 * a command (the agent's reply is spoken).
 */
export async function runGuidedVoice(
  port: GuidedVoicePort,
  opts: GuidedOptions & { maxTurns?: number; onTalk?: (text: string, view: GuidedView | null) => Promise<string> } = {},
): Promise<void> {
  const first = getGuidedSession(opts);
  await port.say(first ? speakStep(first.view) : "Guided mode is not started.");
  if (!first) return;
  for (let turn = 0; turn < (opts.maxTurns ?? 200); turn++) {
    const heard = await port.listen();
    if (heard === null || !heard.trim()) return;
    const result = guidedVoiceTurn(heard, opts);
    const say = result.forAgent !== undefined && opts.onTalk ? await opts.onTalk(result.forAgent, result.view) : result.say;
    if (say) await port.say(say);
    if (result.view?.finished) return;
  }
}
