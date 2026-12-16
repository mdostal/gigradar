// The owner's stored base resume as a bullet pool for the tailored resume
// (PANT-2816). A graph-only resume can come out thin: an employer whose
// evidence holds one "Stack:" line, or none. The base resume the resume
// rules pick for the listing already holds curated accomplishment bullets
// per employer, written by the owner, so those go first and the graph's
// evidence fills in after them.
//
// Bullets are read from the stored file's text and quoted as they stand (a
// bullet wrapped over two lines is joined with one space); nothing is
// rewritten. A file that cannot be read gives no bullets, never an error.
import { chooseResume, type ResumeOverride } from "../apply/resume-choice.js";
import { extractPdfText } from "../content/ingest.js";
import { foldText, keyTokens } from "../store/text-key.js";
import type { ApplyProfileConfig, Gig } from "../types.js";
import { loadResume } from "./resume-store.js";

/** A stored resume's id and its text. */
export interface BaseResume {
  id: string;
  text: string;
}

/**
 * The text of the stored resume chooseResume() picks for `gig`, or null when
 * none is chosen or its file cannot be read.
 */
export async function loadBaseResume(
  gig: Pick<Gig, "title" | "description">,
  applyProfile: Pick<ApplyProfileConfig, "resumes" | "resumeRules" | "defaultResumeId"> | undefined,
  override?: ResumeOverride | null,
): Promise<BaseResume | null> {
  try {
    const choice = chooseResume(gig, applyProfile, override);
    const record = applyProfile?.resumes?.find(({ id }) => id === choice.resumeId);
    if (!record) return null;
    const file = loadResume(record.path);
    if (!file) return null;
    const text = file.mediaType === "application/pdf" ? await extractPdfText(file.data) : file.data.toString("utf8");
    return text.trim() ? { id: record.id, text } : null;
  } catch {
    return null;
  }
}

const BULLET = /^\s*(?:[•●▪◦‣∙*–—-]|\d{1,2}[.)])\s+/;
const SECTION = /^\s*(?:(?:work|professional|relevant)\s+)?(?:experience|employment(?:\s+history)?|projects?|education|(?:technical\s+)?skills|certifications?|summary|profile|awards|publications|volunteer(?:ing)?|interests|languages|references)\s*:?\s*$/i;

/** One bullet of the resume: its text on one line, and the line it starts on. */
interface Bullet {
  text: string;
  line: number;
}

/** Every bullet of `text` in order. A line under a bullet that is indented or opens in lower case, while the bullet has not ended, continues it. */
export function resumeBullets(text: string): Bullet[] {
  const bullets: Bullet[] = [];
  let open: Bullet | null = null;
  text.split(/\r?\n/).forEach((raw, line) => {
    const plain = raw.trim();
    if (!plain) {
      open = null;
    } else if (BULLET.test(raw)) {
      open = { text: raw.replace(BULLET, "").replace(/\s+/g, " ").trim(), line };
      bullets.push(open);
    } else if (open && !/[.!?]$/.test(open.text) && !SECTION.test(plain) && (/^\s/.test(raw) || /^\p{Ll}/u.test(plain))) {
      open.text = `${open.text} ${plain.replace(/\s+/g, " ")}`;
    } else {
      open = null;
    }
  });
  return bullets.filter(({ text: bullet }) => bullet.length > 0);
}

const padded = (text: string) => ` ${keyTokens(foldText(text)).join(" ")} `;

/**
 * The bullets the base resume lists under `employer`: those after a line
 * naming it and before the next line naming another employer or opening a
 * section. When the name occurs more than once (a summary, then the role),
 * the block with the most bullets is taken.
 */
export function employerBullets(text: string, employer: string, otherEmployers: string[]): string[] {
  const name = padded(employer);
  if (!name.trim()) return [];
  const others = otherEmployers.map(padded).filter((other) => other.trim() && !name.includes(other) && !other.includes(name));
  const lines = text.split(/\r?\n/);
  const bullets = resumeBullets(text);
  const starts = lines.flatMap((line, index) => (!BULLET.test(line) && padded(line).includes(name) ? [index] : []));
  let best: string[] = [];
  for (const start of starts) {
    const after = lines.findIndex((line, index) => index > start && !BULLET.test(line) && (SECTION.test(line.trim()) || others.some((other) => padded(line).includes(other))));
    const end = after === -1 ? lines.length : after;
    const block = bullets.filter(({ line }) => line > start && line < end).map(({ text: bullet }) => bullet);
    if (block.length > best.length) best = block;
  }
  return best;
}
