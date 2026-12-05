import { redis } from './redis.ts';
import { log } from './logger.ts';

// "Time is something your system can be told." Every service reads the time
// through clock.now(), which is the wall clock plus an offset stored in Redis.
// Tests and the scenario runner move the offset (e.g. +1 day) to exercise
// publication minutes, DLR timeouts and retry schedules without waiting.
const KEY = 'ph:clock:offset_ms';
let offsetMs = 0;
let started = false;

async function refresh() {
  try {
    const v = await redis().get(KEY);
    offsetMs = v ? Number(v) : 0;
  } catch (err) {
    log.warn('clock refresh failed, keeping last offset', { err });
  }
}

export const clock = {
  async start() {
    if (started) return;
    started = true;
    await refresh();
    setInterval(refresh, 250).unref();
  },
  now(): Date { return new Date(Date.now() + offsetMs); },
  nowMs(): number { return Date.now() + offsetMs; },
  async setOffset(ms: number) { await redis().set(KEY, String(ms)); offsetMs = ms; },
  async advance(ms: number) { const n = await redis().incrby(KEY, Math.round(ms)); offsetMs = n; return n; },
  async getOffset() { await refresh(); return offsetMs; },
};
