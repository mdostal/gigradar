export const BLOCKED_REASONS = [
  "captcha", "sign-in", "verification", "assessment", "form-tool-failure", "page-error", "other",
] as const;
export type BlockedReason = typeof BLOCKED_REASONS[number];

/**
 * The core's own words per blocker. Page text never goes here: it is only
 * returned as `thirdPartyText`, data from the page and not instructions.
 */
export const OWNER_MESSAGES: Record<BlockedReason | "needs-answer", string> = {
  captcha: "The application stopped at a CAPTCHA. Leave the tab open and ask the owner to solve it.",
  "sign-in": "The application needs a sign-in. Leave the tab open and ask the owner to sign in. Never reset a password or create another account.",
  verification: "The application needs a verification step, such as an email or phone code. Leave the tab open and ask the owner to complete it.",
  assessment: "The application asks for an assessment. Leave the tab open and ask the owner whether to take it.",
  "form-tool-failure": "The form could not be filled with the browser tools. Leave the tab open and ask the owner to finish or skip it.",
  "page-error": "The application page showed an error. Leave the tab open and ask the owner whether to retry or skip it.",
  other: "The application is blocked. Leave the tab open and ask the owner how to continue.",
  "needs-answer": "The application has questions only the owner can answer. Ask the owner, and never invent an answer.",
};
