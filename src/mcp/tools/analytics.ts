/**
 * MCP tools for Application Fitment Analytics & Training Corpus Export.
 *
 * - `get_fitment_analytics` (READ_ONLY): cohort comparison, positive/negative
 *   phrase lifts, dimension breakdowns, learned feature weights, and recommendations.
 * - `export_fitment_training_data` (WRITE_IDEMPOTENT): exports PII-redacted
 *   JSONL training datasets (`jsonl-tabular` / `jsonl-sft`) or distilled
 *   `memory-facts`, optionally writing to a safe filename under the local
 *   GigRadar exports directory.
 */
import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  buildFitmentAnalytics,
  exportFitmentTrainingData,
  type FitmentExportFormat,
} from "../../lib/analytics/fitment-analytics.js";
import { getDefaultDataDir } from "../../lib/store/path.js";
import { READ_ONLY, WRITE_IDEMPOTENT, runTool } from "../tool-kit.js";

const SAFE_EXPORT_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

function resolveSafeExportPath(fileName: string): string {
  if (!SAFE_EXPORT_FILENAME.test(fileName) || fileName.includes("..")) {
    throw new Error(
      `export_fitment_training_data: invalid outputFileName "${fileName}". Use a plain filename (letters, digits, '.', '_', '-') with no directory separators.`,
    );
  }
  const exportsDir = path.join(getDefaultDataDir(), "exports");
  const resolved = path.resolve(exportsDir, fileName);
  const rel = path.relative(exportsDir, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`export_fitment_training_data: output path escapes exports directory.`);
  }
  return resolved;
}

export function registerAnalyticsTools(server: McpServer): void {
  server.registerTool(
    "get_fitment_analytics",
    {
      title: "Analyze application fitment and phrase lift cohorts",
      description:
        "Compute outcome cohort comparison (advanced vs rejected vs expired vs pending), top positive and negative phrases ranked by lift, breakdowns by channel/source/resume/company-repeat/comp-band/seniority, regularized empirical feature weights, and prioritized recommendations from local application records.",
      inputSchema: {
        customNegativePhrases: z
          .array(z.string().trim().min(1).max(120))
          .max(50)
          .optional()
          .describe("Additional custom negative phrases to scan for."),
        customPositivePhrases: z
          .array(z.string().trim().min(1).max(120))
          .max(50)
          .optional()
          .describe("Additional custom positive phrases to scan for."),
        lowBandAnnualThreshold: z
          .number()
          .positive()
          .optional()
          .describe("Annual comp cutoff below which an executive profile applied to an IC role flags level-mismatch (default 200000)."),
        freshApplyHours: z
          .number()
          .positive()
          .max(720)
          .optional()
          .describe("Maximum hours after posting/first-seen considered a fresh apply (default 48)."),
        applicantRoleHint: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .optional()
          .describe("Optional applicant seniority/title hint (e.g. 'Fractional CTO') for level-mismatch detection."),
      },
      annotations: READ_ONLY,
    },
    ({ customNegativePhrases, customPositivePhrases, lowBandAnnualThreshold, freshApplyHours, applicantRoleHint }) =>
      runTool(() =>
        buildFitmentAnalytics({
          applicantRoleHint,
          phraseConfig: {
            customNegativePhrases,
            customPositivePhrases,
            lowBandAnnualThreshold,
            freshApplyHours,
          },
        }),
      ),
  );

  server.registerTool(
    "export_fitment_training_data",
    {
      title: "Export fitment training data or model-memory facts",
      description:
        "Export application fitment outcomes as PII-safe tabular feature vectors (`jsonl-tabular`), supervised fine-tuning prompt/completion records (`jsonl-sft`), or distilled natural-language lessons (`memory-facts`). Optionally saves the export to a safe filename under the local GigRadar exports directory.",
      inputSchema: {
        format: z
          .enum(["jsonl-tabular", "jsonl-sft", "memory-facts"])
          .default("jsonl-tabular")
          .describe("Export format: jsonl-tabular (feature vectors + label), jsonl-sft (prompt/completion JSONL), or memory-facts (distilled fitment lessons)."),
        redactPii: z
          .boolean()
          .default(true)
          .describe("Redact emails, phone numbers, personal URLs, and anonymize gig keys (default true)."),
        includePending: z
          .boolean()
          .default(false)
          .describe("Include pending/withdrawn applications with null label (default false)."),
        outputFileName: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .optional()
          .describe("Optional safe filename (no path separators) to write inside GigRadar's local exports directory."),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ format, redactPii, includePending, outputFileName }) =>
      runTool(() => {
        const exported = exportFitmentTrainingData({
          format: format as FitmentExportFormat,
          redactPii,
          includePending,
        });
        if (!outputFileName) return exported;
        const outputPath = resolveSafeExportPath(outputFileName);
        fs.mkdirSync(path.dirname(outputPath), { recursive: true });
        fs.writeFileSync(outputPath, exported.content + (exported.content.endsWith("\n") ? "" : "\n"), "utf8");
        return { ...exported, outputPath };
      }),
  );
}
