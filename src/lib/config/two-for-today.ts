// Config.twoForToday: who the owner can help and why, how many people a day
// and a week, and who else may ask for contacts (docs/two-for-today.md).
// Everything is optional. Core has no offer, name, number of its own that
// says anything about the owner.
import { z } from "zod";

const label = z.string().trim().min(1).max(120);
const words = z.array(label).max(100);
const count = z.number().int().nonnegative().max(500);
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "Use lower-case letters, digits and dashes");
const uniqueIds = (items: { id: string }[]) => new Set(items.map((item) => item.id)).size === items.length;

export const TwoForTodaySchema = z.object({
  /** Collect and pick on weekdays by itself. Off until the owner turns it on; picking by hand always works. */
  enabled: z.boolean().optional(),
  /** Never more than two. Default 2. */
  perDay: z.number().int().min(1).max(2).optional(),
  /** Below this score nobody is picked (0-100). Default 55. */
  minimumScore: z.number().int().min(0).max(100).optional(),
  /** Events older than this many days are not used. Default 21. */
  maxAgeDays: z.number().int().positive().max(180).optional(),
  /** What the owner can really help with. Without one, nobody is picked. */
  offers: z.array(z.object({
    id: slug,
    label,
    /** Words that show a company has this problem. */
    words: words.min(1),
    /** Follows "I could help with", such as "moving a payment system without downtime". */
    help: z.string().trim().min(1).max(200),
    /** Proven work, in one line. An offer with proof ranks higher. */
    proof: z.string().trim().min(1).max(300).optional(),
    /** Roles that own this problem, best first. */
    owners: words.min(1),
  }).strict()).max(30).refine(uniqueIds, "ids must be unique").optional(),
  /** One line for the welcome: that the owner is part of a group and glad to introduce somebody else. */
  group: z.string().trim().min(1).max(300).optional(),
  /** Requests per week, and how they are split. Default 20 = 10 daily + 5 applications + 5 held back. */
  weekly: z.object({ total: count, daily: count, applications: count, held: count }).strict()
    .refine((w) => w.daily + w.applications + w.held <= w.total, "daily, applications and held together must not pass the total")
    .optional(),
  /** Working days between their yes and the welcome draft. Default 2. */
  welcomeAfterWorkingDays: z.number().int().min(0).max(20).optional(),
  /** Days that are not working days, as YYYY-MM-DD. */
  holidays: z.array(z.iso.date()).max(400).optional(),
  /** Characters in a connection note. Default 200. */
  noteMaxLength: z.number().int().min(50).max(300).optional(),
  /** Sent messages needed before a result is more than "too few to say". Default 10. */
  minimumResults: z.number().int().positive().max(1000).optional(),
  /** Paid LinkedIn: write directly to people who are not connected yet. Off by default. */
  paidDirectMessages: z.boolean().optional(),
  /** Agents that work for the same owner and may ask for contacts. */
  agents: z.array(z.object({
    id: slug,
    label,
    /** What it sells, in one line. */
    product: z.string().trim().min(1).max(300),
    words: words.optional(),
    /** Roles its product is for. */
    roles: words.min(1),
  }).strict()).max(20).refine(uniqueIds, "ids must be unique").optional(),
  dealframe: z.object({
    apiKey: z.string().regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/, 'Store a reference such as "env:DEALFRAME_API_KEY", never the key').optional(),
    /** DealFrame calls its credits "actions". Metered tools stay off at 0, the default. */
    dailyActionLimit: count.optional(),
  }).strict().optional(),
}).strict();
export type TwoForToday = z.input<typeof TwoForTodaySchema>;

export const DEFAULT_WEEKLY = { total: 20, daily: 10, applications: 5, held: 5 } as const;

/** The section with every default filled in. */
export function twoForTodaySettings(raw: unknown) {
  const value = TwoForTodaySchema.parse(raw ?? {});
  return {
    enabled: value.enabled ?? false,
    perDay: value.perDay ?? 2,
    minimumScore: value.minimumScore ?? 55,
    maxAgeDays: value.maxAgeDays ?? 21,
    offers: value.offers ?? [],
    group: value.group ?? null,
    weekly: value.weekly ?? { ...DEFAULT_WEEKLY },
    welcomeAfterWorkingDays: value.welcomeAfterWorkingDays ?? 2,
    holidays: value.holidays ?? [],
    noteMaxLength: value.noteMaxLength ?? 200,
    minimumResults: value.minimumResults ?? 10,
    paidDirectMessages: value.paidDirectMessages ?? false,
    agents: value.agents ?? [],
    dealframe: { apiKey: value.dealframe?.apiKey ?? null, dailyActionLimit: value.dealframe?.dailyActionLimit ?? 0 },
  };
}
export type TwoSettings = ReturnType<typeof twoForTodaySettings>;
