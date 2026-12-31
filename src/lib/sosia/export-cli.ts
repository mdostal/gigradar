// CLI for `gigradar export --for-sosia DIR [--dry-run]`.
// Prints counts only; never prints names, titles, paths, or content.
import { parseArgs } from "node:util";
import { exportForSosia, SosiaExportError, type ExportCounts } from "./export.js";

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  counts?: ExportCounts;
}

export function runExportCli(argv: string[]): CliResult {
  let values: { "for-sosia"?: string; "dry-run"?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        "for-sosia": { type: "string" },
        "dry-run": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: false,
    }));
  } catch {
    return {
      exitCode: 2,
      stdout: "",
      stderr: "Export failed: invalid_arguments (1)\n",
    };
  }

  if (values.help) {
    return {
      exitCode: 0,
      stdout: "Usage: gigradar export --for-sosia DIR [--dry-run]\n",
      stderr: "",
    };
  }

  const targetDir = values["for-sosia"]?.trim();
  if (!targetDir) {
    return {
      exitCode: 2,
      stdout: "",
      stderr: "Export failed: missing_for_sosia_dir (1)\n",
    };
  }

  try {
    const counts = exportForSosia(targetDir, { dryRun: values["dry-run"] === true });
    return {
      exitCode: 0,
      stdout: `${JSON.stringify(counts)}\n`,
      stderr: "",
      counts,
    };
  } catch (err) {
    if (err instanceof SosiaExportError) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `${err.message}\n`,
      };
    }
    return {
      exitCode: 1,
      stdout: "",
      stderr: "Export failed: io_error (1)\n",
    };
  }
}

const isMain = process.argv[1]?.endsWith("export-cli.ts") || process.argv[1]?.endsWith("export-cli.js");
if (isMain) {
  const result = runExportCli(process.argv.slice(2));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
