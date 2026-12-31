// The names people know job platforms by.
const PLATFORM_LABELS: Record<string, string> = {
  "linkedin-easy-apply": "LinkedIn Easy Apply",
  ashby: "Ashby",
  lever: "Lever",
  greenhouse: "Greenhouse",
  ladders: "Ladders",
  indeed: "Indeed",
  ziprecruiter: "ZipRecruiter",
  dice: "Dice",
  glassdoor: "Glassdoor",
  builtin: "Built In",
  "builtin-signed-in": "Built In",
  wellfound: "Wellfound",
  mail: "Mail leads",
  email: "Mail leads",
  "gmail-digest": "Mail leads",
  direct: "Direct",
};

export function platformLabel(id: string): string {
  return Object.hasOwn(PLATFORM_LABELS, id) ? PLATFORM_LABELS[id]! : id;
}
