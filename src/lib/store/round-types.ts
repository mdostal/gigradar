// The fixed vocabularies of an interview round (#298). No imports, so the
// dashboard's client components can use them without pulling the SQLite
// store into the browser bundle.

/** "ai-recorded" is an AI-led or one-way recorded interview. "other" is a round whose type is not known yet. */
export const ROUND_TYPES = ["recruiter", "hiring-manager", "technical", "panel", "ai-recorded", "assessment", "offer", "other"] as const;
export type RoundType = (typeof ROUND_TYPES)[number];

/** A round's result once known. No outcome (null) means it has not been decided or has not happened. */
export const ROUND_OUTCOMES = ["advanced", "rejected", "cancelled", "no-show"] as const;
export type RoundOutcome = (typeof ROUND_OUTCOMES)[number];

/** Where the round was learned: the owner, a mail, or a calendar invite. */
export const ROUND_SOURCES = ["manual", "mail", "calendar"] as const;
export type RoundSource = (typeof ROUND_SOURCES)[number];

/** How a round type reads in a sentence ("the technical round"). */
export const ROUND_TYPE_LABELS: Record<RoundType, string> = {
  "recruiter": "recruiter",
  "hiring-manager": "hiring manager",
  "technical": "technical",
  "panel": "panel",
  "ai-recorded": "AI or recorded",
  "assessment": "assessment",
  "offer": "offer call",
  "other": "interview",
};
