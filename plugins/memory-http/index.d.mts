import type { MemoryBackend, MemoryBackendPlugin, MemoryRecord } from "../../src/lib/memory/backend.js";

export function noteText(record: MemoryRecord): string;
export function parseNote(text: unknown): { kind: string | null; key: string | null; text: string };
export function createHttpMemoryBackend(settings?: Readonly<Record<string, unknown>>): MemoryBackend;
export const memoryBackend: MemoryBackendPlugin;
export default memoryBackend;
