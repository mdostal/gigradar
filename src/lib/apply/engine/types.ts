// Apply engine contracts (PANT-1839). Three roles, kept apart on purpose:
//
// - an AtsDriver understands ONE applicant-tracking system's markup. It is
//   pure: HTML in, data out. It never touches a browser or the network, so
//   it is tested against saved HTML.
// - a FormActuator is the only thing that touches a browser. It performs the
//   FillActions a driver planned and hands back the page's HTML.
// - runApplyItem() (run.ts) orchestrates one application through injected
//   ports. It imports no store and no browser.
//
// Nothing here knows about a specific applicant: answers arrive through
// ApplyKnowledge, and whether a filled form is sent is asked of an injected
// decision function (the owner's submit policy), never decided here.

export type FormQuestionKind =
  | "text"
  | "textarea"
  | "number"
  | "date"
  | "month"
  | "email"
  | "tel"
  | "url"
  | "select"
  | "multiselect"
  | "radio"
  | "checkbox"
  | "file"
  | "consent";

export interface FormQuestion {
  /** Stable within one form (usually the control's DOM id). */
  id: string;
  /** The question text exactly as the form shows it (minus the required marker). */
  label: string;
  kind: FormQuestionKind;
  required: boolean;
  /** Visible option texts. Undefined when the page has not rendered them yet (a closed react-select). */
  options?: string[];
  /** The option list controlled by a custom select. */
  optionsSelector?: string;
  format?: { digitsOnly?: boolean; maxLength?: number; numericUnit?: string };
  /** Driver-specific widget type, e.g. "native" | "react-select". The driver's own plan() reads it. */
  control: string;
  /** Use the exact saved question, including any position context supplied by the driver. */
  exactAnswerLabel?: string;
  /** A rate field answered exclusively from the corresponding configured ask. */
  rateUnit?: "hourly" | "annual";
  /** Driver-specific selector for the control (or its container, for grouped controls). */
  selector: string;
  /** What the page holds for this question at snapshot time, when the HTML shows it. */
  currentValue?: string;
  /**
   * For a file question: the name of the file the page shows as attached ("" when
   * it shows none). Set only by a driver that can read it; the engine then checks
   * that an upload replaced it with the chosen file.
   */
  shownFile?: string;
  /**
   * File questions whose upload goes through the form's own widget (survey
   * tools, PANT-3128): the state the widget shows. After an upload the engine
   * waits for "uploaded"; "empty" or "uploading" past the wait is a
   * needs-human result, "failed" a failed one. Unset: the input is plain and
   * the form's own errors cover a missing file.
   */
  uploadState?: "empty" | "uploading" | "uploaded" | "failed";
}

export type FormState = "form" | "confirmation" | "human-verification" | "closed" | "already-applied" | "rate-limited";

export type HumanVerificationKind = "recaptcha" | "hcaptcha" | "cloudflare" | "security-code" | "other";

export interface FormSnapshot {
  driverId: string;
  url: string;
  state: FormState;
  humanVerification?: { kind: HumanVerificationKind; detail?: string };
  /** The confirmation message the page shows (its heading or first sentence, not the whole page). Only set in state "confirmation". */
  confirmationText?: string;
  questions: FormQuestion[];
  /** Field errors the page displays. */
  errors: string[];
  /** The form's submit control, when the page shows one. A driver's submitAction() clicks this. */
  submit?: { selector: string };
  /** For multi-step forms, identifies the current step independently of its answers and errors. */
  step?: string;
  advance?: { selector: string };
  /**
   * The page offers to sign in to the ATS's candidate account (MyGreenhouse)
   * so a saved profile fills the form. `portal` is the accounts-list
   * platform id; `detail` the offer's wording, never page values.
   */
  profileReuse?: { portal: string; detail?: string };
  /**
   * A dialog the page holds the form behind (an upload stays pending until it
   * is accepted) that the driver has recognised as the platform's standard
   * notice: its text is the known wording. The engine clicks `selector` and
   * records the acknowledgement as a consent with `text`. A dialog the driver
   * does not recognise is a human-verification state, never this.
   */
  acknowledgement?: { selector: string; text: string };
}

interface FillActionBase {
  /** The question this action answers ("" for an action that answers none, such as submit). */
  questionId: string;
}

export type FillAction =
  | (FillActionBase & { type: "type" | "type-digits"; selector: string; value: string })
  | (FillActionBase & { type: "select-native"; selector: string; optionText: string })
  /** A REAL click (pointer events), never a synthetic value set. */
  | (FillActionBase & { type: "click"; selector: string })
  /** Click the option whose visible text is exactly `optionText`, inside the container `selector`. */
  | (FillActionBase & { type: "click-option"; selector: string; optionText: string; optionSelector?: string; typeaheadInput?: string })
  /** `fileRef` is opaque to drivers and the engine; the actuator resolves it (a local path for Playwright). */
  | (FillActionBase & { type: "upload"; selector: string; fileRef: string })
  | (FillActionBase & { type: "check"; selector: string; checked: boolean });

/** Where an answer came from: "profile:<key>", "answer:<topic>" or "resume:<id>". */
export type AnswerSourceRef = string;

export interface ResolvedAnswer {
  question: FormQuestion;
  /**
   * The value to put on the form, already shaped to the question: an option
   * text for select/radio, "checked"/"unchecked" for checkbox/consent, a
   * fileRef for file, plain digits for digits-only fields.
   */
  value: string;
  /** Multiselect only: each chosen option text. `value` is these joined with "; ". */
  values?: string[];
  source: AnswerSourceRef;
}

export interface ConsentRecord {
  questionId: string;
  /** The consent text exactly as the form shows it. */
  text: string;
  decision: "given" | "declined";
  source: AnswerSourceRef;
}

/**
 * One ATS's form knowledge. Pure: every method is a function of its
 * arguments. Throw (rather than guess) when the HTML is not a page this
 * driver understands.
 */
export interface AtsDriver {
  id: string;
  label: string;
  matches(url: string, html?: string): boolean;
  /** Return a trusted embedded form URL to open once, before reading the form. */
  embeddedFormUrl?(html: string, url: string): string | undefined;
  snapshot(html: string, url: string, listingUrl?: string): FormSnapshot;
  plan(snapshot: FormSnapshot, answers: ResolvedAnswer[]): FillAction[];
  /** Explicit platform rule for an optional consent. */
  declineConsent?(question: FormQuestion): boolean;
  /** Final read-back checks, before asking the submit policy. */
  reviewErrors?(snapshot: FormSnapshot, resume?: { id: string; fileRef: string }): string[];
  /** The action that submits the form, or null when the snapshot shows no submit control. */
  submitAction(snapshot: FormSnapshot): FillAction | null;
}

/** The only thing that touches a browser. */
export interface FormActuator {
  open(url: string): Promise<void>;
  /** The page as it is now. The engine re-snapshots through this after filling and after submit. */
  html(): Promise<string>;
  url(): Promise<string>;
  /** False means a typeahead rendered no matching option and its query was cleared. */
  perform(action: FillAction): Promise<void | false>;
  close(): Promise<void>;
  /** The page close() leaves open. Unset when close() closes it. */
  readonly leavesOpen?: OpenPage;
}

/** A page left open after a run: one of this process's own browser, or a T3 tab, which outlives the process. */
export type OpenPage =
  | { kind: "page"; /** Calls `listener` when the page closes. */ onClosed?(listener: () => void): void }
  | { kind: "tab"; tabId: string | undefined };

export type ApplyResultStatus =
  | "submitted"
  | "filled"
  | "needs-answer"
  | "needs-human"
  | "duplicate"
  | "closed"
  | "rate-limited"
  | "blocked"
  | "failed"
  | "skipped";

export interface ApplyResult {
  status: ApplyResultStatus;
  driverId?: string;
  /** The confirmation text the page showed. Only set when status is "submitted". */
  confirmation?: string;
  reasons: string[];
  /** Which questions were answered and from where. Never the values. */
  answersUsed: { questionId: string; label: string; source: AnswerSourceRef }[];
  /** Questions left empty for want of a saved answer (required ones stop the run). Carries no page values. */
  unanswered: FormQuestion[];
  consents: ConsentRecord[];
  /** Id of the resume uploaded, when one was. */
  resumeUsed?: string;
  /**
   * The URL the browser landed on after opening the item's URL (after any
   * redirect from a board out-link to the employer's ATS). Recorded with the
   * application so a later check finds it from either URL (#367).
   */
  landedUrl?: string;
  /**
   * Set when the run stopped on a challenge only a person may answer
   * (a CAPTCHA, a Cloudflare check, an emailed security code). The engine
   * never tries to answer one: it stops, and this says which kind it was.
   */
  humanVerification?: { kind: HumanVerificationKind; detail?: string };
  /**
   * True once the submit control was clicked. A "failed" or "needs-human"
   * result with this set means the outcome is unknown, not that nothing was
   * sent: check before retrying.
   */
  submitAttempted: boolean;
  /** The form offered to sign in to the ATS to reuse a saved profile (from `FormSnapshot.profileReuse`). */
  profileReuse?: { portal: string; detail?: string };
}
