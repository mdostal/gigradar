/**
 * The plugin compatibility contract (PANT-3931): `plugins.manifest.json` at
 * the repo root lists every plugin slot, the semver range GigRadar works
 * with and the version it was checked against. Imported statically so the
 * dashboard, the packaged app and the MCP server read the same copy.
 */
import { z } from "zod";
import raw from "../../../plugins.manifest.json";
import { isValidRange, parseVersion, satisfies } from "./semver.js";

const cli = z.strictObject({
  command: z.string().regex(/^[A-Za-z0-9._-]+$/, "a bare command name, no path or shell"),
  args: z.array(z.string()).max(4),
});

const probe = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("cli"), ...cli.shape }),
  z.strictObject({
    kind: z.literal("http"),
    urlEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(),
    defaultUrl: z.url({ protocol: /^https?$/ }).optional(),
    path: z.string().startsWith("/"),
    versionCli: cli.optional(),
  }),
  z.strictObject({ kind: z.literal("builtin"), module: z.string().min(1) }),
  z.strictObject({ kind: z.literal("planned") }),
]);

const version = z.string().refine((s) => parseVersion(s) !== null, "not a semver version");

export const PluginManifestEntrySchema = z
  .strictObject({
    id: z.string().regex(/^plugin\.[a-z0-9]+(\.[a-z0-9]+)*$/),
    name: z.string().min(1),
    role: z.string().min(1),
    origin: z.enum(["official", "community"]),
    priority: z.string().optional(),
    homepage: z.url().optional(),
    compatible: z.string().refine(isValidRange, "not a semver range").optional(),
    pinned: version.optional(),
    probe,
    install: z.string().min(1).optional(),
    setup: z.array(z.string().min(1)).min(1),
  })
  .refine((p) => (p.compatible === undefined) === (p.pinned === undefined), "compatible and pinned come together")
  .refine((p) => !p.pinned || satisfies(p.pinned, p.compatible!), "pinned must satisfy compatible")
  .refine((p) => p.probe.kind === "builtin" || p.probe.kind === "planned" || p.pinned !== undefined,
    "a plugin that is installed separately needs a compatible range and a pinned version");

export const PluginManifestSchema = z.strictObject({
  schema: z.literal("gigradar.plugins.v1"),
  plugins: z.array(PluginManifestEntrySchema).min(1)
    .refine((list) => new Set(list.map((p) => p.id)).size === list.length, "plugin ids must be unique"),
});

export type PluginManifest = z.infer<typeof PluginManifestSchema>;
export type PluginManifestEntry = z.infer<typeof PluginManifestEntrySchema>;
export type PluginProbe = PluginManifestEntry["probe"];

let parsed: PluginManifest | undefined;

/** The validated manifest. Throws with the zod message if the shipped file is broken (a test keeps it from shipping so). */
export function pluginManifest(): PluginManifest {
  return (parsed ??= PluginManifestSchema.parse(raw));
}

/** The command that installs this plugin's pinned version, or null when it has none. */
export function pinCommand(entry: PluginManifestEntry): string | null {
  if (!entry.install) return null;
  return entry.install.replaceAll("{pinned}", entry.pinned ?? "");
}
