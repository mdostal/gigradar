// Experience Graph (PANT-2178): the owner's career as a bi-temporal knowledge
// graph. Self-contained: it imports only node builtins, its own files and the
// pure text helpers in ../store/text-key.ts (pinned by
// __tests__/boundary.test.ts). The host plugs in its database through
// configureExperienceGraphStorage(); gigradar does so in
// src/lib/store/career-graph.ts.
export * from "./store.js";
export * from "./freshness.js";
export * from "./interviewer.js";
export { configureExperienceGraphStorage, type ExperienceGraphStorage } from "./storage.js";
