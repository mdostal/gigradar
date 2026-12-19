import type { AssessmentKind } from "../types.js";

/** Every assessment kind, in the order the policy and analytics list them (PANT-1966). */
export const ASSESSMENT_KINDS = [
  "algorithmic", "multiple-choice", "take-home", "system-design", "recorded-interview",
] as const satisfies readonly AssessmentKind[];

export const ASSESSMENT_KIND_LABELS: Record<AssessmentKind, string> = {
  "algorithmic": "Algorithmic puzzle",
  "multiple-choice": "Multiple choice",
  "take-home": "Take-home",
  "system-design": "System-design conversation",
  "recorded-interview": "Recorded or AI interview",
};
