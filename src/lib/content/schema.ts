import { z } from "zod";

export const MAX_CONTENT_BYTES = 1024 * 1024;
export const ContentInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  kind: z.enum(["writing", "document", "site", "application", "post", "bio", "note"]),
  source: z.string().trim().min(1).max(2048),
  date: z.iso.date().optional(),
  text: z.string().trim().min(1).max(MAX_CONTENT_BYTES),
  tags: z.array(z.string().trim().min(1).max(80)).max(30).default([]),
  useFor: z.enum(["voice", "evidence", "both"]).default("both"),
  enabled: z.boolean().default(true),
  neverQuote: z.boolean().default(false),
});

export type ContentItem = z.output<typeof ContentInputSchema> & { id: string; hash: string; date: string };

export const ContentConfigSchema = z.object({
  sources: z.array(z.discriminatedUnion("type", [
    z.object({ type: z.literal("folder"), path: z.string().min(1) }),
    z.object({ type: z.literal("url"), url: z.url() }),
  ])).max(20).optional(),
  retrieval: z.object({
    topK: z.number().int().min(1).max(20).default(6),
    maxChars: z.number().int().min(200).max(16000).default(6000),
  }).optional(),
});

export type ContentConfig = z.output<typeof ContentConfigSchema>;
