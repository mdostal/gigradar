// Markdown -> HTML -> signable PDF renderer for contracts (PANT-2594).
//
// Produces:
//   1. Print-grade semantic HTML with embedded @page CSS, deterministic version
//      hash, header/footer metadata, and structured signature blocks.
//   2. A deterministic, zero-dependency Letter-size PDF (same pattern as
//      src/lib/documents/resume-render.ts) with headings, paragraphs, bullet
//      lists, horizontal rules, page-numbered header/footer with version hash,
//      and a signable signature block.
import { createHash } from "node:crypto";

export interface SignatureParty {
  role: string;
  name?: string;
  title?: string;
  company?: string;
}

export interface RenderContractOptions {
  title: string;
  version?: number;
  effectiveDate?: string;
  /** Signature parties to append as a signable block (defaults to Provider & Client). */
  parties?: SignatureParty[];
  /** Set to false to omit the appended signature block (e.g. if already in the markdown). */
  includeSignatureBlock?: boolean;
}

export interface RenderedContract {
  html: string;
  pdfBuffer: Buffer;
  contentHash: string;
  pageCount: number;
}

/** Computes a deterministic 12-char SHA-256 version hash for compiled contract Markdown. */
export function computeContractHash(markdown: string): string {
  return createHash("sha256").update(markdown, "utf8").digest("hex").slice(0, 12);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatInlineHtml(text: string): string {
  const escaped = escapeHtml(text);
  return escaped
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
}

type MdBlock =
  | { kind: "h1"; text: string }
  | { kind: "h2"; text: string }
  | { kind: "h3"; text: string }
  | { kind: "hr" }
  | { kind: "bullet"; text: string }
  | { kind: "numbered"; marker: string; text: string }
  | { kind: "paragraph"; text: string };

function parseMarkdownBlocks(markdown: string): MdBlock[] {
  const blocks: MdBlock[] = [];
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let paragraphLines: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length > 0) {
      blocks.push({ kind: "paragraph", text: paragraphLines.join(" ").trim() });
      paragraphLines = [];
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushParagraph();
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
      flushParagraph();
      blocks.push({ kind: "hr" });
      continue;
    }
    if (line.startsWith("### ")) {
      flushParagraph();
      blocks.push({ kind: "h3", text: line.slice(4).trim() });
      continue;
    }
    if (line.startsWith("## ")) {
      flushParagraph();
      blocks.push({ kind: "h2", text: line.slice(3).trim() });
      continue;
    }
    if (line.startsWith("# ")) {
      flushParagraph();
      blocks.push({ kind: "h1", text: line.slice(2).trim() });
      continue;
    }
    if (/^[-*+]\s+/.test(line)) {
      flushParagraph();
      blocks.push({ kind: "bullet", text: line.replace(/^[-*+]\s+/, "").trim() });
      continue;
    }
    const numbered = line.match(/^(\d+\.)\s+(.*)$/);
    if (numbered) {
      flushParagraph();
      blocks.push({ kind: "numbered", marker: numbered[1]!, text: numbered[2]!.trim() });
      continue;
    }
    paragraphLines.push(line);
  }
  flushParagraph();
  return blocks;
}

const DEFAULT_PARTIES: SignatureParty[] = [
  { role: "Service Provider" },
  { role: "Client" },
];

/** Compiles contract Markdown into print-grade HTML with deterministic version hash & signature block. */
export function renderContractHtml(markdown: string, options: RenderContractOptions): { html: string; contentHash: string } {
  const contentHash = computeContractHash(markdown);
  const blocks = parseMarkdownBlocks(markdown);
  const parties = options.parties ?? DEFAULT_PARTIES;
  const includeSig = options.includeSignatureBlock !== false;

  const bodyParts: string[] = [];
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) {
      bodyParts.push("</ul>");
      inUl = false;
    }
    if (inOl) {
      bodyParts.push("</ol>");
      inOl = false;
    }
  };

  for (const block of blocks) {
    if (block.kind === "bullet") {
      if (inOl) {
        bodyParts.push("</ol>");
        inOl = false;
      }
      if (!inUl) {
        bodyParts.push("<ul>");
        inUl = true;
      }
      bodyParts.push(`<li>${formatInlineHtml(block.text)}</li>`);
      continue;
    }
    if (block.kind === "numbered") {
      if (inUl) {
        bodyParts.push("</ul>");
        inUl = false;
      }
      if (!inOl) {
        bodyParts.push("<ol>");
        inOl = true;
      }
      bodyParts.push(`<li>${formatInlineHtml(block.text)}</li>`);
      continue;
    }

    closeLists();
    switch (block.kind) {
      case "h1":
        bodyParts.push(`<h1>${formatInlineHtml(block.text)}</h1>`);
        break;
      case "h2":
        bodyParts.push(`<h2>${formatInlineHtml(block.text)}</h2>`);
        break;
      case "h3":
        bodyParts.push(`<h3>${formatInlineHtml(block.text)}</h3>`);
        break;
      case "hr":
        bodyParts.push("<hr />");
        break;
      case "paragraph":
        bodyParts.push(`<p>${formatInlineHtml(block.text)}</p>`);
        break;
    }
  }
  closeLists();

  const metaBits = [
    options.version !== undefined ? `Version ${options.version}` : null,
    options.effectiveDate ? `Effective ${options.effectiveDate}` : null,
    `Hash ${contentHash}`,
  ].filter(Boolean);

  const signatureHtml = includeSig
    ? `<section class="signature-block">
  <h2>Signatures</h2>
  <div class="signature-grid">
    ${parties
      .map(
        (p) => `<div class="signature-party">
      <div class="party-role">${escapeHtml(p.role)}</div>
      <div class="sig-line">Signature: ________________________________________</div>
      <div class="sig-field">Name: ${escapeHtml(p.name ?? "___________________________________________")}</div>
      <div class="sig-field">Title: ${escapeHtml(p.title ?? "____________________________________________")}</div>
      ${p.company ? `<div class="sig-field">Company: ${escapeHtml(p.company)}</div>` : ""}
      <div class="sig-field">Date: ____________________________________________</div>
    </div>`,
      )
      .join("\n    ")}
  </div>
</section>`
    : "";

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(options.title)}</title>
  <style>
    @page { size: letter; margin: 0.85in; }
    body { font-family: Georgia, "Times New Roman", serif; font-size: 10.5pt; line-height: 1.45; color: #111; max-width: 7.2in; margin: 0 auto; }
    header.doc-header { border-bottom: 1px solid #ccc; padding-bottom: 8px; margin-bottom: 18px; display: flex; justify-content: space-between; font-family: Helvetica, Arial, sans-serif; font-size: 8.5pt; color: #555; }
    h1 { font-size: 16pt; margin: 0 0 12px; font-family: Helvetica, Arial, sans-serif; }
    h2 { font-size: 12pt; margin: 18px 0 8px; font-family: Helvetica, Arial, sans-serif; border-bottom: 1px solid #e5e5e5; padding-bottom: 3px; }
    h3 { font-size: 10.5pt; margin: 12px 0 6px; font-family: Helvetica, Arial, sans-serif; }
    p { margin: 0 0 10px; }
    ul, ol { margin: 0 0 10px 20px; padding: 0; }
    li { margin-bottom: 4px; }
    hr { border: none; border-top: 1px solid #ccc; margin: 16px 0; }
    .signature-block { page-break-inside: avoid; margin-top: 28px; border-top: 1px solid #999; padding-top: 14px; }
    .signature-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-top: 12px; }
    .party-role { font-weight: bold; font-family: Helvetica, Arial, sans-serif; margin-bottom: 14px; }
    .sig-line, .sig-field { margin-bottom: 10px; font-size: 9.5pt; }
    footer.doc-footer { margin-top: 24px; border-top: 1px solid #e5e5e5; padding-top: 6px; font-family: Helvetica, Arial, sans-serif; font-size: 8pt; color: #666; }
  </style>
</head>
<body>
  <header class="doc-header">
    <span>${escapeHtml(options.title)}</span>
    <span>${escapeHtml(metaBits.join(" · "))}</span>
  </header>
  <main>
    ${bodyParts.join("\n    ")}
    ${signatureHtml}
  </main>
  <footer class="doc-footer">
    Document Hash: ${escapeHtml(contentHash)} · Generated by gigradar
  </footer>
</body>
</html>
`;

  return { html, contentHash };
}

// ---------------------------------------------------------------------------
// Deterministic built-in PDF writer (standard Helvetica Type1 fonts, Letter)
// ---------------------------------------------------------------------------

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
const WIN_ANSI: Record<string, [number, number, number]> = {
  "\u2018": [0x91, 222, 278], "\u2019": [0x92, 222, 278], "\u201c": [0x93, 333, 500], "\u201d": [0x94, 333, 500],
  "\u2022": [0x95, 350, 350], "\u2013": [0x96, 556, 556], "\u2014": [0x97, 1000, 1000], "\u00b7": [0xb7, 278, 278],
};
const SUBSTITUTES: Record<string, string> = { "\u2026": "...", "\u2192": "->", "\u00a0": " ", "\u2212": "-" };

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
  return `(${bytes
    .map((byte) =>
      byte === 40 || byte === 41 || byte === 92 ? `\\${String.fromCharCode(byte)}` : String.fromCharCode(byte),
    )
    .join("")})`;
}

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const MARGIN = 54;
const HEADER_Y = PAGE_HEIGHT - 32;
const FOOTER_Y = 30;
const CONTENT_TOP = PAGE_HEIGHT - 58;
const CONTENT_BOTTOM = 54;
const fixed = (n: number) => (Math.round(n * 100) / 100).toString();

/**
 * Compiles contract Markdown into both print-grade HTML and a deterministic
 * signable Letter-size PDF with header/footer metadata, version hash, and
 * signature blocks.
 */
export function renderContractPdf(markdown: string, options: RenderContractOptions): RenderedContract {
  const { html, contentHash } = renderContractHtml(markdown, options);
  const blocks = parseMarkdownBlocks(markdown);
  const parties = options.parties ?? DEFAULT_PARTIES;
  const includeSig = options.includeSignatureBlock !== false;

  const pages: string[][] = [[]];
  let y = CONTENT_TOP;

  const newPage = () => {
    pages.push([]);
    y = CONTENT_TOP;
  };

  const drawText = (
    text: string,
    opts: { bold?: boolean; size: number; indent?: number; hang?: string; gapBefore?: number; gapAfter?: number },
  ) => {
    const indent = opts.indent ?? 0;
    const hangBytes = opts.hang ? toWinAnsi(opts.hang) : [];
    const hangWidth = opts.hang ? widthOf(hangBytes, !!opts.bold, opts.size) : 0;
    const width = PAGE_WIDTH - 2 * MARGIN - indent - hangWidth;
    const lineHeight = opts.size * 1.35;
    y -= opts.gapBefore ?? 0;

    wrap(text, !!opts.bold, opts.size, width).forEach((bytes, index) => {
      if (y - lineHeight < CONTENT_BOTTOM) newPage();
      y -= lineHeight;
      const font = opts.bold ? "F2" : "F1";
      const page = pages[pages.length - 1]!;
      if (index === 0 && opts.hang) {
        page.push(
          `BT /${font} ${fixed(opts.size)} Tf ${fixed(MARGIN + indent)} ${fixed(y)} Td ${pdfString(hangBytes)} Tj ET`,
        );
      }
      page.push(
        `BT /${font} ${fixed(opts.size)} Tf ${fixed(MARGIN + indent + hangWidth)} ${fixed(y)} Td ${pdfString(bytes)} Tj ET`,
      );
    });
    y -= opts.gapAfter ?? 0;
  };

  const drawRule = (gap = 8) => {
    y -= gap;
    if (y < CONTENT_BOTTOM + 12) newPage();
    const page = pages[pages.length - 1]!;
    page.push(`0.5 w ${fixed(MARGIN)} ${fixed(y)} m ${fixed(PAGE_WIDTH - MARGIN)} ${fixed(y)} l S`);
    y -= gap;
  };

  for (const block of blocks) {
    switch (block.kind) {
      case "h1":
        drawText(stripInlineMarkdown(block.text), { bold: true, size: 15, gapBefore: 4, gapAfter: 6 });
        break;
      case "h2":
        drawText(stripInlineMarkdown(block.text), { bold: true, size: 12, gapBefore: 12, gapAfter: 4 });
        break;
      case "h3":
        drawText(stripInlineMarkdown(block.text), { bold: true, size: 10.5, gapBefore: 8, gapAfter: 3 });
        break;
      case "hr":
        drawRule(8);
        break;
      case "bullet":
        drawText(stripInlineMarkdown(block.text), { size: 10, indent: 12, hang: "\u2022 ", gapAfter: 2 });
        break;
      case "numbered":
        drawText(stripInlineMarkdown(block.text), { size: 10, indent: 12, hang: `${block.marker} `, gapAfter: 2 });
        break;
      case "paragraph":
        drawText(stripInlineMarkdown(block.text), { size: 10, gapAfter: 6 });
        break;
    }
  }

  if (includeSig) {
    // Keep signature block together if near page bottom.
    if (y < CONTENT_BOTTOM + 140) newPage();
    drawRule(12);
    drawText("SIGNATURES", { bold: true, size: 11, gapBefore: 4, gapAfter: 8 });
    for (const party of parties) {
      if (y < CONTENT_BOTTOM + 85) newPage();
      drawText(party.role, { bold: true, size: 10, gapBefore: 6, gapAfter: 4 });
      drawText("Signature: ________________________________________", { size: 9.5, gapAfter: 4 });
      drawText(`Name: ${party.name ?? "___________________________________________"}`, { size: 9.5, gapAfter: 3 });
      drawText(`Title: ${party.title ?? "____________________________________________"}`, { size: 9.5, gapAfter: 3 });
      if (party.company) {
        drawText(`Company: ${party.company}`, { size: 9.5, gapAfter: 3 });
      }
      drawText("Date: ____________________________________________", { size: 9.5, gapAfter: 8 });
    }
  }

  // Stamp deterministic header & footer with page numbers and version hash on every page.
  const totalPages = pages.length;
  const headerText = [
    options.title,
    options.version !== undefined ? `v${options.version}` : null,
    options.effectiveDate ? `Effective ${options.effectiveDate}` : null,
  ]
    .filter(Boolean)
    .join(" | ");

  pages.forEach((commands, idx) => {
    const pageNum = idx + 1;
    const footerText = `Hash ${contentHash} | Page ${pageNum} of ${totalPages}`;
    commands.unshift(
      `BT /F1 8 Tf ${fixed(MARGIN)} ${fixed(HEADER_Y)} Td ${pdfString(toWinAnsi(headerText))} Tj ET`,
      `0.3 w ${fixed(MARGIN)} ${fixed(HEADER_Y - 6)} m ${fixed(PAGE_WIDTH - MARGIN)} ${fixed(HEADER_Y - 6)} l S`,
    );
    commands.push(
      `0.3 w ${fixed(MARGIN)} ${fixed(FOOTER_Y + 10)} m ${fixed(PAGE_WIDTH - MARGIN)} ${fixed(FOOTER_Y + 10)} l S`,
      `BT /F1 8 Tf ${fixed(MARGIN)} ${fixed(FOOTER_Y)} Td ${pdfString(toWinAnsi(footerText))} Tj ET`,
    );
  });

  const objects: string[] = [];
  const pageIds = pages.map((_, index) => 6 + index * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objects[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
  objects[5] = `<< /Title ${pdfString(toWinAnsi(options.title))} /Subject ${pdfString(toWinAnsi(`Hash ${contentHash}`))} /Producer (gigradar) >>`;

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
  for (let id = 1; id < objects.length; id++) {
    body += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  return {
    html,
    pdfBuffer: Buffer.from(body, "latin1"),
    contentHash,
    pageCount: totalPages,
  };
}
