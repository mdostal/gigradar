// Refer out (#659): the people in the owner's network who agreed to be
// matched to gigs the owner passes on. A person is saved only with a
// recorded yes to being matched; removing them deletes everything kept
// about them.
import { z } from "zod";

export const REFERRAL_WORK_TYPES = ["fractional", "interim", "contract", "full-time"] as const;
export type ReferralWorkType = (typeof REFERRAL_WORK_TYPES)[number];

export const ReferralRateSchema = z
  .object({
    min: z.number().positive().optional(),
    max: z.number().positive().optional(),
    unit: z.enum(["hour", "month", "year"]),
  })
  .refine((r) => r.min !== undefined || r.max !== undefined, { message: "give min, max or both" })
  .refine((r) => r.min === undefined || r.max === undefined || r.min <= r.max, { message: "min is above max" });

export const MatchConsentSchema = z.object({
  /** When the person said yes to being matched (ISO date or datetime). */
  at: z.union([z.iso.datetime({ offset: true }), z.iso.date()]),
  /** How the yes was given, e.g. "said yes by email". */
  how: z.string().trim().min(1),
});

export const ReferralPersonSchema = z.object({
  name: z.string().trim().min(1),
  skills: z.array(z.string().trim().min(1)).min(1),
  workTypes: z.array(z.enum(REFERRAL_WORK_TYPES)).min(1),
  rate: ReferralRateSchema.optional(),
  /** Regions the person works from, matched like `Needs.locations`. Empty or unset: anywhere. */
  locations: z.array(z.string().trim().min(1)).optional(),
  remoteOnly: z.boolean().optional(),
  /** A short summary or resume text, shared with an employer only after both yeses. */
  resumeText: z.string().optional(),
  consent: MatchConsentSchema,
});

export type ReferralPersonInput = z.infer<typeof ReferralPersonSchema>;
export type ReferralRate = z.infer<typeof ReferralRateSchema>;
