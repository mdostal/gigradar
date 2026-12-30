// Add providers here with official public candidate resources, never an invitation URL.
export const assessmentProviders = [
  {
    name: "Coderbyte",
    domain: "coderbyte.com",
    typicalFormat: "Employer-selected coding challenges, short answers or multiple-choice questions, with a timer when enabled.",
    terms: "Use the invitation to confirm the format, time limit and assessment rules.",
    reference: "https://coderbyte.com/candidate-guide",
    practice: "https://coderbyte.com/challenges",
  },
  {
    name: "HackerRank",
    domain: "hackerrank.com",
    typicalFormat: "Employer-configured technical questions, such as algorithms, data structures, or framework exercises.",
    terms: "Employers select the languages and can require proctoring. Check the instructions for the rules for your test.",
    reference: "https://candidatesupport.hackerrank.com/articles/9881337709-getting-familiar-with-hackerrank-tests",
    practice: "https://www.hackerrank.com/domains",
  },
  {
    name: "CodeSignal",
    domain: "codesignal.com",
    typicalFormat: "Timed coding exercises. Public practice includes single-function and filesystem exercises.",
    terms: "When enabled, proctoring records camera, microphone and screen and requires identity verification.",
    reference: "https://support.codesignal.com/hc/en-us/articles/360039872174-What-is-proctoring-and-how-does-it-work",
    practice: "https://app.codesignal.com/assessments/practice",
  },
  {
    name: "HireVue",
    domain: "hirevue.com",
    typicalFormat: "On-demand video interviews can ask candidates to record timed answers to employer-set questions.",
    terms: "Check the invitation for recording, retake and assistance rules.",
    reference: "https://www.hirevue.com/blog/candidates/candidate-tips-for-video-interviews",
    practice: "https://www.hirevue.com/wp-content/uploads/2020/10/interview-tips-neurodiverse-candidates.pdf",
  },
] as const;

/**
 * Words the mail sweeps search for so an assessment invite is read even when
 * it never says "assessment" (PANT-1966: a quiz invite was never read).
 */
export const assessmentMailDomains = [...assessmentProviders.map(({ domain }) => domain), "testgorilla.com", "karat.com"];
export const ASSESSMENT_MAIL_KEYWORDS = ["TestGorilla", "Karat", "quiz", "challenge", "test invitation", ...assessmentProviders.map(({ name }) => name)];
