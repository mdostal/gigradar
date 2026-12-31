import path from "node:path";

export const releaseOnly = [
  "guard/__tests__/send-guard.test.ts",
  "src/lib/status/__tests__/process-heartbeat.test.ts",
  "src/lib/outreach/__tests__/conversation.test.ts",
  "src/lib/outreach/__tests__/replies.test.ts",
  "src/lib/profile-ingestion/__tests__/extract.test.ts",
  "src/lib/apply/__tests__/apply-loop.test.ts",
  "src/mcp/__tests__/submit-policy.test.ts",
  "src/lib/apply/__tests__/queue.test.ts",
  "src/lib/apply/engine/__tests__/t3-preview-actuator.test.ts",
  "src/lib/sources/__tests__/import-cli.test.ts",
];

// One adapter is registered alongside every other adapter. Tests that
// reach it only through the whole catalog are release integration coverage.
// Keep direct registry tests and every independent import path to the change.
export function selectTests(files, changed, graph, root) {
  const tests = new Set(files);
  const adapters = changed.filter((file) => !tests.has(file));
  // For mixed changes or missing graph data, keep the full Vitest selection.
  if (!adapters.length) return files;
  for (const file of adapters) {
    const relative = path.relative(root, file);
    if (!/^src\/lib\/(sources|trackers)\/[^/]+\.ts$/.test(relative)) return files;
    const registry = path.join(path.dirname(file), "register-all.ts");
    const node = graph.getModuleById(file);
    if (!node || ![...node.importers].some((parent) => parent.id === registry)) return files;
  }

  const reached = new Set(changed);
  for (const file of reached) {
    const node = graph.getModuleById(file);
    if (!node) continue;
    for (const importer of node.importers) {
      if (!importer.id) continue;
      const parent = path.relative(root, importer.id);
      if (adapters.includes(file) &&
          (parent === "src/lib/trackers/register-all.ts" ||
           parent === "src/lib/sources/register-all.ts" ||
           parent === "src/mcp/server.ts")) {
        for (const consumer of importer.importers) {
          if (tests.has(consumer.id)) reached.add(consumer.id);
        }
      } else {
        reached.add(importer.id);
      }
    }
  }
  return files.filter((file) => reached.has(file));
}
