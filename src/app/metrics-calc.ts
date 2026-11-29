// Relocated to src/lib/metrics/metrics-calc.ts (PANT-1556) so the MCP
// server's get_metrics tool (src/mcp, which never imports from src/app)
// computes the exact same rollups /metrics shows. Kept as a re-export so
// existing src/app imports keep working unchanged.
export * from "@/lib/metrics/metrics-calc";
