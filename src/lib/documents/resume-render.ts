// Rendering a tailored resume (PANT-2013) as Markdown and as a PDF.
//
// Both are deterministic: the same resume and template give the same bytes,
// with no dates, ids or random values in the output. The PDF is a plain
// single-column text PDF in the standard Helvetica fonts, written here with
// no dependency, so an ATS reads its text in order: no tables, columns,
// images or embedded fonts.

/** One line of resume text and the grounding sources it is built from. */
export interface ResumeLine {
  text: string;
  /** Each quote occurs verbatim in the source it names (see tailored-resume.ts). */
  citations: Array<{ id: string; quote: string }>;
}

export interface ResumeEntry {
  title?: ResumeLine;
  /** Plain lines under the title (a role and its dates). */
  lines: ResumeLine[];
  bullets: ResumeLine[];
}

export interface ResumeSection {
  title: string;
  entries: ResumeEntry[];
}

export interface ResumeDocument {
  name: ResumeLine;
  /** Headline and contact lines, owner-set in config. */
  header: ResumeLine[];
  sections: ResumeSection[];
}

export const RESUME_TEMPLATES = ["classic", "compact"] as const;
export type ResumeTemplate = (typeof RESUME_TEMPLATES)[number];

interface Layout {
  margin: number;
  nameSize: number;
  headingSize: number;
  titleSize: number;
  bodySize: number;
  leading: number;
  sectionGap: number;
}

const LAYOUTS: Record<ResumeTemplate, Layout> = {
  classic: { margin: 54, nameSize: 18, headingSize: 12, titleSize: 10.5, bodySize: 10, leading: 1.3, sectionGap: 10 },
  compact: { margin: 40, nameSize: 15, headingSize: 10.5, titleSize: 9.5, bodySize: 9, leading: 1.22, sectionGap: 6 },
};

/** The resume as Markdown: one `#` name, `##` sections, `###` entries, `-` bullets. */
export function renderResumeMarkdown(resume: ResumeDocument): string {
  const out: string[] = [`# ${resume.name.text}`];
  if (resume.header.length) out.push("", resume.header.map((line) => line.text).join(" | "));
  for (const section of resume.sections) {
    out.push("", `## ${section.title}`);
    for (const entry of section.entries) {
      out.push("");
      if (entry.title) out.push(`### ${entry.title.text}`, "");
      for (const line of entry.lines) out.push(line.text, "");
      for (const bullet of entry.bullets) out.push(`- ${bullet.text}`);
    }
  }
  return `${out.join("\n").trimEnd()}\n`;
}

// Standard Helvetica and Helvetica-Bold advance widths (1/1000 em) for
// printable ASCII 32..126, from the Adobe core font metrics.
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556,
  278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667,
  611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833,
  556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
const HELVETICA_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556,
  333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667,
  611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889,
  611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];
// The WinAnsi characters above ASCII a resume commonly holds: [byte, regular width, bold width].
const WIN_ANSI: Record<string, [number, number, number]> = {
  "‘": [0x91, 222, 278], "’": [0x92, 222, 278], "“": [0x93, 333, 500], "”": [0x94, 333, 500],
  "•": [0x95, 350, 350], "–": [0x96, 556, 556], "—": [0x97, 1000, 1000], "·": [0xb7, 278, 278],
};
const SUBSTITUTES: Record<string, string> = { "…": "...", "→": "->", " ": " ", "−": "-" };

/** `text` as WinAnsi bytes: accents dropped, a few typographic marks kept, anything else outside Latin replaced by "?". */
function toWinAnsi(text: string): number[] {
  const bytes: number[] = [];
  for (const char of text.normalize("NFKD").replace(/\p{M}/gu, "")) {
    const win = WIN_ANSI[char];
    if (win) bytes.push(win[0]);
    else if (SUBSTITUTES[char]) bytes.push(...[...SUBSTITUTES[char]!].map((c) => c.charCodeAt(0)));
    else {
      const code = char.charCodeAt(0);
      bytes.push(code >= 32 && code <= 126 ? code : code === 9 ? 32 : 63);
    }
  }
  return bytes;
}

function widthOf(bytes: number[], bold: boolean, size: number): number {
  const table = bold ? HELVETICA_BOLD : HELVETICA;
  let total = 0;
  for (const byte of bytes) {
    if (byte >= 32 && byte <= 126) total += table[byte - 32]!;
    else total += Object.values(WIN_ANSI).find(([b]) => b === byte)?.[bold ? 2 : 1] ?? 556;
  }
  return (total * size) / 1000;
}

/** Breaks `text` into lines no wider than `width` points, at spaces; a word longer than a line is split. */
function wrap(text: string, bold: boolean, size: number, width: number): number[][] {
  const lines: number[][] = [];
  let line: number[] = [];
  for (const word of text.split(/\s+/).filter(Boolean)) {
    let bytes = toWinAnsi(word);
    const candidate = line.length ? [...line, 32, ...bytes] : bytes;
    if (widthOf(candidate, bold, size) <= width) {
      line = candidate;
      continue;
    }
    if (line.length) lines.push(line);
    while (widthOf(bytes, bold, size) > width && bytes.length > 1) {
      let cut = bytes.length - 1;
      while (cut > 1 && widthOf(bytes.slice(0, cut), bold, size) > width) cut--;
      lines.push(bytes.slice(0, cut));
      bytes = bytes.slice(cut);
    }
    line = bytes;
  }
  if (line.length) lines.push(line);
  return lines;
}

function pdfString(bytes: number[]): string {
  return `(${bytes.map((byte) => (byte === 40 || byte === 41 || byte === 92 ? `\\${String.fromCharCode(byte)}` : String.fromCharCode(byte))).join("")})`;
}

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const fixed = (n: number) => (Math.round(n * 100) / 100).toString();

/**
 * The resume as a Letter-size PDF in the template's layout. Text is drawn
 * top to bottom in reading order, one text object per line, so text
 * extraction returns it as written.
 */
export function renderResumePdf(resume: ResumeDocument, template: ResumeTemplate = "classic"): Buffer {
  const layout = LAYOUTS[template];
  const pages: string[][] = [[]];
  const bottom = layout.margin;
  let y = PAGE_HEIGHT - layout.margin;

  const draw = (text: string, opts: { bold?: boolean; size: number; indent?: number; hang?: string; gapBefore?: number }) => {
    const indent = opts.indent ?? 0;
    const hangBytes = opts.hang ? toWinAnsi(opts.hang) : [];
    const hangWidth = opts.hang ? widthOf(hangBytes, !!opts.bold, opts.size) : 0;
    const width = PAGE_WIDTH - 2 * layout.margin - indent - hangWidth;
    const lineHeight = opts.size * layout.leading;
    y -= opts.gapBefore ?? 0;
    wrap(text, !!opts.bold, opts.size, width).forEach((bytes, index) => {
      if (y - lineHeight < bottom) {
        pages.push([]);
        y = PAGE_HEIGHT - layout.margin;
      }
      y -= lineHeight;
      const font = opts.bold ? "F2" : "F1";
      const page = pages[pages.length - 1]!;
      if (index === 0 && opts.hang) {
        page.push(`BT /${font} ${fixed(opts.size)} Tf ${fixed(layout.margin + indent)} ${fixed(y)} Td ${pdfString(hangBytes)} Tj ET`);
      }
      page.push(`BT /${font} ${fixed(opts.size)} Tf ${fixed(layout.margin + indent + hangWidth)} ${fixed(y)} Td ${pdfString(bytes)} Tj ET`);
    });
  };

  draw(resume.name.text, { bold: true, size: layout.nameSize });
  for (const line of resume.header) draw(line.text, { size: layout.bodySize });
  for (const section of resume.sections) {
    draw(section.title.toUpperCase(), { bold: true, size: layout.headingSize, gapBefore: layout.sectionGap });
    for (const entry of section.entries) {
      if (entry.title) draw(entry.title.text, { bold: true, size: layout.titleSize, gapBefore: layout.sectionGap / 2 });
      for (const line of entry.lines) draw(line.text, { size: layout.bodySize });
      for (const bullet of entry.bullets) draw(bullet.text, { size: layout.bodySize, indent: 8, hang: "• " });
    }
  }

  // Objects: 1 catalog, 2 page tree, 3 and 4 fonts, 5 info, then a page and its content stream per page.
  const objects: string[] = [];
  const pageIds = pages.map((_, index) => 6 + index * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objects[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
  objects[5] = `<< /Title ${pdfString(toWinAnsi(resume.name.text))} /Producer (gigradar) >>`;
  pages.forEach((commands, index) => {
    const stream = commands.join("\n");
    objects[pageIds[index]!] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageIds[index]! + 1} 0 R >>`;
    objects[pageIds[index]! + 1] = `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`;
  });

  let body = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(body, "latin1");
    body += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) body += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}
