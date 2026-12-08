import { z } from "zod";

export const ProfileViewSchema = z.enum(["public", "preview", "client"]);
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

export const ProfileFieldsSchema = z.strictObject({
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
});

export const ProfileCaptureSchema = z.strictObject({
  url: ProfileUrlSchema.optional(),
  views: z.array(ProfileFieldsSchema.extend({ view: ProfileViewSchema.optional() })).min(1).max(3),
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
