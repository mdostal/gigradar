/**
 * What makes an event urgent (PANT-4904). Pure reading of words and times:
 * no store, no network. The text is read here and never kept.
 */
import { utcToZonedTime, zonedTimeToUtc } from "../apply/zoned-time.js";

const DAY = 86_400_000;

const OFFER = /\b(?:you got the (?:role|job|position|gig|contract)|(?:we(?:'d| would) like|we are|we're|(?:happy|pleased|delighted|excited|thrilled)) to (?:extend|make) (?:you )?(?:an|our|a formal|a written) offer|(?:pleased|delighted|excited|happy|thrilled) to offer you|(?:your )?offer (?:letter|of employment) (?:is )?(?:attached|enclosed)|(?:you(?:'ve| have) been|you are) (?:selected|chosen) for the (?:role|position|job|contract|engagement))\b/i;
const NOT_US = /\b(?:not|unable to|won't|will not|cannot|can't|no longer)\b[^.!?]{0,40}\b(?:offer|selected|chosen|move forward)\b/i;

const ASK = /\b(?:sign|signed|signature|countersign|docusign|respond|response|reply|answer|confirm|decision|decide|let (?:us|me) know|get back to (?:us|me)|deadline)\b/i;
const START = /\b(?:ready (?:for you )?to start|you can start|(?:you're|you are) (?:cleared|approved|all set) to start|cleared to start|(?:your )?start date is (?:confirmed|set)|kick-?off (?:is|call is) (?:set|scheduled|confirmed|booked)|onboarding (?:starts|begins|is scheduled)|(?:contract|sow|statement of work|purchase order|po) (?:is |has been |was )?(?:fully )?(?:signed|countersigned|executed|approved|issued))\b/i;
const LAPSE = /\b(?:offer|contract|engagement|sow|statement of work|purchase order|po|agreement|extension)\b[^.!?]{0,80}\b(?:expires?|expiring|lapses?|lapsing|ends?|ending|runs? out|will be (?:withdrawn|rescinded|released|closed))\b/i;
const SOON = /\b(?:today|tonight|tomorrow|end of (?:the )?(?:day|week)|eod|cob|close of business|this (?:week|monday|tuesday|wednesday|thursday|friday|weekend)|within (?:24|48|72) hours|in (?:a|one|two|three|1|2|3|4|5|6|7) days?)\b/i;
const ACCOUNT_ALERT = /\b(?:unusual (?:sign-?in|log-?in|activity)|suspicious (?:activity|sign-?in|log-?in)|(?:account|profile) (?:has been |was |is )?(?:locked|suspended|compromised|disabled|restricted|on hold)|password (?:was |has been )?(?:changed|reset)|payment (?:failed|declined|was declined|unsuccessful|issue|problem)|card (?:was |has been )?declined|update your (?:payment|billing)|billing (?:problem|issue)|payout (?:failed|on hold|is on hold))\b/i;

const sentences = (text: string): string[] => text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);

export function saysOffer(text: string): boolean {
  return sentences(text).some((s) => OFFER.test(s) && !NOT_US.test(s));
}

/** Mail that claims an account problem. Never enough by itself: it is checked on the site, never through its link. */
export function claimsAccountProblem(subject: string, text: string): boolean {
  return ACCOUNT_ALERT.test(subject) || ACCOUNT_ALERT.test(text);
}

/** The owner's local calendar day ("2026-07-09") an instant falls on. */
export function localDay(instant: string, zone: string): string {
  return utcToZonedTime(instant, zone).slice(0, 10);
}

function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
}

/** Today and tomorrow, in the owner's zone. */
export function todayAndTomorrow(now: string, zone: string): [string, string] {
  const today = localDay(now, zone);
  return [today, addDays(today, 1)];
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

/** The local days a sentence names as a deadline: today, tomorrow, a weekday, or a date. */
function namedDays(sentence: string, today: string): string[] {
  const days: string[] = [];
  const s = sentence.toLowerCase();
  if (/\b(?:today|tonight|end of (?:the )?day|eod|cob|close of business)\b/.test(s)) days.push(today);
  if (/\btomorrow\b/.test(s)) days.push(addDays(today, 1));
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  for (const m of s.matchAll(/\b(?:by|before|on|until|due|this)\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/g)) {
    days.push(addDays(today, (WEEKDAYS.indexOf(m[1]!) - weekday + 7) % 7));
  }
  const year = Number(today.slice(0, 4));
  const dated = (month: number, day: number) => {
    if (month < 0 || day < 1 || day > 31) return;
    let date = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (Date.parse(date) < Date.parse(today) - 180 * DAY) date = `${year + 1}${date.slice(4)}`;
    days.push(date);
  };
  for (const m of s.matchAll(new RegExp(`\\b${MONTH}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, "g"))) dated(MONTHS.indexOf(m[1]!.slice(0, 3)), Number(m[2]));
  for (const m of s.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}\\b`, "g"))) dated(MONTHS.indexOf(m[2]!.slice(0, 3)), Number(m[1]));
  for (const m of s.matchAll(/\b(20\d\d-\d\d-\d\d)\b/g)) days.push(m[1]!);
  return days;
}

/** The day (today or tomorrow, owner's time) an answer or a signature is asked for by, if the message asks for one. */
export function asksByTomorrow(text: string, now: string, zone: string): string | undefined {
  const [today, tomorrow] = todayAndTomorrow(now, zone);
  for (const s of sentences(text)) {
    if (!ASK.test(s)) continue;
    const day = namedDays(s, today).find((d) => d === today || d === tomorrow);
    if (day) return day;
  }
  return undefined;
}

/** Paid work that is ready to start, or about to lapse (within a week). */
export function workReady(text: string, now: string, zone: string): "start" | "lapse" | undefined {
  const today = localDay(now, zone);
  const week = addDays(today, 7);
  for (const s of sentences(text)) {
    if (START.test(s) && !NOT_US.test(s)) return "start";
    if (LAPSE.test(s) && (SOON.test(s) || namedDays(s, today).some((d) => d >= today && d <= week))) return "lapse";
  }
  return undefined;
}

/** Whether an instant is due today or tomorrow, owner's time. */
export function dueByTomorrow(instant: string, now: string, zone: string): boolean {
  const [today, tomorrow] = todayAndTomorrow(now, zone);
  const day = localDay(instant, zone);
  return Date.parse(instant) >= Date.parse(now) - DAY && (day === today || day === tomorrow);
}

/** Whether a start time falls in the next 48 hours. */
export function within48Hours(startsAt: string, now: string): boolean {
  const ms = Date.parse(startsAt) - Date.parse(now);
  return ms >= 0 && ms <= 2 * DAY;
}

/** The next instant inside the owner's hours: `now` itself when inside them. */
export function nextOpening(now: string, hours: { from: string; to: string } | undefined, zone: string): string {
  if (!hours) return now;
  const local = utcToZonedTime(now, zone);
  const day = local.slice(0, 10);
  const time = local.slice(11, 16);
  const inside = hours.from <= hours.to ? time >= hours.from && time < hours.to : time >= hours.from || time < hours.to;
  if (inside) return now;
  const opensToday = time < hours.from;
  return zonedTimeToUtc(`${opensToday ? day : addDays(day, 1)}T${hours.from}`, zone);
}
