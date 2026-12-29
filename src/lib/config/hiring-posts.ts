// Config.hiringPosts: which hiring posts the owner wants to see, how long
// they are kept and where to look. Everything is optional and core has no
// default role, country or search (docs/hiring-posts.md).
import { z } from "zod";

const label = z.string().trim().min(1).max(120);
const count = z.number().int().nonnegative();
const link = z.url({ protocol: /^https$/ }).max(2000).refine((value) => {
  const { username, password } = new URL(value);
  return !username && !password;
}, "must not contain a user name or password");
const uniqueIds = (items: { id: string }[]) => new Set(items.map((item) => item.id)).size === items.length;

export const HiringPostsSchema = z.object({
  /** The order is the preference. */
  roles: z.array(z.object({ id: label, label }).strict()).refine(uniqueIds, "ids must be unique").optional(),
  /** Absent means no limit. A post that names no country always stays. */
  countries: z.array(label).optional(),
  /** Default "last". */
  equityOnly: z.enum(["last", "aside"]).optional(),
  /** Days after the last sighting until a post is erased. Default 90. */
  keepDays: z.number().int().positive().optional(),
  searches: z.array(z.object({ id: label, label, platform: label, url: link, everyHours: z.number().positive().optional() }).strict())
    .max(20).refine(uniqueIds, "ids must be unique").optional(),
  dailyLimits: z.array(z.object({ platform: label, searches: count.optional(), posts: count.optional() }).strict()).optional(),
  connectionNotes: z.array(z.object({ platform: label, perMonth: count, sourceUrl: link, checkedAt: z.iso.date() }).strict()).optional(),
}).strict();
export type HiringPosts = z.input<typeof HiringPostsSchema>;
