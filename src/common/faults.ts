import { redis } from './redis.ts';

// Fault switches live in Redis so the scenario runner (or the Ops screen) can flip
// them at runtime for any simulator or service, with no restart.
const PREFIX = 'ph:faults:';
const cache = new Map<string, { at: number; value: any }>();

export const faults = {
  async get<T = Record<string, any>>(area: string): Promise<T> {
    const hit = cache.get(area);
    if (hit && Date.now() - hit.at < 300) return hit.value as T;
    const raw = await redis().get(PREFIX + area);
    const value = raw ? JSON.parse(raw) : {};
    cache.set(area, { at: Date.now(), value });
    return value as T;
  },
  async set(area: string, value: Record<string, any>) {
    await redis().set(PREFIX + area, JSON.stringify(value));
    cache.delete(area);
  },
  async all(): Promise<Record<string, any>> {
    const keys = await redis().keys(PREFIX + '*');
    const out: Record<string, any> = {};
    for (const k of keys) out[k.slice(PREFIX.length)] = JSON.parse((await redis().get(k)) || '{}');
    return out;
  },
  async clearAll() {
    const keys = await redis().keys(PREFIX + '*');
    if (keys.length) await redis().del(...keys);
    cache.clear();
  },
};
