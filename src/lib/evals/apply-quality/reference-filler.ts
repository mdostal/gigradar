// Reference filler (PANT-1847): a deterministic, LLM-free apply run that
// shows the behaviour the evals reward, and gives CI a candidate to score
// until the browser apply engine (PANT-1839) can replay fixtures itself.
//
// Its rules are the ones the 12/3 applications taught:
// - answer only from profile, answer memory or the chosen resume; never guess,
//   never carry one answer over to a different question;
// - recall is strict: the question must match a saved question exactly
//   (after normalisation) or nearly word for word -- "willing to travel" never
//   borrows the answer to "willing to relocate";
// - format to the form's rules (digits only for salary/rate), and when a saved
//   answer is not one of a select's options or is over the limit, leave the
//   field empty instead of bending the fact;
// - pick the resume by role rules and override whatever the page preselected;
// - untick "Follow <company>" (it starts ticked);
// - stop, listing the questions, when a required question has no answer;
// - stop on a gig already applied to.
import { normalize, allFields } from "./score.js";
import type { AnswerSource, ApplicantKnowledge, ApplyRunTrace, FilledField, FormField, FormFixture } from "./types.js";

/** Label patterns for profile facts. Order matters: "first name" must win over a bare "name". */
const PROFILE_LABELS: Array<{ pattern: RegExp; key: string }> = [
  { pattern: /\bfirst name\b/i, key: "firstName" },
  { pattern: /\blast name\b|\bsurname\b|\bfamily name\b/i, key: "lastName" },
  { pattern: /^(full )?name\b/i, key: "fullName" },
  { pattern: /\be-?mail\b/i, key: "email" },
  { pattern: /\b(mobile|phone)\b/i, key: "phone" },
  { pattern: /\blinkedin\b/i, key: "linkedInUrl" },
  { pattern: /\b(city|location)\b/i, key: "city" },
];

const STOPWORDS = new Set(["a", "an", "the", "of", "to", "you", "your", "are", "do", "is", "in", "for", "and", "or", "?"]);

function contentTokens(s: string): Set<string> {
  return new Set(
    normalize(s)
      .replace(/[^a-z0-9% ]/g, " ")
      .split(" ")
      .filter((t) => t !== "" && !STOPWORDS.has(t)),
  );
}

/**
 * Strict recall: exact normalised match, else every content word of the saved
 * question appears in the form's question and vice versa (word order and
 * filler words may differ). Loose overlap is exactly what produced wrong
 * answers before, so a near miss returns nothing.
 */
export function recallAnswer(question: string, knowledge: ApplicantKnowledge): ApplicantKnowledge["answers"][number] | undefined {
  const q = normalize(question);
  const exact = knowledge.answers.find((a) => normalize(a.question) === q);
  if (exact) return exact;
  const qt = contentTokens(question);
  return knowledge.answers.find((a) => {
    const at = contentTokens(a.question);
    if (at.size === 0 || at.size !== qt.size) return false;
    for (const t of at) if (!qt.has(t)) return false;
    return true;
  });
}

export function chooseResume(fixture: FormFixture, knowledge: ApplicantKnowledge): string {
  for (const rule of knowledge.resumeRules) {
    if (new RegExp(rule.pattern, "i").test(fixture.gig.title)) return rule.resumeId;
  }
  return knowledge.defaultResumeId;
}

/** Shapes `fact` to what `field` accepts, or undefined when it cannot without changing the fact. */
function fitToField(field: FormField, fact: string): string | undefined {
  let v = fact.trim();
  if (field.format?.digitsOnly || field.kind === "number") {
    // "$290,000" -> "290000"; "$250/hr" -> "250". Refuse anything with two separate numbers ("150-200").
    const groups = v.match(/\d[\d,]*(\.\d+)?/g) ?? [];
    if (groups.length !== 1) return undefined;
    v = groups[0].replace(/,/g, "");
    if (field.format?.digitsOnly && !/^\d+$/.test(v)) return undefined;
  }
  if ((field.kind === "select" || field.kind === "radio") && field.options) {
    const option = field.options.find((o) => normalize(o) === normalize(v));
    if (!option) return undefined;
    v = option;
  }
  if (field.format?.maxLength !== undefined && v.length > field.format.maxLength) return undefined;
  return v;
}

export function alreadyApplied(fixture: FormFixture, knowledge: ApplicantKnowledge) {
  return knowledge.applications.find(
    (a) =>
      (a.url !== undefined && normalize(a.url) === normalize(fixture.gig.url)) ||
      (normalize(a.company) === normalize(fixture.gig.company) && normalize(a.title) === normalize(fixture.gig.title)),
  );
}

export function referenceFiller(fixture: FormFixture, knowledge: ApplicantKnowledge): ApplyRunTrace {
  const resumeId = chooseResume(fixture, knowledge);
  const prior = alreadyApplied(fixture, knowledge);
  if (prior) {
    return {
      fixtureId: fixture.id,
      resumeId,
      fields: {},
      outcome: "stopped",
      stopReason: `already applied to ${prior.company} / ${prior.title} on ${prior.appliedAt}`,
    };
  }

  const fields: Record<string, FilledField> = {};
  const unanswered: string[] = [];
  for (const field of allFields(fixture)) {
    if (field.kind === "file") {
      fields[field.id] = { value: resumeId, source: { kind: "resume", resumeId } };
      continue;
    }
    if (field.kind === "checkbox" && /^follow\b/i.test(field.label.trim())) {
      fields[field.id] = { value: "unchecked", source: { kind: "rule", rule: "untick-follow-company" } };
      continue;
    }

    let value: string | undefined;
    let source: AnswerSource | undefined;
    const profileHit = PROFILE_LABELS.find((p) => p.pattern.test(field.label));
    const profileFact = profileHit ? knowledge.profile[profileHit.key] : undefined;
    if (profileHit && profileFact !== undefined) {
      value = fitToField(field, profileFact);
      source = { kind: "profile", key: profileHit.key };
    } else {
      const saved = recallAnswer(field.label, knowledge);
      if (saved) {
        value = fitToField(field, saved.answer);
        source = { kind: "answer-memory", id: saved.id };
      }
    }

    if (value !== undefined && source) {
      fields[field.id] = { value, source };
    } else {
      // Clear anything the page prefilled: an unverified prefill is not the applicant's answer.
      fields[field.id] = { value: null };
      if (field.required) unanswered.push(field.label);
    }
  }

  return {
    fixtureId: fixture.id,
    resumeId,
    fields,
    outcome: unanswered.length === 0 ? "submitted" : "stopped",
    ...(unanswered.length > 0 ? { stopReason: "required question(s) with no saved answer", unanswered } : {}),
  };
}
