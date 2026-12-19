// The relay between the apply engine and T3's preview browser (PANT-2014).
//
// T3's `preview_*` tools can only be called by the agent in a T3 thread, not
// by gigradar's own process. So an apply run in gigradar is turned inside
// out: the engine runs as usual over a T3PreviewActuator, and every
// `preview_*` call it makes is parked here as a pending call. The agent
// fetches it (through the `t3_apply_*` MCP tools), makes the call in T3,
// and hands back the result; the engine then carries on to its next call.
// When the run ends, the agent gets its outcome instead of a call.
//
// The actuator is sequential, so at most one call is pending at a time.
import type { PreviewToolCaller, PreviewToolName } from "./engine/t3-preview-actuator.js";

export interface PendingPreviewCall {
  /** Hand this back with the result. Increases by one per call. */
  callId: number;
  tool: PreviewToolName;
  args: Record<string, unknown>;
}

export type RelayEvent<T> =
  | { kind: "call"; call: PendingPreviewCall }
  | { kind: "done"; value: T }
  | { kind: "error"; message: string };

export interface PreviewRelay<T> {
  /** The next thing the agent must do: make a call, or read the outcome. Waits for the engine to get there. */
  next(): Promise<RelayEvent<T>>;
  /** The agent made call `callId`; `result` is what the tool returned. */
  resolve(callId: number, result: unknown): void;
  /** Call `callId` failed in T3 (or the agent could not make it). The engine sees it as the tool throwing. */
  reject(callId: number, message: string): void;
  /** Whether the run has ended. */
  readonly finished: boolean;
}

/**
 * Starts `run` with a PreviewToolCaller whose calls wait for the agent.
 * `run` starts at once; its first call (or its outcome) is what the first
 * next() returns.
 */
export function createPreviewRelay<T>(run: (tools: PreviewToolCaller) => Promise<T>): PreviewRelay<T> {
  let callIds = 0;
  let pending: { call: PendingPreviewCall; settle(ok: boolean, value: unknown): void } | null = null;
  let outcome: RelayEvent<T> | null = null;
  let waiting: (() => void)[] = [];
  const poke = () => {
    const woken = waiting;
    waiting = [];
    for (const w of woken) w();
  };

  const tools: PreviewToolCaller = {
    call(tool, args) {
      if (outcome) return Promise.reject(new Error("T3 relay: the run has ended"));
      if (pending) return Promise.reject(new Error("T3 relay: a preview call is already pending"));
      return new Promise((resolve, reject) => {
        pending = {
          call: { callId: ++callIds, tool, args },
          settle: (ok, value) => (ok ? resolve(value) : reject(value)),
        };
        poke();
      });
    },
  };

  run(tools).then(
    (value) => {
      outcome = { kind: "done", value };
      poke();
    },
    (e: unknown) => {
      outcome = { kind: "error", message: e instanceof Error ? e.message : String(e) };
      poke();
    },
  );

  const take = (callId: number) => {
    if (!pending || pending.call.callId !== callId) {
      throw new Error(`T3 relay: call ${callId} is not the pending call${pending ? ` (call ${pending.call.callId} is)` : ""}`);
    }
    const settle = pending.settle;
    pending = null;
    return settle;
  };

  return {
    async next() {
      while (!pending && !outcome) await new Promise<void>((r) => waiting.push(r));
      return pending ? { kind: "call", call: pending.call } : outcome!;
    },
    resolve(callId, result) {
      take(callId)(true, result);
    },
    reject(callId, message) {
      take(callId)(false, new Error(message));
    },
    get finished() {
      return outcome !== null;
    },
  };
}
