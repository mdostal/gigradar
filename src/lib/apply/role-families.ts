// Built-in role families a resume rule can name (PANT-3062). A rule with
// `roleFamily` matches a gig whose title belongs to that family, so the owner
// maps a whole kind of role to a resume without writing a pattern. The
// families say nothing about any one owner: which resume a family gets is
// the owner's rule in config.

export const ROLE_FAMILIES = ["teaching"] as const;
export type RoleFamily = (typeof ROLE_FAMILIES)[number];

/** What each family's titles say, tested case-insensitively against the gig title. */
const TITLE_PATTERNS: Record<RoleFamily, RegExp> = {
  // "Adjunct Faculty", "Lecturer in Computer Science", "Coding Bootcamp Instructor", "Assoc. Professor".
  teaching: /\b(?:teach(?:er|ing)?|instructor|lecturer|professor|prof|faculty|adjunct|tutor|educator|curriculum|courseware|teaching assistant|bootcamp|academic|dean)\b/i,
};

/** Readable names for reasons and the config UI. */
export const ROLE_FAMILY_LABELS: Record<RoleFamily, string> = {
  teaching: "Teaching / faculty",
};

/** True when `title` belongs to `family`. */
export function inRoleFamily(family: RoleFamily, title: string): boolean {
  return TITLE_PATTERNS[family].test(title);
}
