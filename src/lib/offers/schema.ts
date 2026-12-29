// Offer comparison (#725): the shape of one job offer. Every number is a
// Figure that says where it came from: the offer letter, a lookup (with its
// source and date) or an estimate. The compare step carries those labels
// through to every row it prints.
import { z } from "zod";

export const FIGURE_SOURCES = ["letter", "looked-up", "estimate"] as const;
export type FigureSource = (typeof FIGURE_SOURCES)[number];

export const FigureSchema = z
  .object({
    value: z.number().finite(),
    source: z.enum(FIGURE_SOURCES),
    /** Where a looked-up number came from (a site, a filing). Required for `looked-up`. */
    lookedUpFrom: z.string().trim().min(1).optional(),
    /** The day a looked-up number is for. Required for `looked-up`. */
    asOf: z.iso.date().optional(),
    note: z.string().trim().min(1).optional(),
  })
  .superRefine((f, ctx) => {
    if (f.source !== "looked-up") return;
    if (!f.lookedUpFrom) ctx.addIssue({ code: "custom", path: ["lookedUpFrom"], message: "a looked-up number needs its source" });
    if (!f.asOf) ctx.addIssue({ code: "custom", path: ["asOf"], message: "a looked-up number needs the date it is for" });
  });
export type Figure = z.infer<typeof FigureSchema>;

export const VestingSchema = z
  .object({
    totalMonths: z.number().int().min(1).max(120).default(48),
    cliffMonths: z.number().int().min(0).max(120).default(12),
    /** Months between vest dates after the cliff: 1 monthly, 3 quarterly, 12 yearly. */
    everyMonths: z.number().int().min(1).max(12).default(1),
    /**
     * Share of the grant vesting in each grant year, in percent, for a
     * back-loaded (or front-loaded) schedule, e.g. [5, 15, 40, 40]. One entry
     * per grant year; must add up to 100. Omit for an even schedule.
     */
    yearPercents: z.array(z.number().min(0).max(100)).min(1).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.totalMonths % v.everyMonths !== 0) {
      ctx.addIssue({ code: "custom", path: ["everyMonths"], message: "totalMonths must be a whole number of vest periods" });
    }
    if (v.cliffMonths > v.totalMonths) {
      ctx.addIssue({ code: "custom", path: ["cliffMonths"], message: "the cliff cannot be after the last vest date" });
    }
    if (v.yearPercents) {
      const years = Math.ceil(v.totalMonths / 12);
      if (v.yearPercents.length !== years) {
        ctx.addIssue({ code: "custom", path: ["yearPercents"], message: `needs one percent per grant year (${years})` });
      }
      const sum = v.yearPercents.reduce((a, b) => a + b, 0);
      if (Math.abs(sum - 100) > 0.01) {
        ctx.addIssue({ code: "custom", path: ["yearPercents"], message: `must add up to 100 (got ${sum})` });
      }
    }
  });
export type Vesting = z.infer<typeof VestingSchema>;

export const GRANT_KINDS = ["rsu", "option"] as const;
export const COMPANY_KINDS = ["public", "private"] as const;

export const GrantSchema = z
  .object({
    label: z.string().trim().min(1).optional(),
    kind: z.enum(GRANT_KINDS),
    company: z.enum(COMPANY_KINDS),
    shares: FigureSchema,
    /** The per-share price the offer used to value or size the grant. */
    offerPrice: FigureSchema.optional(),
    /** Public company: the market price on the offer day (looked up). */
    marketPrice: FigureSchema.optional(),
    /** Options: the exercise (strike) price per share. */
    strikePrice: FigureSchema.optional(),
    /** Private company: the investors' preferred price. Shown, never counted as value. */
    preferredPrice: FigureSchema.optional(),
    /** Private company: an estimate of what one common share is worth (e.g. the 409A price). */
    commonPrice: FigureSchema.optional(),
    /** The day the offer was made; the market price should be for this day. */
    offerDate: z.iso.date().optional(),
    vesting: VestingSchema,
    /** First day of vesting; defaults to the offer's start date. */
    vestStart: z.iso.date().optional(),
    /** A refresh grant on top of the initial offer. */
    refresh: z.boolean().default(false),
    /** Whether the grant is promised in writing. A refresh grant counts only when this is true. */
    inWriting: z.boolean().optional(),
  })
  .superRefine((g, ctx) => {
    if (g.kind === "option" && !g.strikePrice) {
      ctx.addIssue({ code: "custom", path: ["strikePrice"], message: "an option grant needs its strike price" });
    }
    if (g.company === "public" && g.commonPrice) {
      ctx.addIssue({ code: "custom", path: ["commonPrice"], message: "commonPrice is for a private company; use marketPrice" });
    }
  });
export type Grant = z.infer<typeof GrantSchema>;

const YearAmountSchema = z.object({
  /** Offer year the money is paid in, 1 to 4. */
  year: z.number().int().min(1).max(4),
  amount: FigureSchema,
});

export const SIDE_WORK = ["allowed", "not-allowed", "ask", "unknown"] as const;

export const GrowthSchema = z.object({
  /** Expected yearly raise of base (and of a bonus set as a share of base), in percent. */
  baseRaisePct: FigureSchema.optional(),
  /** Expected yearly share price growth, in percent. */
  sharePriceGrowthPct: FigureSchema.optional(),
});
export type Growth = z.infer<typeof GrowthSchema>;

export const OfferSchema = z.object({
  label: z.string().trim().min(1),
  currency: z.string().trim().min(3).max(3).default("USD"),
  startDate: z.iso.date(),
  /** Yearly base salary. */
  base: FigureSchema,
  /** Yearly target bonus, as money. */
  bonusTarget: FigureSchema.optional(),
  /** Bonus amounts promised regardless of performance, by offer year. */
  bonusGuaranteed: z.array(YearAmountSchema).default([]),
  /** Sign-on payments by the offer year each is paid in. */
  signOn: z.array(YearAmountSchema).default([]),
  /** Yearly value of benefits (health, retirement match, ...). */
  benefits: FigureSchema.optional(),
  sideWork: z.enum(SIDE_WORK).default("unknown"),
  grants: z.array(GrantSchema).default([]),
  /** Growth for this offer; overrides the comparison's defaults. */
  growth: GrowthSchema.optional(),
  notes: z.string().optional(),
});
export type Offer = z.infer<typeof OfferSchema>;

/**
 * An offer being typed in or corrected: every field optional and no defaults
 * filled in, so a partial save or correction never blanks a field it did not
 * name (OfferSchema.partial() would still fill grants: [] and the like).
 */
export const OfferDraftSchema = OfferSchema.extend({
  currency: z.string().trim().min(3).max(3).optional(),
  bonusGuaranteed: z.array(YearAmountSchema).optional(),
  signOn: z.array(YearAmountSchema).optional(),
  sideWork: z.enum(SIDE_WORK).optional(),
  grants: z.array(GrantSchema).optional(),
}).partial();
export type OfferInput = z.input<typeof OfferSchema>;
