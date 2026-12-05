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
  "sso",
  "other",
] as const;
