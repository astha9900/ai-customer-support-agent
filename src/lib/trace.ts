/**
 * In-process trace bus.
 *
 * Every step the agent takes (LLM request, thinking summary, tool call, tool
 * error, retry, final decision) is published here. Two consumers subscribe:
 *   1. the chat SSE response, which forwards the events for the run it started;
 *   2. the admin dashboard SSE feed, which tails *every* run in real time.
 *
 * A bounded ring buffer keeps the recent history so a dashboard opened mid-run
 * (or refreshed) still sees what happened.
 */
import { EventEmitter } from "node:events";
import type { TraceEvent, TraceEventType } from "./types";

const BUFFER_LIMIT = 500;

interface Bus {
  emitter: EventEmitter;
  buffer: TraceEvent[];
  counter: number;
}

const globalRef = globalThis as unknown as { __novacartTraceBus?: Bus };

function bus(): Bus {
  if (!globalRef.__novacartTraceBus) {
    const emitter = new EventEmitter();
    emitter.setMaxListeners(50);
    globalRef.__novacartTraceBus = { emitter, buffer: [], counter: 0 };
  }
  return globalRef.__novacartTraceBus;
}

export interface EmitInput {
  runId: string;
  sessionId: string;
  type: TraceEventType;
  step: number;
  label: string;
  detail?: string;
  data?: Record<string, unknown>;
  durationMs?: number;
  level?: TraceEvent["level"];
}

export function emitTrace(input: EmitInput): TraceEvent {
  const b = bus();
  b.counter += 1;
  const event: TraceEvent = {
    id: `EVT-${b.counter}`,
    runId: input.runId,
    sessionId: input.sessionId,
    type: input.type,
    at: new Date().toISOString(),
    step: input.step,
    label: input.label,
    detail: input.detail,
    data: input.data,
    durationMs: input.durationMs,
    level: input.level ?? "info",
  };

  b.buffer.push(event);
  if (b.buffer.length > BUFFER_LIMIT) b.buffer.splice(0, b.buffer.length - BUFFER_LIMIT);
  b.emitter.emit("trace", event);
  return event;
}

export function recentTrace(limit = 200): TraceEvent[] {
  const b = bus();
  return b.buffer.slice(-limit);
}

export function subscribe(listener: (event: TraceEvent) => void): () => void {
  const b = bus();
  b.emitter.on("trace", listener);
  return () => b.emitter.off("trace", listener);
}

export function clearTrace(): void {
  bus().buffer = [];
}
