// Accounts registry (PANT-1941): the sign-in methods an account can record.
// A label only: the registry never signs in and never resolves a credential.
export const ACCOUNT_SIGN_IN_METHODS = [
  "password",
  "google",
  "apple",
  "microsoft",
  "github",
  "linkedin",
  "email-link",
  // A one-time code emailed at each sign-in (MyGreenhouse). The person
  // types it into the browser; gigradar never asks for it or keeps it.
  "email-code",
  "sso",
  "other",
] as const;
