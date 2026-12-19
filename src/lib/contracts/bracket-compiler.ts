// Typed Markdown bracket compiler for contracts (PANT-2594).
//
// Supports:
//   - Typed value brackets: `{{start_date:date}}`, `{{monthly_fee:currency_cents}}`,
//     `{{monthly_hours_cap:number}}`, `{{billing_day:integer}}`, `{{client_name}}` (defaults to string).
//   - Conditional option blocks (multi-tier clauses):
//     `{{#option tier_a}}...{{/option}}`
//   - Strict fail-closed compilation: refuses to produce a sendable contract if
//     any bracket is missing, empty, mistyped, or if any stray `{{...}}` remains.

export const BRACKET_TYPES = [
  "string",
  "date",
  "number",
  "integer",
  "currency_cents",
  "boolean",
] as const;
export type BracketType = (typeof BRACKET_TYPES)[number];

export interface BracketDescriptor {
  name: string;
  type: BracketType;
  raw: string;
}

export interface BracketCompilationErrorDetail {
  bracket: string;
  kind: "unresolved" | "invalid_type" | "invalid_syntax" | "stray_bracket";
  expectedType?: BracketType;
  message: string;
}

export interface CompileContractOptions {
  values: Record<string, unknown>;
  /** Option block keys to include (`{{#option key}}...{{/option}}`). Keys present with truthy `values[key]` are also included. */
  selectedOptions?: readonly string[];
  /** Optional explicit type schema overriding or supplementing inline `:type` annotations. */
  schema?: Record<string, BracketType>;
}

export type CompileContractResult =
  | {
      ok: true;
      markdown: string;
      resolvedBrackets: Record<string, string>;
      includedOptions: string[];
    }
  | {
      ok: false;
      errors: BracketCompilationErrorDetail[];
      unresolvedBrackets: string[];
    };

export class ContractCompilationError extends Error {
  readonly errors: BracketCompilationErrorDetail[];
  readonly unresolvedBrackets: string[];

  constructor(errors: BracketCompilationErrorDetail[], unresolvedBrackets: string[]) {
    const summary = errors.map((e) => `${e.bracket}: ${e.message}`).join("; ");
    super(`Contract compilation failed: ${summary}`);
    this.name = "ContractCompilationError";
    this.errors = errors;
    this.unresolvedBrackets = unresolvedBrackets;
  }
}

const OPTION_BLOCK_RE = /\{\{#option\s+([a-zA-Z0-9_-]+)\}\}([\s\S]*?)\{\{\/option\}\}/g;
const VALUE_BRACKET_RE = /\{\{\s*([a-zA-Z0-9_.-]+)(?:\s*:\s*([a-zA-Z0-9_]+))?\s*\}\}/g;
const STRAY_BRACKET_RE = /\{\{[^}]*\}\}/g;

function isBracketType(value: string): value is BracketType {
  return (BRACKET_TYPES as readonly string[]).includes(value);
}

/** Inspects a Markdown template and returns all declared value brackets and option block keys. */
export function extractTemplateBrackets(templateMd: string): {
  brackets: BracketDescriptor[];
  options: string[];
} {
  const optionsSet = new Set<string>();
  const bracketsMap = new Map<string, BracketDescriptor>();

  for (const match of templateMd.matchAll(OPTION_BLOCK_RE)) {
    const optKey = match[1];
    if (optKey) optionsSet.add(optKey);
  }

  // Strip option tags (keeping inner content) so brackets inside option blocks are discovered too.
  const flattened = templateMd.replace(OPTION_BLOCK_RE, "$2");
  for (const match of flattened.matchAll(VALUE_BRACKET_RE)) {
    const name = match[1]!;
    const rawType = match[2];
    const type: BracketType = rawType && isBracketType(rawType) ? rawType : "string";
    if (!bracketsMap.has(name)) {
      bracketsMap.set(name, { name, type, raw: match[0] });
    }
  }

  return {
    brackets: [...bracketsMap.values()],
    options: [...optionsSet],
  };
}

function formatTypedValue(
  name: string,
  type: BracketType,
  raw: unknown,
): { ok: true; formatted: string } | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: false, message: `missing required value for {{${name}}}` };
  }

  switch (type) {
    case "string": {
      const str = typeof raw === "string" ? raw.trim() : String(raw).trim();
      if (!str) return { ok: false, message: `empty value for {{${name}}}` };
      return { ok: true, formatted: str };
    }
    case "date": {
      if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
        return { ok: false, message: `expected YYYY-MM-DD date for {{${name}}}, got ${JSON.stringify(raw)}` };
      }
      const trimmed = raw.trim();
      const parsed = Date.parse(`${trimmed}T00:00:00Z`);
      if (Number.isNaN(parsed)) {
        return { ok: false, message: `invalid calendar date for {{${name}}}: ${trimmed}` };
      }
      return { ok: true, formatted: trimmed };
    }
    case "number": {
      const num = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
      if (!Number.isFinite(num)) {
        return { ok: false, message: `expected finite number for {{${name}}}, got ${JSON.stringify(raw)}` };
      }
      return { ok: true, formatted: String(num) };
    }
    case "integer": {
      const num = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
      if (!Number.isInteger(num)) {
        return { ok: false, message: `expected integer for {{${name}}}, got ${JSON.stringify(raw)}` };
      }
      return { ok: true, formatted: String(num) };
    }
    case "currency_cents": {
      const cents =
        typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
      if (!Number.isInteger(cents) || cents < 0) {
        return {
          ok: false,
          message: `expected non-negative integer cents for {{${name}}}, got ${JSON.stringify(raw)}`,
        };
      }
      const dollars = cents / 100;
      const formatted = `$${dollars.toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`;
      return { ok: true, formatted };
    }
    case "boolean": {
      if (typeof raw === "boolean") {
        return { ok: true, formatted: raw ? "Yes" : "No" };
      }
      if (raw === "true" || raw === "false") {
        return { ok: true, formatted: raw === "true" ? "Yes" : "No" };
      }
      return { ok: false, message: `expected boolean for {{${name}}}, got ${JSON.stringify(raw)}` };
    }
  }
}

/**
 * Compiles a Markdown contract template with typed brackets and option blocks.
 * Refuses to succeed if any bracket is unresolved, mistyped, or left behind.
 */
export function compileContractMarkdown(
  templateMd: string,
  options: CompileContractOptions,
): CompileContractResult {
  const errors: BracketCompilationErrorDetail[] = [];
  const unresolvedSet = new Set<string>();
  const resolvedBrackets: Record<string, string> = {};
  const selectedSet = new Set<string>(options.selectedOptions ?? []);
  const includedOptions: string[] = [];

  // Step 1: Resolve `{{#option key}}...{{/option}}` blocks.
  const afterOptions = templateMd.replace(OPTION_BLOCK_RE, (_full, key: string, inner: string) => {
    const active = selectedSet.has(key) || Boolean(options.values[key]);
    if (active) {
      if (!includedOptions.includes(key)) includedOptions.push(key);
      return inner;
    }
    return "";
  });

  // Step 2: Resolve `{{name}}` and `{{name:type}}` value brackets.
  const compiled = afterOptions.replace(VALUE_BRACKET_RE, (full, name: string, rawType?: string) => {
    if (rawType && !isBracketType(rawType)) {
      errors.push({
        bracket: name,
        kind: "invalid_syntax",
        message: `unknown bracket type "${rawType}" in ${full}`,
      });
      return full;
    }

    const declaredType: BracketType =
      (rawType && isBracketType(rawType) ? rawType : undefined) ?? options.schema?.[name] ?? "string";
    const value = options.values[name];
    const formatted = formatTypedValue(name, declaredType, value);

    if (!formatted.ok) {
      const isMissing = value === undefined || value === null || (declaredType === "string" && String(value).trim() === "");
      if (isMissing) unresolvedSet.add(name);
      errors.push({
        bracket: name,
        kind: isMissing ? "unresolved" : "invalid_type",
        expectedType: declaredType,
        message: formatted.message,
      });
      return full;
    }

    resolvedBrackets[name] = formatted.formatted;
    return formatted.formatted;
  });

  // Step 3: Refuse any stray `{{...}}` (e.g. unclosed option tags or malformed brackets).
  if (errors.length === 0) {
    for (const match of compiled.matchAll(STRAY_BRACKET_RE)) {
      const stray = match[0];
      unresolvedSet.add(stray);
      errors.push({
        bracket: stray,
        kind: "stray_bracket",
        message: `unresolved or malformed bracket "${stray}" remains in compiled output`,
      });
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      unresolvedBrackets: [...unresolvedSet],
    };
  }

  return {
    ok: true,
    markdown: compiled,
    resolvedBrackets,
    includedOptions,
  };
}

/** Strict variant that throws `ContractCompilationError` if any bracket is unresolved or invalid. */
export function compileContractMarkdownOrThrow(
  templateMd: string,
  options: CompileContractOptions,
): { markdown: string; resolvedBrackets: Record<string, string>; includedOptions: string[] } {
  const result = compileContractMarkdown(templateMd, options);
  if (!result.ok) {
    throw new ContractCompilationError(result.errors, result.unresolvedBrackets);
  }
  return {
    markdown: result.markdown,
    resolvedBrackets: result.resolvedBrackets,
    includedOptions: result.includedOptions,
  };
}
