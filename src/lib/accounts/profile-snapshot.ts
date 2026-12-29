import { z } from "zod";

export const ProfileViewSchema = z.enum(["public", "preview", "client", "editor", "pro"]);
export type ProfileView = z.infer<typeof ProfileViewSchema>;

const text = z.string().trim().min(1).max(20000);
const list = z.array(text).max(500).optional();
export const ProfileUrlSchema = z.url({ protocol: /^https?$/ }).refine((url) => {
  const parsed = URL.parse(url);
  return parsed !== null && !parsed.username && !parsed.password;
}, "Profile URLs cannot include credentials.");

const EmploymentSchema = z.strictObject({
  employer: text,
  title: text.optional(),
  start: z.iso.date().or(z.string().regex(/^\d{4}(?:-(?:0[1-9]|1[0-2]))?$/)).optional(),
  end: z.iso.date().or(z.string().regex(/^\d{4}(?:-(?:0[1-9]|1[0-2]))?$/)).nullable().optional(),
});

const WorkSchema = z.strictObject({
  employment: z.array(EmploymentSchema).max(500).optional(),
  jobTypes: list,
  availability: text.optional(),
});

export const HimalayasSchema = z.strictObject({
  overview: z.strictObject({ talentUrl: ProfileUrlSchema.optional() }),
  experience: WorkSchema.optional(),
  preferences: WorkSchema.optional(),
  privacy: z.enum(["public", "private", "unlisted"]).optional(),
  controls: z.array(z.strictObject({
    label: z.enum(["visibility", "verification", "plan", "connected agents"]),
    value: text,
    url: ProfileUrlSchema,
  })),
  talent: WorkSchema.extend({ compensationVisible: z.boolean() }).optional(),
});

export const ProfileFieldsSchema = z.strictObject({
  himalayas: HimalayasSchema.optional(),
  jobTypes: list,
  headline: text.optional(),
  location: text.optional(),
  summary: text.optional(),
  titles: list,
  skills: list,
  employment: z.array(EmploymentSchema).max(500).optional(),
  rate: text.optional(),
  availability: text.optional(),
  links: z.array(ProfileUrlSchema).max(500).optional(),
  testimonialCount: z.number().int().nonnegative().optional(),
  completenessHints: list,
  // #661 board care: what decides whether clients see the profile, and what boards add.
  published: z.boolean().optional(),
  visibility: z.enum(["public", "unlisted", "hidden", "private"]).optional(),
  imageCount: z.number().int().nonnegative().optional(),
  coverImage: z.boolean().optional(),
  resumeFile: z.strictObject({ title: text, uploadedAt: text.optional() }).optional(),
  offer: text.optional(),
});

export const ProfileCaptureSchema = z.strictObject({
  url: ProfileUrlSchema.optional(),
  views: z.array(ProfileFieldsSchema.extend({ view: ProfileViewSchema.optional() })).min(1).max(5),
});

export type ProfileFields = z.infer<typeof ProfileFieldsSchema>;
export interface ProfileSnapshot {
  accountId: string;
  platform: string;
  takenAt: string;
  view: ProfileView;
  url?: string;
  fields: ProfileFields;
}

export function diffProfileFields(previous: ProfileFields, current: ProfileFields) {
  return (Object.keys(ProfileFieldsSchema.shape) as (keyof ProfileFields)[]).flatMap((field) => {
    const before = previous[field] ?? null;
    const after = current[field] ?? null;
    return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ field, before, after }];
  });
}

function mergeUniqueStrings(base?: string[], incoming?: string[]): string[] | undefined {
  const merged = Array.from(new Set([...(base ?? []), ...(incoming ?? [])]));
  return merged.length ? merged : undefined;
}

function mergeEmployment(
  base?: ProfileFields["employment"],
  incoming?: ProfileFields["employment"],
): ProfileFields["employment"] | undefined {
  const byKey = new Map<string, NonNullable<ProfileFields["employment"]>[number]>();
  for (const item of [...(base ?? []), ...(incoming ?? [])]) {
    const key = [item.employer, item.title ?? "", item.start ?? ""].map((s) => s.trim().toLowerCase()).join("|");
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...item });
    } else {
      byKey.set(key, {
        employer: existing.employer || item.employer,
        title: existing.title ?? item.title,
        start: existing.start ?? item.start,
        end: existing.end !== undefined ? existing.end : item.end,
      });
    }
  }
  const merged = Array.from(byKey.values());
  return merged.length ? merged : undefined;
}

/** Merges profile fields read from separate tabs/detail pages into one snapshot. */
export function mergeProfileFields(base: ProfileFields, incoming: ProfileFields): ProfileFields {
  const merged: ProfileFields = {
    himalayas: incoming.himalayas ?? base.himalayas,
    jobTypes: mergeUniqueStrings(base.jobTypes, incoming.jobTypes),
    headline: incoming.headline ?? base.headline,
    location: incoming.location ?? base.location,
    summary: incoming.summary ?? base.summary,
    titles: mergeUniqueStrings(base.titles, incoming.titles),
    skills: mergeUniqueStrings(base.skills, incoming.skills),
    employment: mergeEmployment(base.employment, incoming.employment),
    rate: incoming.rate ?? base.rate,
    availability: incoming.availability ?? base.availability,
    links: mergeUniqueStrings(base.links, incoming.links),
    testimonialCount: incoming.testimonialCount ?? base.testimonialCount,
    completenessHints: mergeUniqueStrings(base.completenessHints, incoming.completenessHints),
    published: incoming.published ?? base.published,
    visibility: incoming.visibility ?? base.visibility,
    imageCount: incoming.imageCount ?? base.imageCount,
    coverImage: incoming.coverImage ?? base.coverImage,
    resumeFile: incoming.resumeFile ?? base.resumeFile,
    offer: incoming.offer ?? base.offer,
  };
  for (const key of Object.keys(merged) as (keyof ProfileFields)[]) {
    if (merged[key] === undefined) delete merged[key];
  }
  return merged;
}
