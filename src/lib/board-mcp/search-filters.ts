import { z } from "zod";

// Strip unknown settings at the transport boundary, including credential fields.
const text = z.string().trim().min(1).max(500);
const strings = z.array(text).max(50);
const flag = z.boolean();
const page = z.number().int().positive();

export const publicSearchArgs = {
  dice: z.object({
    keyword: text, page_number: page, jobs_per_page: page.max(100),
    location: text, radius: page, radius_unit: text, posted_date: text, sort: text,
    workplace_types: strings, employment_types: strings, employer_types: strings,
    willing_to_sponsor: flag, easy_apply: flag, company_name: text,
  }).partial().required({ keyword: true }),
  himalayas: z.object({
    keyword: text, page, country: text, exclude_worldwide: flag, worldwide: flag,
    experience: text, type: text, salary_min: z.number(), salary_max: z.number(),
    currency: text, salary_required: flag, markets: text, benefits: text,
    companies: text, hide_ai_training: flag, languages: strings, sort: text,
  }).partial(),
};
