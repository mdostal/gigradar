/**
 * Pure helpers for the Workboard Custom Component Canvas and structured detail
 * views:
 *  - Builds strictly sandboxed iframe `srcDoc` HTML that inherits GigRadar's
 *    active CSS theme variables without ever enabling `allow-same-origin`.
 *  - Sanitizes external links to `http:` / `https:` only.
 *  - Parses lightweight Markdown into safe structured blocks for collapsible
 *    detail drawers (zero raw HTML injection).
 */

export const THEME_CSS_VAR_NAMES = [
  "--page-bg",
  "--surface-bg",
  "--surface-bg-raised",
  "--surface-border",
  "--surface-border-strong",
  "--text-primary",
  "--text-secondary",
  "--text-faint",
  "--accent",
  "--accent-ink",
  "--accent-dim",
  "--tier-green",
  "--tier-yellow",
  "--tier-red",
  "--status-ok-fg",
  "--status-ok-bg",
  "--status-ok-border",
  "--status-warn-fg",
  "--status-warn-bg",
  "--status-warn-border",
  "--status-err-fg",
  "--status-err-bg",
  "--status-err-border",
  "--status-info-fg",
  "--status-info-bg",
  "--status-info-border",
  "--status-muted-fg",
  "--status-muted-bg",
  "--status-muted-border",
  "--font-heading",
  "--font-body",
  "--font-mono",
] as const;

export const DEFAULT_RADAR_THEME_VARS: Record<string, string> = {
  "--page-bg": "#0a1011",
  "--surface-bg": "#10191b",
  "--surface-bg-raised": "#16262a",
  "--surface-border": "#223335",
  "--surface-border-strong": "#33494c",
  "--text-primary": "#dbeae7",
  "--text-secondary": "#86a6a2",
  "--text-faint": "#51706c",
  "--accent": "#4cd6e6",
  "--accent-ink": "#06181a",
  "--accent-dim": "rgba(76, 214, 230, 0.14)",
  "--tier-green": "#4ade80",
  "--tier-yellow": "#facc15",
  "--tier-red": "#f87171",
  "--status-ok-fg": "#6ee7b7",
  "--status-ok-bg": "#064e3b",
  "--status-ok-border": "#047857",
  "--status-warn-fg": "#fde68a",
  "--status-warn-bg": "#451a03",
  "--status-warn-border": "#b45309",
  "--status-err-fg": "#fecaca",
  "--status-err-bg": "#450a0a",
  "--status-err-border": "#b91c1c",
  "--status-info-fg": "#bfdbfe",
  "--status-info-bg": "#172554",
  "--status-info-border": "#1d4ed8",
  "--status-muted-fg": "#cbd5e1",
  "--status-muted-bg": "#1e293b",
  "--status-muted-border": "#334155",
  "--font-heading": '"Arial Narrow", "Helvetica Neue Condensed", Arial, sans-serif',
  "--font-body": '"Arial Narrow", "Helvetica Neue Condensed", Arial, sans-serif',
  "--font-mono": 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
};

/** Escapes CSS values so closing style tags can never break out of `<style>`. */
function sanitizeCssValue(value: string): string {
  return value.replace(/<\/style/gi, "<\\/style").replace(/[\r\n]/g, " ").trim();
}

/**
 * Builds the injected `<style>` block exposing GigRadar's active theme CSS
 * variables plus clean native base styling inside a sandboxed widget iframe.
 */
export function buildThemeStyleBlock(themeVars: Record<string, string>): string {
  const merged = { ...DEFAULT_RADAR_THEME_VARS, ...themeVars };
  const declarations = THEME_CSS_VAR_NAMES.map((name) => {
    const val = merged[name];
    return val ? `  ${name}: ${sanitizeCssValue(val)};` : null;
  })
    .filter((line): line is string => line !== null)
    .join("\n");

  return `<style data-gigradar-theme="1">
:root {
${declarations}
  color-scheme: light dark;
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--surface-bg);
  color: var(--text-primary);
  font-family: var(--font-body);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
body { padding: 14px; }
h1, h2, h3, h4 {
  font-family: var(--font-heading);
  color: var(--text-primary);
  margin: 0 0 8px 0;
}
p { margin: 0 0 8px 0; color: var(--text-secondary); }
a { color: var(--accent); }
code, pre { font-family: var(--font-mono); }
button, input, select, textarea {
  font-family: inherit;
  color: var(--text-primary);
  background: var(--surface-bg-raised);
  border: 1px solid var(--surface-border);
  border-radius: 6px;
  padding: 6px 10px;
}
button {
  cursor: pointer;
  transition: border-color 120ms ease, background 120ms ease;
}
button:hover { border-color: var(--accent); }
table { width: 100%; border-collapse: collapse; }
th, td {
  text-align: left;
  padding: 6px 8px;
  border-bottom: 1px solid var(--surface-border);
}
th { color: var(--text-secondary); font-weight: 600; }
</style>`;
}

const SANDBOX_CSP_META = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob: https:; font-src data:;" />`;

/**
 * Wraps or enhances AI-authored HTML/JS into a self-contained `srcDoc` string
 * with GigRadar's theme tokens and a restrictive CSP meta tag.
 * Must always be rendered inside `<iframe sandbox="allow-scripts" />` (never
 * `allow-same-origin`).
 */
export function buildSandboxedWidgetSrcDoc(
  htmlContent: string,
  themeVars: Record<string, string> = {},
): string {
  const styleBlock = buildThemeStyleBlock(themeVars);
  const headInjection = `${SANDBOX_CSP_META}\n${styleBlock}`;
  const trimmed = htmlContent.trim();

  if (/<head[\s>]/i.test(trimmed)) {
    return trimmed.replace(/<head([^>]*)>/i, `<head$1>\n${headInjection}\n`);
  }
  if (/<html[\s>]/i.test(trimmed)) {
    return trimmed.replace(/<html([^>]*)>/i, `<html$1>\n<head>\n<meta charset="utf-8" />\n${headInjection}\n</head>`);
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
${headInjection}
</head>
<body>
${trimmed}
</body>
</html>`;
}

/** Returns the URL only when it uses http: or https:, blocking javascript:/data: links. */
export function safeExternalUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export type DetailBlock =
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "kv"; entries: Array<{ label: string; value: string }> }
  | { kind: "code"; text: string }
  | { kind: "paragraph"; text: string };

/**
 * Parses lightweight Markdown details into clean structured blocks so the
 * collapsible Details drawer renders scannable typography without raw walls
 * of markdown or unsafe HTML injection.
 */
export function parseDetailsBlocks(raw: string): DetailBlock[] {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const blocks: DetailBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ kind: "code", text: codeLines.join("\n") });
      continue;
    }

    // Heading (#, ##, ###)
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch && headingMatch[1] && headingMatch[2]) {
      blocks.push({
        kind: "heading",
        level: headingMatch[1].length,
        text: headingMatch[2].trim(),
      });
      i += 1;
      continue;
    }

    // Bullet list (- or *)
    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^[-*]\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "list", ordered: false, items });
      continue;
    }

    // Ordered list (1. 2.)
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "list", ordered: true, items });
      continue;
    }

    // Key: Value pairs (**Key**: Value or Key: Value)
    const kvRegex = /^(?:\*\*([^*]{1,40})\*\*|([A-Za-z][A-Za-z0-9 _/-]{1,32})):\s+(.+)$/;
    if (kvRegex.test(trimmed)) {
      const entries: Array<{ label: string; value: string }> = [];
      while (i < lines.length) {
        const m = (lines[i] ?? "").trim().match(kvRegex);
        if (!m || !m[3]) break;
        entries.push({ label: (m[1] ?? m[2] ?? "").trim(), value: m[3].trim() });
        i += 1;
      }
      blocks.push({ kind: "kv", entries });
      continue;
    }

    // Paragraph lines until blank line or structural marker
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = (lines[i] ?? "").trim();
      if (
        !cur ||
        cur.startsWith("```") ||
        /^#{1,4}\s+/.test(cur) ||
        /^[-*]\s+/.test(cur) ||
        /^\d+\.\s+/.test(cur)
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ kind: "paragraph", text: paraLines.join(" ") });
    }
  }

  return blocks;
}
