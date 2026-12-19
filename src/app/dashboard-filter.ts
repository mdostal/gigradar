// Relocated to src/lib/gigs/display-filter.ts (PANT-1556) so the MCP server
// (src/mcp, which never imports from src/app) can filter gigs with the exact
// same logic the dashboard uses. Kept as a re-export so existing src/app
// imports keep working unchanged.
export * from "@/lib/gigs/display-filter";
