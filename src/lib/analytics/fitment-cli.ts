#!/usr/bin/env tsx
/**
 * CLI for GigRadar Application Fitment Analytics & Training Export.
 *
 * Usage:
 *   npm run analytics:fitment
 *   npm run analytics:fitment -- --json
 *   npm run analytics:fitment -- --export jsonl-tabular --out ./fitment-tabular.jsonl
 *   npm run analytics:fitment -- --export jsonl-sft --out ./fitment-sft.jsonl
 *   npm run analytics:fitment -- --export memory-facts
 */
import fs from "node:fs";
import path from "node:path";
import {
  buildFitmentAnalytics,
  exportFitmentTrainingData,
  type FitmentExportFormat,
} from "./fitment-analytics.js";

function pct(value: number | null): string {
  if (value === null) return "n/a";
  return `${(value * 100).toFixed(1)}%`;
}

function parseArgs(argv: string[]): {
  json: boolean;
  exportFormat?: FitmentExportFormat;
  outPath?: string;
  redactPii: boolean;
  includePending: boolean;
} {
  let json = false;
  let exportFormat: FitmentExportFormat | undefined;
  let outPath: string | undefined;
  let redactPii = true;
  let includePending = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--no-redact") {
      redactPii = false;
    } else if (arg === "--include-pending") {
      includePending = true;
    } else if (arg === "--export" && argv[i + 1]) {
      const val = argv[++i]!;
      if (val !== "jsonl-tabular" && val !== "jsonl-sft" && val !== "memory-facts") {
        throw new Error(`Unsupported --export format "${val}". Expected jsonl-tabular | jsonl-sft | memory-facts.`);
      }
      exportFormat = val;
    } else if (arg === "--out" && argv[i + 1]) {
      outPath = argv[++i]!;
    }
  }
  return { json, exportFormat, outPath, redactPii, includePending };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));

  if (args.exportFormat) {
    const exported = exportFitmentTrainingData({
      format: args.exportFormat,
      redactPii: args.redactPii,
      includePending: args.includePending,
    });
    if (args.outPath) {
      const resolved = path.resolve(args.outPath);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      fs.writeFileSync(resolved, exported.content + (exported.content.endsWith("\n") ? "" : "\n"), "utf8");
      console.log(`Wrote ${exported.recordCount} ${exported.format} records (redactPii=${exported.redactPii}) to ${resolved}`);
      return;
    }
    if (args.json) {
      console.log(JSON.stringify(exported, null, 2));
    } else {
      console.log(exported.content);
    }
    return;
  }

  const report = buildFitmentAnalytics();
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const { summary, cohortComparison, topNegativePhrases, topPositivePhrases, learnedWeights, recommendations } = report;
  console.log("=== GigRadar Fitment Analytics ===");
  console.log(
    `Total: ${summary.totalApplications} | Advanced: ${summary.cohorts.advanced} (${pct(summary.advanceRate)}) | ` +
    `Rejected: ${summary.cohorts.rejected} (${pct(summary.explicitRejectRate)}) | ` +
    `Expired: ${summary.cohorts.expired} | Pending: ${summary.cohorts.pending} | Withdrawn: ${summary.cohorts.withdrawn}`,
  );
  console.log("\n--- Cohort Comparison ---");
  for (const cohort of ["advanced", "rejected", "expired", "pending"] as const) {
    const c = cohortComparison[cohort];
    console.log(
      `  ${cohort.padEnd(9)} n=${String(c.count).padEnd(4)} ` +
      `negAvg=${c.avgNegativePhraseCount.toFixed(2)} posAvg=${c.avgPositivePhraseCount.toFixed(2)} ` +
      `jdOverlap=${c.avgJdOverlapPct === null ? "n/a" : `${c.avgJdOverlapPct.toFixed(1)}%`} ` +
      `agency=${pct(c.agencyRate)} knockout=${pct(c.knockoutAnswerRate)} levelMismatch=${pct(c.levelMismatchRate)}`,
    );
  }

  if (topNegativePhrases.length > 0) {
    console.log("\n--- Top Negative Phrases (by lift) ---");
    for (const p of topNegativePhrases.slice(0, 8)) {
      console.log(`  [${p.category}] ${p.phrase} — n=${p.applicationCount}, lift=${p.lift >= 0 ? "+" : ""}${(p.lift * 100).toFixed(1)}%`);
    }
  }

  if (topPositivePhrases.length > 0) {
    console.log("\n--- Top Positive Phrases (by lift) ---");
    for (const p of topPositivePhrases.slice(0, 8)) {
      console.log(`  [${p.category}] ${p.phrase} — n=${p.applicationCount}, lift=${p.lift >= 0 ? "+" : ""}${(p.lift * 100).toFixed(1)}%`);
    }
  }

  if (learnedWeights.length > 0) {
    console.log("\n--- Learned Fitment Feature Weights ---");
    for (const w of learnedWeights.slice(0, 8)) {
      console.log(`  ${w.feature.padEnd(24)} weight=${(w.weight >= 0 ? "+" : "") + w.weight.toFixed(3)} logOdds=${w.logOdds.toFixed(2)} (n=${w.sampleCount})`);
    }
  }

  if (recommendations.length > 0) {
    console.log("\n--- Recommendations ---");
    for (const rec of recommendations) {
      console.log(`  [${rec.priority.toUpperCase()}] ${rec.title} — ${rec.action}`);
    }
  }
}

if (process.argv[1] && process.argv[1].endsWith("fitment-cli.ts")) {
  main();
}
