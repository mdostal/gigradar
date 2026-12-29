import type { UnifiedInboxCategory } from "../types.js";

const rank: Record<UnifiedInboxCategory, number> = {
  "interview-scheduling": 0, "direct-message": 1, "project-invite": 2,
  "board-listing": 3, "status-update": 4, fyi: 4,
};

/** Stable sort preserves the store's urgency and recency within each band. */
export function inboxPriority(a: { category: UnifiedInboxCategory }, b: { category: UnifiedInboxCategory }) {
  return rank[a.category] - rank[b.category];
}
