import { z } from "zod";

const weight = (value: number) => z.number().nonnegative().default(value);
function pattern(value: RegExp) {
  return z.string().min(1).refine((s) => {
    try { new RegExp(s, "i"); return true; } catch { return false; }
  }, "Invalid screening expression").default(value.source);
}

export const ScamScreenSchema = z.object({
  parkAt: weight(4), suspectAt: weight(4), agencyAt: weight(2),
  missingPresence: weight(1), genericName: weight(2), noExperience: weight(2),
  vagueExecutive: weight(2), youngPoster: weight(2), posterDays: weight(30),
  sensitive: weight(4), webmail: weight(2), mismatch: weight(2),
  unnamed: weight(1), premature: weight(2), repeat: weight(4), templateLength: weight(40),
  generic: pattern(/\b(?:holdings?|holding company|enterprises|investment group)\b/),
  beginner: pattern(/\bno (?:prior |previous )?experience (?:required|needed|necessary)\b/),
  executive: pattern(/\b(?:director|chief|vp|vice president|head of|cto|ceo|cfo)\b/),
  scope: pattern(/\b(?:responsibilities|reporting to|reports to|team of|manage a|lead a|budget|deliverables)\b/),
  pay: pattern(/[$€£]\s?\d|\b\d+k\b/),
  danger: pattern(/\b(?:bank(?:ing)? (?:account|details)|routing number|ssn|social security number|passport (?:number|scan)|government[- ]issued id|photo id|whats\s?app|telegram|wire transfer|gift cards?|pay(?:ment of)? (?:a |the )?(?:fee|deposit)|upfront payment)\b/),
  free: pattern(/@(?:gmail|yahoo|hotmail|outlook|icloud|aol|protonmail)\.com\b/),
  signature: pattern(/(?:regards|sincerely|thanks|best|cheers)[,!.\s]+([a-z'-]+(?: [a-z'-]+)?)/),
  client: pattern(/\b(?:client(?: is|:| -|,)|hiring for|on behalf of|role at|position at|join)\s+(?!(?:our|my|a|an|the|confidential|undisclosed)\b)[\w.-]+/),
  ask: pattern(/\b(?:send|attach|share|provide|forward|what is)\b.{0,60}\b(?:résumé|resume|cv|rate|rates)\b/),
});
export type ScamScreen = z.input<typeof ScamScreenSchema>;
