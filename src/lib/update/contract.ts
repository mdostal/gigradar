// The release contract (#667): what an install relies on staying put between
// versions. A config key or MCP tool that disappears, or a schema the
// previous version cannot open, breaks the install that updates past it, so
// the release that does it must be marked breaking.
//
// `release/contract.json` holds the contract of the last release; the
// release cut replaces it. `release/pending.json` holds the kind and notes
// of the release being built; `src/mcp/__tests__/release-contract.test.ts`
// compares the two with the code and fails when a break is not declared.
import type { z } from "zod";
import type { UpdateKind } from "./manifest.js";

export interface StoreColumn {
  name: string;
  /** NOT NULL without a default: a writer that does not know the column cannot insert a row. */
  required: boolean;
}

export interface ReleaseContract {
  storeSchema: { version: number; oldestReader: number };
  /** Every table and its columns, as a fresh database has them. */
  storeTables: Record<string, StoreColumn[]>;
  /** Every config key path; `[]` marks an array element, `*` a record value. */
  configKeys: string[];
  mcpTools: string[];
}

export interface PendingRelease {
  kind: UpdateKind;
  notes: string;
  dataReversible: boolean;
  /** The oldest version that may update straight to this release. Default: any. */
  minFromVersion?: string;
}

interface ZodDef {
  type: string;
  shape?: Record<string, z.ZodType>;
  innerType?: z.ZodType;
  element?: z.ZodType;
  valueType?: z.ZodType;
  in?: z.ZodType;
  out?: z.ZodType;
  options?: z.ZodType[];
  items?: z.ZodType[];
  rest?: z.ZodType | null;
  catchall?: z.ZodType;
  getter?: () => z.ZodType;
  left?: z.ZodType;
  right?: z.ZodType;
}

function defOf(schema: z.ZodType): ZodDef {
  return (schema as unknown as { _zod: { def: ZodDef } })._zod.def;
}

/** Walks a zod schema and returns every key path it accepts, sorted. */
export function configKeyPaths(schema: z.ZodType): string[] {
  const keys = new Set<string>();
  const walk = (node: z.ZodType, prefix: string, seen: Set<z.ZodType>) => {
    if (seen.has(node)) return;
    const next = new Set(seen).add(node);
    const def = defOf(node);
    switch (def.type) {
      case "object":
        for (const [key, child] of Object.entries(def.shape ?? {})) {
          const keyPath = prefix ? `${prefix}.${key}` : key;
          keys.add(keyPath);
          walk(child, keyPath, next);
        }
        if (def.catchall && defOf(def.catchall).type !== "never" && defOf(def.catchall).type !== "unknown") walk(def.catchall, `${prefix}.*`, next);
        return;
      case "array":
        if (def.element) walk(def.element, `${prefix}[]`, next);
        return;
      case "record":
        if (def.valueType) walk(def.valueType, `${prefix}.*`, next);
        return;
      case "union":
        for (const option of def.options ?? []) walk(option, prefix, next);
        return;
      case "intersection":
        if (def.left) walk(def.left, prefix, next);
        if (def.right) walk(def.right, prefix, next);
        return;
      case "tuple":
        for (const item of def.items ?? []) walk(item, `${prefix}[]`, next);
        if (def.rest) walk(def.rest, `${prefix}[]`, next);
        return;
      case "pipe":
        // Both ends: `preprocess` keeps the real schema in `out`, a transform in `in`.
        if (def.in) walk(def.in, prefix, next);
        if (def.out) walk(def.out, prefix, next);
        return;
      case "lazy":
        if (def.getter) walk(def.getter(), prefix, next);
        return;
      default:
        // optional, nullable, default, prefault, readonly, catch, nonoptional
        if (def.innerType) walk(def.innerType, prefix, next);
    }
  };
  walk(schema, "", new Set());
  return [...keys].sort();
}

/** What `current` breaks for an install still on `previous`, one line each. */
export function contractBreaks(previous: ReleaseContract, current: ReleaseContract): string[] {
  const configKeys = new Set(current.configKeys);
  const tools = new Set(current.mcpTools);
  const tableBreaks = Object.entries(previous.storeTables).flatMap(([table, columns]) => {
    const now = current.storeTables[table];
    if (!now) return [`store table \`${table}\` was removed or renamed`];
    const before = new Set(columns.map((column) => column.name));
    return [
      ...columns.filter((column) => !now.some((col) => col.name === column.name)).map((column) => `store column \`${table}.${column.name}\` was removed or renamed`),
      ...now.filter((column) => column.required && !before.has(column.name)).map((column) => `store column \`${table}.${column.name}\` is new, NOT NULL and has no default`),
    ];
  });
  return [
    ...tableBreaks,
    ...previous.configKeys.filter((key) => !configKeys.has(key)).map((key) => `config key \`${key}\` was removed or renamed`),
    ...previous.mcpTools.filter((tool) => !tools.has(tool)).map((tool) => `MCP tool \`${tool}\` was removed or renamed`),
    ...(current.storeSchema.oldestReader > previous.storeSchema.version
      ? [
          `the store schema ${current.storeSchema.version} needs schema ${current.storeSchema.oldestReader} or newer to open, ` +
            `and the previous release writes ${previous.storeSchema.version}`,
        ]
      : []),
  ];
}
