import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

// One trace ID follows a request through every HTTP call, outbox row, event,
// job and log line. AsyncLocalStorage lets deep code read it without passing it around.
interface TraceContext { traceId: string }
const storage = new AsyncLocalStorage<TraceContext>();

export const newTraceId = () => randomUUID();
export const currentTraceId = (): string => storage.getStore()?.traceId ?? 'no-trace';
export const runWithTrace = <T>(traceId: string | undefined, fn: () => T): T =>
  storage.run({ traceId: traceId || newTraceId() }, fn);
export const TRACE_HEADER = 'x-trace-id';

/** Run background work (scheduler ticks, sweepers) under a fresh trace ID so everything it causes is traceable. */
export const inNewTrace = <T>(fn: () => T): T => storage.run({ traceId: newTraceId() }, fn);
