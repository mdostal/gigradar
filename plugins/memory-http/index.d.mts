import type { MemoryBackend, MemoryBackendContext, MemoryBackendPlugin, MemoryBackendStatus, MemoryRecord } from "../../src/lib/memory/backend.js";

export const DEFAULT_RESERVED_PORTS: number[];
export function noteText(record: MemoryRecord): string;
export function parseNote(text: unknown): { kind: string | null; key: string | null; text: string };
export function readInstanceFile(home: string): { url: string; home: string; collectionPrefix: string | null; authRequired: boolean; pid: number | null };
export function createHttpMemoryBackend(
  settings?: Readonly<Record<string, unknown>>,
  context?: MemoryBackendContext,
): MemoryBackend & { status(): Promise<MemoryBackendStatus> };
export const memoryBackend: MemoryBackendPlugin;
export default memoryBackend;
